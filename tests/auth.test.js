'use strict';
/* Вход на платформу: регистрация, одобрение, границы доступа. */
const os = require('os');
const path = require('path');
const fs = require('fs');
process.env.DATA_DIR = path.join(os.tmpdir(), `pilot1-auth-${process.pid}`);
process.env.USERS_FILE = path.join(process.env.DATA_DIR, 'users.json');
process.env.ANTHROPIC_API_KEY = '';
process.env.RATE_LIMIT_GENERAL = '1000';
process.env.RATE_LIMIT_EXPENSIVE = '1000';
process.env.RATE_LIMIT_AUTH = '1000';

const { test, before, after } = require('node:test');
const { rmTemp } = require('./helpers/tmp');
const assert = require('node:assert');
const { createApp } = require('../server/app');
const users = require('../server/services/users');

let server, base;
before(async () => {
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  rmTemp(process.env.DATA_DIR);
});

const json = async (p, opts = {}) => {
  const res = await fetch(base + p, opts);
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body };
};
const enter = (lastName, firstName, pin = '2468') => json('/api/auth/enter', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(pin === undefined ? { lastName, firstName } : { lastName, firstName, pin }),
});

/* ================= ПИН-код (решение владельца 09.12.2026) ================= */

test('ПИН-код: без него и с негодным не впускают и записи не заводят', async () => {
  for (const pin of [null, '', '123', '123456789', '12a4', 1234, ['1234']]) {
    const { status, body } = await enter('Безпинов', 'Иван', pin);
    assert.strictEqual(status, 400, `ПИН-код ${JSON.stringify(pin)} принят`);
    assert.strictEqual(body.status, 'pin-required');
    assert.ok(!body.token);
  }
  assert.strictEqual(users.find('Безпинов', 'Иван'), null, 'запись завелась без ПИН-кода');
});

