'use strict';
/* Здесь же — проверки общих помощников сервера (волна 5): списки провайдеров и имя загруженного файла. */
/**
 * Честные ошибки и целостность данных (аудит 09.12.2026, волна 1):
 * причина ошибки 503 доходит до человека; индекс базы знаний не стирается при
 * недоступном каталоге; повторный ответ и повторная реплика отклоняются;
 * поля проекта проверяются, а не обрезаются молча; удаление сессии не
 * оставляет сирот; «Контроль ГГЭ» смотрит в содержимое файла.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
process.env.DATA_DIR = path.join(os.tmpdir(), `pilot1-honest-${process.pid}`);
process.env.ANTHROPIC_API_KEY = '';
process.env.USERS_FILE = path.join(os.tmpdir(), `pilot1-honest-users-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
process.env.RATE_LIMIT_GENERAL = '1000';
process.env.RATE_LIMIT_EXPENSIVE = '1000';
// каталог базы знаний задан, но его нет: так выглядит несмонтированный диск
process.env.KB_DIR = path.join(os.tmpdir(), `pilot1-honest-kb-${process.pid}-нет`);

const { test, before, after } = require('node:test');
const { rmTemp } = require('./helpers/tmp');
const assert = require('node:assert');
const crypto = require('crypto');
const { createApp } = require('../server/app');
const { db } = require('../server/db');

let server, base, userToken;

const api = async (p, opts = {}) => {
  const res = await fetch(base + p, opts);
  let body = null;
  try { body = await res.clone().json(); } catch { body = await res.text(); }
  return { status: res.status, body };
};
const json = (obj, extra = {}) => ({
  headers: { 'Content-Type': 'application/json', 'X-User-Token': userToken, ...extra },
  body: JSON.stringify(obj),
});

before(async () => {
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const entered = await api('/api/auth/enter', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lastName: 'Честнов', firstName: 'Тест', pin: '2468' }),
  });
  userToken = entered.body.token;
});
after(() => {
  server.close();
  rmTemp(process.env.DATA_DIR);
  fs.rmSync(process.env.USERS_FILE, { force: true });
});

async function createSession() {
  const r = await api('/api/sessions', { method: 'POST', ...json({ deviceId: 'device-honest-errors-0001' }) });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
const auth = (s) => ({ Authorization: `Bearer ${s.token}` });

function respond(err) {
  const { errorHandler } = require('../server/middleware');
  const out = {};
  const res = { status(code) { out.status = code; return this; }, json(body) { out.body = body; return this; } };
  const quiet = console.error; console.error = () => {};
  try { errorHandler(err, { method: 'GET', originalUrl: '/x', headers: {} }, res, () => {}); } finally { console.error = quiet; }
  return out;
}

test('ошибки: причина 503 доходит до человека, непредвиденное остаётся скрытым', () => {
  const down = Object.assign(new Error('База знаний не подключена: задайте KB_DIR на сервере'), { status: 503 });
  assert.deepStrictEqual(respond(down), { status: 503, body: { error: 'База знаний не подключена: задайте KB_DIR на сервере' } });

  assert.strictEqual(respond(new Error('SELECT * FROM secret failed at /srv/app')).body.error, 'Внутренняя ошибка сервера');
  const marked = Object.assign(new Error('внутренности'), { status: 500 });
  assert.strictEqual(respond(marked).body.error, 'Внутренняя ошибка сервера');
  const hidden = Object.assign(new Error('подробности не для человека'), { status: 503, expose: false });
  assert.strictEqual(respond(hidden).body.error, 'Внутренняя ошибка сервера');
});

test('нормоконтроль: без PostgreSQL — 503 с причиной и действием', async (t) => {
  const r = await api('/api/normo/health', { headers: { 'X-User-Token': userToken } });
  if (r.status === 200) return t.skip('PostgreSQL нормоконтроля запущен — отказ проверить нечем');
  assert.strictEqual(r.status, 503, JSON.stringify(r.body));
  assert.match(r.body.error, /^База нормоконтроля недоступна: .*NORMO_DATABASE_URL/);
});

test('база знаний: недоступный каталог не стирает индекс', async () => {
  const kb = require('../server/services/kb');
  db.prepare('INSERT INTO kb_chunks (doc, clause, text, priority, kb) VALUES (?,?,?,?,?)').run('СП 1.13130', '4.1', 'текст пункта', 1, 'main');
  const before = db.prepare('SELECT COUNT(*) AS c FROM kb_chunks').get().c;
  await assert.rejects(() => kb.reindex(), /недоступен.*Индекс не тронут/s);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM kb_chunks').get().c, before, 'индекс стёрт при недоступном каталоге');

  // каталог есть, но пуст — индекс тоже остаётся
  fs.mkdirSync(process.env.KB_DIR, { recursive: true });
  try {
    await assert.rejects(() => kb.reindex(), /ни одного фрагмента.*Индекс не тронут/s);
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM kb_chunks').get().c, before);
  } finally {
    fs.rmSync(process.env.KB_DIR, { recursive: true, force: true });
  }
});

test('проект: стадия вне списка и слишком длинное имя — 422, а не молчаливая запись', async () => {
  const badStage = await api('/api/projects', { method: 'POST', ...json({ name: 'Стадийный', stage: 'НЕТ_ТАКОЙ' }) });
  assert.strictEqual(badStage.status, 422);
  assert.match(badStage.body.error, /предпроект, П, Р, П\+Р, стройка/);

  const long = await api('/api/projects', { method: 'POST', ...json({ name: 'Д'.repeat(121) }) });
  assert.strictEqual(long.status, 422);
  assert.match(long.body.error, /не длиннее 120 знаков \(сейчас 121\)/);

  const ok = await api('/api/projects', { method: 'POST', ...json({ name: 'Д'.repeat(120), stage: 'П+Р' }) });
  assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
  const id = ok.body.project.id;
  const patchBad = await api(`/api/projects/${id}`, { method: 'PATCH', ...json({ stage: 'РД' }) });
  assert.strictEqual(patchBad.status, 422);
  const patchOk = await api(`/api/projects/${id}`, { method: 'PATCH', ...json({ stage: '' }) });
  assert.strictEqual(patchOk.status, 200);

  // стадия, заведённая до проверки, при правке остаётся допустимой
  db.prepare('UPDATE projects SET stage = ? WHERE id = ?').run('РД', id);
  const keep = await api(`/api/projects/${id}`, { method: 'PATCH', ...json({ stage: 'РД', client: 'Заказчик' }) });
  assert.strictEqual(keep.status, 200, JSON.stringify(keep.body));
});

test('посадка: повторный ответ на вопрос — 409', async () => {
  const s = await createSession();
  const qid = crypto.randomUUID();
  db.prepare("INSERT INTO questions (id, session_id, text, status, created_at) VALUES (?,?,?,'pending',?)")
    .run(qid, s.id, 'Сколько этажей?', new Date().toISOString());
  const send = () => api(`/api/sessions/${s.id}/questions/${qid}/answer`, { method: 'POST', ...json({ answer: '3 этажа', continue: false }, auth(s)) });
  assert.strictEqual((await send()).status, 200);
  const again = await send();
  assert.strictEqual(again.status, 409);
  assert.match(again.body.error, /уже ответили/);
  const answers = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE session_id = ? AND kind = 'answer'").get(s.id).c;
  assert.strictEqual(answers, 1, 'повторный ответ записан в память сессии');
});

test('посадка: та же реплика дважды подряд — вторая 409, другая реплика проходит', async () => {
  const s = await createSession();
  const send = (text) => api(`/api/sessions/${s.id}/messages`, { method: 'POST', ...json({ text }, auth(s)) });
  const [first, second] = await Promise.all([send('Нужна парковка на 40 мест'), send('Нужна парковка на 40 мест')]);
  assert.deepStrictEqual([first.status, second.status].sort(), [202, 409]);
  assert.strictEqual((await send('И проезд шириной 6 м')).status, 202);
  const stored = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE session_id = ? AND role = 'user' AND kind = 'chat'").get(s.id).c;
  assert.strictEqual(stored, 2);
});

test('посадка: удаление сессии забирает правки объектов и границы участка', async () => {
  const s = await createSession();
  const stamp = Date.now();
  db.prepare('INSERT INTO plan_object_edits (id, session_id, object_key, created_at, updated_at) VALUES (?,?,?,?,?)')
    .run(crypto.randomUUID(), s.id, 'file|layer|1', stamp, stamp);
  db.prepare('INSERT INTO plan_parcel_source (session_id, created_at, updated_at) VALUES (?,?,?)').run(s.id, stamp, stamp);
  const del = await api(`/api/sessions/${s.id}`, { method: 'DELETE', headers: { ...auth(s), 'X-User-Token': userToken } });
  assert.strictEqual(del.status, 200, JSON.stringify(del.body));
  for (const table of ['plan_object_edits', 'plan_parcel_source']) {
    assert.strictEqual(db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE session_id = ?`).get(s.id).c, 0, `в ${table} остались сироты`);
  }
});

test('офис: адрес со слэшем на конце уводит на адрес без слэша', async () => {
  const res = await fetch(`${base}/office/?floor=2`, { redirect: 'manual' });
  assert.strictEqual(res.status, 301);
  assert.strictEqual(res.headers.get('location'), '/office?floor=2');
  assert.strictEqual((await fetch(`${base}/office`, { redirect: 'manual' })).status, 200);
});

test('ГГЭ: содержимое файла сверяется с расширением, исполняемый файл не проходит', () => {
  const { checkFilenames } = require('../server/services/gge/check');
  const name = (ext) => `Раздел ПД 1 Пояснительная записка${ext}`;
  const rows = checkFilenames([
    { name: name('.docx'), size: 20, buffer: Buffer.from('это просто текст, а не документ') },
    { name: name('.pdf'), size: 20, buffer: Buffer.from('MZ\u0090\u0000исполняемый', 'latin1') },
    { name: name('.pdf'), size: 20, buffer: Buffer.from('%PDF-1.7\n...') },
    { name: name('.docx'), size: 20, buffer: Buffer.from([0x50, 0x4B, 0x03, 0x04, 0, 0]) },
    { name: name('.xml'), size: 20, buffer: Buffer.from('<a/>') },
  ]);
  assert.strictEqual(rows[0].ok, false);
  assert.match(rows[0].problems[0], /не соответствует расширению \.docx/);
  assert.strictEqual(rows[1].ok, false);
  assert.match(rows[1].problems[0], /исполняемый файл/);
  assert.deepStrictEqual(rows.slice(2).map((r) => r.ok), [true, true, true]);
});

test('провайдеры: списки выводятся из реестра и не расходятся с адаптером', () => {
  const registry = require('../server/services/ai/registry');
  const ids = registry.providerIds();
  assert.deepStrictEqual(registry.localProviderIds(), ['lmstudio', 'ollama', 'openai-compat']);
  assert.deepStrictEqual(registry.cloudProviderIds(), ['claude', 'claude-sub', 'chatgpt', 'kimi', 'gemini', 'gigachat', 'yandexgpt']);
  assert.ok(ids.includes('demo'));
  assert.strictEqual(registry.localProviderIds().length + registry.cloudProviderIds().length + 1, ids.length);
  const { ROUTABLE_PROVIDERS } = require('../server/services/claude/adapter');
  assert.deepStrictEqual([...ROUTABLE_PROVIDERS], ids);
});

test('загрузка: имя файла перекодируется из latin1 и чистится одним помощником', () => {
  const { uploadName } = require('../server/services/validation');
  const latin1 = Buffer.from('Пояснительная записка.pdf', 'utf8').toString('latin1');
  assert.strictEqual(uploadName({ originalname: latin1 }), 'Пояснительная записка.pdf');
  assert.ok(!/[\\/]/.test(uploadName({ originalname: '..\\..\\x.pdf' })), 'разделители пути должны уйти');
});