test('ПИН-код: чужим именем с другим ПИН-кодом запись не занять, токен хозяина жив', async () => {
  const own = await enter('Хозяинов', 'Пётр', '1357');
  assert.strictEqual(own.body.status, 'active');
  const thief = await enter('Хозяинов', 'Пётр', '0000');
  assert.strictEqual(thief.status, 401);
  assert.strictEqual(thief.body.status, 'pin-wrong');
  assert.ok(!thief.body.token);
  const me = await json('/api/auth/me', { headers: { 'X-User-Token': own.body.token } });
  assert.strictEqual(me.status, 200, 'неверная попытка погасила токен хозяина');
  // в файле — только хэш с солью
  const raw = fs.readFileSync(process.env.USERS_FILE, 'utf8');
  const stored = JSON.parse(raw).users.find((x) => x.lastName === 'Хозяинов');
  assert.match(stored.pinHash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.ok(!raw.includes('"1357"'));
  assert.strictEqual((await enter('хозяинов', 'ПЁТР', '1357')).body.status, 'active');
});

test('ПИН-код: пять неверных попыток закрывают вход, верный ПИН-код тоже ждёт', async () => {
  await enter('Запертов', 'Иван', '4321');
  for (let i = 0; i < 4; i++) assert.strictEqual((await enter('Запертов', 'Иван', '0000')).body.status, 'pin-wrong');
  const fifth = await enter('Запертов', 'Иван', '0000');
  assert.strictEqual(fifth.status, 429);
  assert.strictEqual(fifth.body.status, 'locked');
  assert.strictEqual((await enter('Запертов', 'Иван', '4321')).body.status, 'locked');
});

test('ПИН-код: запись без него (прежняя или сброшенная владельцем) запоминает новый', async () => {
  await enter('Сбросов', 'Иван', '1111');
  const store = JSON.parse(fs.readFileSync(process.env.USERS_FILE, 'utf8'));
  store.users.find((x) => x.lastName === 'Сбросов').pinHash = '';   // сброс — ручная правка файла
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(process.env.USERS_FILE, JSON.stringify(store, null, 2));
  assert.strictEqual((await enter('Сбросов', 'Иван', '2222')).body.status, 'active');
  assert.strictEqual((await enter('Сбросов', 'Иван', '1111')).body.status, 'pin-wrong');
  assert.strictEqual((await json('/api/auth/state')).body.pin, true);
});

function setMode(mode) {
  const store = JSON.parse(fs.readFileSync(process.env.USERS_FILE, 'utf8'));
  store.registration = mode;
  fs.writeFileSync(process.env.USERS_FILE, JSON.stringify(store, null, 2));
}
function approve(lastName) {
  const store = JSON.parse(fs.readFileSync(process.env.USERS_FILE, 'utf8'));
  const u = store.users.find((x) => x.lastName === lastName);
  u.approved = true;
  fs.writeFileSync(process.env.USERS_FILE, JSON.stringify(store, null, 2));
}

test('вход: свободная регистрация впускает сразу и заводит запись в файле', async () => {
  const { status, body } = await enter('Иванов', 'Пётр');
  assert.strictEqual(status, 200);
  assert.strictEqual(body.status, 'active');
  assert.match(body.token, /^[0-9a-f]{64}$/);

  const store = JSON.parse(fs.readFileSync(process.env.USERS_FILE, 'utf8'));
  const u = store.users.find((x) => x.lastName === 'Иванов');
  assert.ok(u && u.approved);
  // в файле лежит ХЭШ, а не сам токен: утечка файла не даёт войти
  assert.ok(!JSON.stringify(store).includes(body.token));
  assert.match(u.tokenHash, /^[0-9a-f]{64}$/);
});

test('вход: то же имя в другом регистре и с лишними пробелами — тот же человек', async () => {
  const first = await enter('Сидоров', 'Иван');
  const again = await enter('  сидоров ', 'ИВАН');
  assert.strictEqual(again.body.status, 'active');
  const store = JSON.parse(fs.readFileSync(process.env.USERS_FILE, 'utf8'));
  assert.strictEqual(store.users.filter((x) => x.lastName.toLowerCase() === 'сидоров').length, 1);
  // новый вход выдаёт новый токен, старый перестаёт работать
  assert.notStrictEqual(first.body.token, again.body.token);
  const old = await json('/api/auth/me', { headers: { 'X-User-Token': first.body.token } });
  assert.strictEqual(old.status, 401);
});

test('вход: имя с посторонними символами отклоняется', async () => {
  for (const bad of ['<script>', 'Иванов‮', '', '  ', '123']) {
    const { body } = await enter(bad, 'Пётр');
    assert.strictEqual(body.status, 'invalid', `принято недопустимое имя «${bad}»`);
  }
});

test('вход: пустой и усечённый токен не пускают', async () => {
  for (const token of ['', 'abc', 'z'.repeat(64), '0'.repeat(63)]) {
    const { status } = await json('/api/auth/me', { headers: { 'X-User-Token': token } });
    assert.strictEqual(status, 401, `токен «${token.slice(0, 8)}…» не должен пускать`);
  }
});

test('вход: без входа проект не заводится', async () => {
  const { status, body } = await json('/api/sessions', { method: 'POST' });
  assert.strictEqual(status, 401);
  assert.strictEqual(body.needLogin, true);
});

test('вход: режим «по одобрению» держит нового человека в заявках', async () => {
  setMode('approval');
  try {
    const { body } = await enter('Неодобренный', 'Гость');
    assert.strictEqual(body.status, 'pending');
    assert.ok(!body.token, 'токен не выдаётся до одобрения');

    // одобрение — ручная правка файла владельцем, как и задумано
    approve('Неодобренный');
    const after = await enter('Неодобренный', 'Гость');
    assert.strictEqual(after.body.status, 'active');
    assert.match(after.body.token, /^[0-9a-f]{64}$/);
  } finally {
    setMode('free');
  }
});

test('вход: чужой проект не открывается даже с его токеном', async () => {
  const a = (await enter('Первый', 'Пользователь')).body;
  const b = (await enter('Второй', 'Пользователь')).body;

  const created = await json('/api/sessions', {
    method: 'POST', headers: { 'X-User-Token': a.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: 'device-of-first-user' }),
  });
  const s = created.body;

  // токен проекта у чужого есть (например, подсмотрен), но денег он не потратит
  const spend = await json(`/api/sessions/${s.id}/process`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.token}`, 'X-User-Token': b.token, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.strictEqual(spend.status, 403, 'чужой проект обязан отвечать 403, а не запускать анализ');

  // и в списке проектов второго человека его нет
  const list = await json('/api/devices/device-of-first-user/sessions', { headers: { 'X-User-Token': b.token } });
  assert.strictEqual(list.status, 200);
  assert.ok(!list.body.sessions.some((x) => x.id === s.id), 'чужой проект попал в чужой список');

  // владелец работает как обычно
  const own = await json(`/api/sessions/${s.id}`, {
    headers: { Authorization: `Bearer ${s.token}`, 'X-User-Token': a.token },
  });
  assert.strictEqual(own.status, 200);
});

test('вход: список проектов закрыт для неавторизованных', async () => {
  const { status } = await json('/api/devices/device-of-first-user/sessions');
  assert.strictEqual(status, 401, 'маршрут отдаёт токены проектов — без входа он недопустим');
});

test('вход: битый файл не затирается и не роняет сервер', async () => {
  const before = fs.readFileSync(process.env.USERS_FILE, 'utf8');
  fs.writeFileSync(process.env.USERS_FILE, '{ это не json');
  const st = await json('/api/auth/state');
  assert.strictEqual(st.status, 200, 'сервер обязан пережить битый файл');
  assert.strictEqual(fs.readFileSync(process.env.USERS_FILE, 'utf8'), '{ это не json',
    'битый файл — единственная копия списка людей, перезаписывать его нельзя');
  fs.writeFileSync(process.env.USERS_FILE, before);
});

test('вход: выход обнуляет токен', async () => {
  const { body } = await enter('Выходящий', 'Пользователь');
  const before = await json('/api/auth/me', { headers: { 'X-User-Token': body.token } });
  assert.strictEqual(before.status, 200);
  await json('/api/auth/logout', { method: 'POST', headers: { 'X-User-Token': body.token } });
  const after = await json('/api/auth/me', { headers: { 'X-User-Token': body.token } });
  assert.strictEqual(after.status, 401);
});

test('вход: адрес пишется только если это действительно адрес', () => {
  assert.strictEqual(users.validNames('Иванов', 'Пётр').lastName, 'Иванов');
  assert.strictEqual(users.validNames('Ив', ''), null);
  // подделанный X-Forwarded-For в журнал посещений не попадает
  const store = JSON.parse(fs.readFileSync(process.env.USERS_FILE, 'utf8'));
  for (const u of store.users) {
    for (const ip of u.lastIps) {
      assert.match(ip, /^[0-9a-f.:]+$/i, `в журнал попал не адрес: ${ip}`);
    }
  }
});

test('вход: имя длиннее 60 символов отклоняется, а не обрезается молча', async () => {
  const long = 'А'.repeat(61);
  const { status, body } = await enter(long, 'Пётр');
  assert.strictEqual(status, 400);
  assert.strictEqual(body.status, 'invalid');
  assert.match(body.error, /до 60 символов/);
  const ok = await enter('А'.repeat(60), 'Пётр');
  assert.notStrictEqual(ok.body.status, 'invalid', 'ровно 60 символов — допустимо');
});

/* ================= срок токена без активности (аудит 02.09.2026) ================= */

function setLastSeen(lastName, daysAgo) {
  const store = JSON.parse(fs.readFileSync(process.env.USERS_FILE, 'utf8'));
  const u = store.users.find((x) => x.lastName === lastName);
  u.lastSeenAt = new Date(Date.now() - daysAgo * 24 * 3600 * 1000).toISOString();
  fs.writeFileSync(process.env.USERS_FILE, JSON.stringify(store, null, 2));
}

test('вход: токен гаснет после 30 дней без активности, а активность продлевает срок', async () => {
  setMode('free');
  const { body } = await enter('Сроков', 'Иван');
  const me = { 'X-User-Token': body.token };
  // 29 дней назад — ещё жив, и обращение обновляет отметку активности
  await new Promise((r) => setTimeout(r, 20));
  setLastSeen('Сроков', 29);
  await new Promise((r) => setTimeout(r, 20));
  const alive = await json('/api/auth/me', { headers: me });
  assert.strictEqual(alive.status, 200);
  const afterTouch = JSON.parse(fs.readFileSync(process.env.USERS_FILE, 'utf8')).users.find((x) => x.lastName === 'Сроков');
  assert.ok(Date.now() - Date.parse(afterTouch.lastSeenAt) < 60_000, 'активность обязана продлевать срок');
  // 31 день назад — токен гаснет и стирается из файла
  await new Promise((r) => setTimeout(r, 20));
  setLastSeen('Сроков', 31);
  await new Promise((r) => setTimeout(r, 20));
  const dead = await json('/api/auth/me', { headers: me });
  assert.strictEqual(dead.status, 401);
  assert.strictEqual(dead.body.needLogin, true);
  const cleared = JSON.parse(fs.readFileSync(process.env.USERS_FILE, 'utf8')).users.find((x) => x.lastName === 'Сроков');
  assert.strictEqual(cleared.tokenHash, '', 'погасший токен стирается из файла');
  // повторный вход по ФИО выдаёт новый токен
  const again = await enter('Сроков', 'Иван');
  assert.strictEqual(again.status, 200);
  assert.match(again.body.token, /^[0-9a-f]{64}$/);
});

/* ================= тестовый вход без авторизации (TEST_LOGIN) ================= */

const config = require('../server/config');
const enterTest = (deviceId) => json('/api/auth/test', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(deviceId ? { deviceId } : {}),
});

test('тестовый вход: выключен по умолчанию — адреса нет, в состоянии входа флаг снят', async () => {
  assert.strictEqual(config.testLogin, false);
  assert.strictEqual((await json('/api/auth/state')).body.testLogin, false);
  const before = users.state().total;
  const { status, body } = await enterTest('11111111-1111-4111-8111-111111111111');
  assert.strictEqual(status, 404);
  assert.ok(!body.token);
  assert.strictEqual(users.state().total, before, 'гость завёлся при выключенном тестовом входе');
});

test('тестовый вход: гость на устройство, без облака и прав, работает и при регистрации по одобрению', async () => {
  config.testLogin = true;
  setMode('approval');
  try {
    assert.strictEqual((await json('/api/auth/state')).body.testLogin, true);
    const a = await enterTest('22222222-2222-4222-8222-222222222222');
    assert.strictEqual(a.status, 200);
    assert.strictEqual(a.body.status, 'active');
    assert.match(a.body.token, /^[0-9a-f]{64}$/);
    assert.strictEqual(a.body.user.lastName, 'Тестовый');
    assert.ok(!a.body.user.cloudAi && !a.body.user.owner);
    assert.strictEqual((await json('/api/auth/me', { headers: { 'X-User-Token': a.body.token } })).status, 200);

    // другое устройство — другой гость, первый остаётся внутри
    const b = await enterTest('33333333-3333-4333-8333-333333333333');
    assert.notStrictEqual(b.body.user.firstName, a.body.user.firstName);
    assert.strictEqual((await json('/api/auth/me', { headers: { 'X-User-Token': a.body.token } })).status, 200);

    // то же устройство — тот же гость
    const again = await enterTest('22222222-2222-4222-8222-222222222222');
    assert.strictEqual(again.body.user.firstName, a.body.user.firstName);

    // имя гостя проходит обычную проверку имён, в файле — отметка для владельца
    assert.ok(users.validNames(a.body.user.lastName, a.body.user.firstName));
    const raw = JSON.parse(fs.readFileSync(process.env.USERS_FILE, 'utf8'));
    const rec = raw.users.find((x) => x.firstName === a.body.user.firstName);
    assert.match(rec.note, /TEST_LOGIN/);
    assert.strictEqual(rec.cloudAi, false);
  } finally {
    config.testLogin = false;
    setMode('free');
  }
});

test('тестовый вход: облачные модели гостю — только при TEST_LOGIN_CLOUD', async () => {
  config.testLogin = true;
  try {
    assert.strictEqual(config.testLoginCloud, false);
    const plain = await enterTest('55555555-5555-4555-8555-555555555555');
    assert.ok(!plain.body.user.cloudAi);
    config.testLoginCloud = true;
    const cloud = await enterTest('66666666-6666-4666-8666-666666666666');
    assert.strictEqual(cloud.body.user.cloudAi, true);
    assert.ok(!cloud.body.user.owner);
    // прежнему гостю флаг сам не выдаётся: его правит владелец
    assert.ok(!(await enterTest('55555555-5555-4555-8555-555555555555')).body.user.cloudAi);
  } finally {
    config.testLogin = false;
    config.testLoginCloud = false;
  }
});

test('тестовый вход: гость, с которого владелец снял одобрение, не входит', async () => {
  config.testLogin = true;
  try {
    const dev = '44444444-4444-4444-8444-444444444444';
    const first = await enterTest(dev);
    const store = JSON.parse(fs.readFileSync(process.env.USERS_FILE, 'utf8'));
    store.users.find((x) => x.firstName === first.body.user.firstName).approved = false;
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(process.env.USERS_FILE, JSON.stringify(store, null, 2));
    const second = await enterTest(dev);
    assert.strictEqual(second.status, 403);
    assert.ok(!second.body.token);
  } finally {
    config.testLogin = false;
  }
});