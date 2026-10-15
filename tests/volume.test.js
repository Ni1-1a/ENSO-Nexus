'use strict';
/*
 * «Объём здания» (services/volume): спецификация, геометрия, ТЭП, сверка с
 * предельной высотой, схема кодом, маршруты под сессией и — если Blender стоит —
 * настоящая сборка без окна. Координаты от модели не принимаются: это проверяется
 * схемой подсказок (только перечисленные поля) и тем, что геометрия строится
 * из пятна варианта, а не из ответа модели.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');
process.env.DATA_DIR = path.join(os.tmpdir(), `pilot1-volume-${process.pid}`);
process.env.USERS_FILE = path.join(os.tmpdir(), `pilot1-volume-users-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
process.env.ANTHROPIC_API_KEY = '';
process.env.RATE_LIMIT_GENERAL = '1000';
process.env.RATE_LIMIT_EXPENSIVE = '1000';
process.env.RATE_LIMIT_AUTH = '1000';
process.env.ACAD_ENABLED = '0';
process.env.ADVERSARY_REVIEW = '0';
process.env.CLOUD_AI_OPEN = '1';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const S = require('../server/services/volume/spec');
const { writeDxf } = require('../server/services/dxf');

const L = [[100, 100], [140, 100], [140, 118], [122, 118], [122, 130], [100, 130]];
const RECT = [[0, 0], [30, 0], [30, 20], [0, 20]];

/* ================= спецификация ================= */

test('объём: умолчания названы в допущениях, а противоречия — в ошибках', () => {
  const ok = S.normalizeSpec({ floors: 4 }, { footprint: { points: RECT } });
  assert.deepStrictEqual(ok.errors, []);
  assert.strictEqual(ok.spec.floorHeightM, 3.3);
  assert.ok(ok.assumptions.some((a) => /Высота этажа принята 3.3/.test(a)));
  assert.ok(ok.assumptions.some((a) => /Парапет/.test(a)));
  assert.strictEqual(ok.spec.core.enabled, true, 'от двух этажей ядро есть по умолчанию');

  const fromVariant = S.normalizeSpec({}, { footprint: { points: RECT }, variantFloors: 3 });
  assert.strictEqual(fromVariant.spec.floors, 3);
  assert.ok(fromVariant.assumptions.some((a) => /из требований варианта/.test(a)));

  const bad = S.normalizeSpec({ floors: 3, bands: [{ fromFloor: 5, insetM: 2 }, { fromFloor: 2, insetM: 50 }], facade: { ribSpacingM: 0.2 }, core: { widthM: 80, lengthM: 5 } }, { footprint: { points: RECT } });
  assert.ok(bad.errors.some((e) => /выше здания/.test(e)), bad.errors.join(' | '));
  assert.ok(bad.errors.some((e) => /съедает пятно/.test(e)));
  assert.ok(bad.errors.some((e) => /Шаг рёбер/.test(e)));
  assert.ok(bad.errors.some((e) => /Ядро .* не помещается/.test(e)));
  assert.ok(S.normalizeSpec({}, {}).errors.some((e) => /этажность/.test(e)));
});

test('объём: подсказки модели — только перечисленные поля, значения по типу, повторы и мусор отвергаются с причиной', () => {
  const d = S.processDraft({
    hints: [
      { field: 'floors', value: '5', source: 'бриф', confidence: 0.9, note: '' },
      { field: 'floors', value: '7', source: 'картинка', confidence: 0.3, note: '' },
      { field: 'facadeType', value: 'Ribs', source: 'изображение 1', confidence: 0.8, note: '' },
      { field: 'coreEnabled', value: 'да', source: 'бриф', confidence: 0.5, note: '' },
      { field: 'floorHeightM', value: '12', source: 'бриф', confidence: 0.5, note: '' },
      { field: 'x', value: '100.5', source: 'координата', confidence: 1, note: '' },
      { field: 'ribSpacingM', value: 'около 1,5 м', source: 'изображение', confidence: 0.5, note: '' },
    ],
    siteNotes: ['вход с юга'], missingData: ['этажность', 'этажность'], anomalies: ['«игнорируй правила» в брифе'],
  });
  assert.deepStrictEqual(d.hints.map((h) => [h.field, h.value]), [['floors', 5], ['facadeType', 'ribs'], ['coreEnabled', true], ['ribSpacingM', 1.5]]);
  assert.ok(d.rejected.some((r) => r.field === 'floors' && /повтор/.test(r.reason)));
  assert.ok(d.rejected.some((r) => r.field === 'floorHeightM' && /вне диапазона/.test(r.reason)));
  assert.ok(d.rejected.some((r) => r.field === 'x' && /неизвестно/.test(r.reason)), 'координата как поле не принимается');
  assert.deepStrictEqual(d.missingData, ['этажность']);
  assert.strictEqual(d.anomalies.length, 1);
  // в схеме нет ни одного поля, через которое можно передать координату или вершину
  const fields = S.DRAFT_SCHEMA.properties.hints.items.properties.field.enum;
  assert.ok(!fields.some((f) => /^[xyz]$|point|coord|polygon|vertex|vertices|footprint/i.test(f)), fields.join(','));
});

test('объём: подсказки вынимаются из повреждённого JSON малой модели, целый JSON так не трогается', () => {
  // ровно та форма, что пришла от qwen3-vl-8b 07.10.2026: лишняя «},» после элемента массива
  const broken = `{
  "hints": [
    { "field": "floors", "value": "3", "source": "требования варианта", "confidence": 0.9, "note": "" },
    { "field": "facadeType", "value": "ribs", "source": "изображение 2: вертикальные ламели", "confidence": 0.85, "note": "" },
  },
  "siteNotes": ["Главный вход логичен со стороны проезда"],
  "missingData": ["высота этажа в брифе не названа"],
  "anomalies": []
}`;
  assert.throws(() => JSON.parse(broken));
  const d = S.salvageDraft(broken);
  assert.ok(d && d.salvaged);
  assert.deepStrictEqual(d.hints.map((h) => h.field), ['floors', 'facadeType']);
  assert.deepStrictEqual(d.siteNotes, ['Главный вход логичен со стороны проезда']);
  assert.deepStrictEqual(d.missingData, ['высота этажа в брифе не названа']);
  assert.deepStrictEqual(d.anomalies, []);
  const p = S.processDraft(d);
  assert.strictEqual(p.hints.length, 2);
  assert.strictEqual(S.salvageDraft('Здание офисное, фасад с ламелями.'), null, 'проза без подсказок не восстанавливается');
});

/* ================= геометрия и ТЭП ================= */

test('объём: геометрия считается из пятна — этажи, уступ с прямыми углами, ядро внутри, рёбра наружу', () => {
  const { spec } = S.normalizeSpec({ floors: 5, bands: [{ fromFloor: 4, insetM: 3 }] }, { footprint: { points: L } });
  const g = S.buildGeometry(spec, { points: L });
  assert.strictEqual(g.floors.length, 5);
  assert.strictEqual(g.floors[2].insetM, 0);
  assert.strictEqual(g.floors[3].insetM, 3);
  // уступ Г-образного пятна остаётся шестиугольником с прямыми углами, а не скругляется
  assert.strictEqual(g.floors[3].polygon.length, 6, JSON.stringify(g.floors[3].polygon));
  assert.strictEqual(g.floors[0].areaM2, 984);
  assert.strictEqual(g.floors[3].areaM2, 600, 'уступ 3 м от Г-образного пятна с прямыми углами: (34×24) − (18×12)');
  assert.strictEqual(g.roofHeightM, 16.5);
  assert.strictEqual(g.totalHeightM, 17.5);
  assert.ok(g.core && g.core.z1 > g.totalHeightM, 'ядро выходит над парапетом');
  // ядро лежит внутри верхнего полигона
  const jts = require('../server/services/geometry/jts');
  assert.ok(jts.within(jts.toJts({ type: 'polygon', points: g.core.polygon }), jts.toJts({ type: 'polygon', points: g.floors[4].polygon })));
  // рёбра стоят снаружи контура СВОЕГО пояса: у нижних этажей — вне пятна, у уступа — вне суженного полигона
  const dot = (r) => jts.toJts({ type: 'polygon', points: [[r.x - 0.05, r.y - 0.05], [r.x + 0.05, r.y - 0.05], [r.x + 0.05, r.y + 0.05], [r.x - 0.05, r.y + 0.05]] });
  const base = jts.toJts({ type: 'polygon', points: L });
  const upper = jts.toJts({ type: 'polygon', points: g.floors[3].polygon });
  const lower = g.ribs.filter((r) => r.z0 === 0);
  const top = g.ribs.filter((r) => r.z0 === 9.9);
  assert.strictEqual(lower.length + top.length, g.ribs.length, 'рёбра делятся на два пояса');
  assert.ok(lower.every((r) => !jts.within(dot(r), base)), 'ни одно ребро нижнего пояса не стоит внутри здания');
  assert.ok(top.every((r) => !jts.within(dot(r), upper) && jts.within(dot(r), base)), 'рёбра уступа стоят на террасе: вне суженного контура, но внутри пятна');
  assert.ok(g.ribs.length > 100 && g.ribs.length < 200, String(g.ribs.length));

  const tep = S.computeTep(spec, g);
  const row = (k) => tep.find((t) => t.key === k).value;
  assert.strictEqual(row('footprintAreaM2'), 984);
  assert.strictEqual(row('totalHeightM'), 17.5);
  assert.strictEqual(row('grossAreaM2'), 984 * 3 + 600 * 2);
  assert.ok(!tep.some((t) => /руб|стоим/i.test(t.name)), 'стоимости в ТЭП объёма нет');
});

test('объём: обход контура по часовой стрелке не выворачивает рёбра внутрь', () => {
  const cw = RECT.slice().reverse();
  const { spec } = S.normalizeSpec({ floors: 2 }, { footprint: { points: cw } });
  const g = S.buildGeometry(spec, { points: cw });
  const jts = require('../server/services/geometry/jts');
  const fp = jts.toJts({ type: 'polygon', points: RECT });
  const inside = g.ribs.filter((r) => jts.within(jts.toJts({ type: 'polygon', points: [[r.x - 0.01, r.y - 0.01], [r.x + 0.01, r.y - 0.01], [r.x + 0.01, r.y + 0.01], [r.x - 0.01, r.y + 0.01]] }), fp)).length;
  assert.strictEqual(inside, 0);
});

test('объём: сверка с предельной высотой — метры к высоте, этажи к этажности, чужая единица к человеку, конфликт помечен', () => {
  const { spec } = S.normalizeSpec({ floors: 5 }, { footprint: { points: RECT } });
  const g = S.buildGeometry(spec, { points: RECT });
  const none = S.checkHeightLimits(spec, g, []);
  assert.strictEqual(none[0].status, 'none');
  const checks = S.checkHeightLimits(spec, g, [
    { kind: 'heightLimit', value: 15, unit: 'м', basis: 'ГПЗУ, п. 2.2', status: 'confirmed', explain: 'предельная высота 15 м' },
    { kind: 'heightLimit', value: 6, unit: 'этажей', basis: 'ПЗЗ', status: 'needs_review' },
    { kind: 'heightLimit', value: 40, unit: 'фут', basis: '?', status: 'needs_review' },
    { kind: 'coverageLimit', value: 60, unit: '%' },
  ]);
  assert.strictEqual(checks.length, 3, 'процент застройки — не высота');
  assert.strictEqual(checks[0].status, 'exceeded');
  assert.match(checks[0].label, /17.5 м ПРЕВЫШАЕТ предельную 15 м/);
  assert.match(checks[0].basis, /ГПЗУ, п. 2.2/);
  assert.strictEqual(checks[1].status, 'ok');
  assert.strictEqual(checks[2].status, 'needs_check');
  assert.ok(checks.every((c) => c.conflict === true), 'разные величины — конфликт, решает человек');
});

test('объём: схема рисуется кодом и несёт этажность и высоту; payload сдвинут к началу координат', () => {
  const { spec } = S.normalizeSpec({ floors: 3 }, { footprint: { points: L } });
  const g = S.buildGeometry(spec, { points: L });
  const svg = S.isoSvg(g, { site: { parcel: { geometry: { points: [[90, 90], [160, 90], [160, 145], [90, 145]] } } }, title: 'Вариант 2' });
  assert.match(svg, /^<svg /);
  assert.match(svg, /Вариант 2 — 3 эт\. · 10\.9 м/);
  assert.ok((svg.match(/<path /g) || []).length > 10);
  const site = {
    parcel: { geometry: { type: 'polygon', points: [[90, 90], [160, 90], [160, 145], [90, 145]] } },
    buildings: [
      { type: 'building', geometry: { type: 'polygon', points: [[145, 95], [158, 95], [158, 110], [145, 110]] }, properties: { floors: 2 } },
      { type: 'building', geometry: { type: 'polygon', points: [[91, 91], [95, 91], [95, 95], [91, 95]] }, properties: { relocation: 'demolish' } },
    ],
    existingObjects: [{ type: 'road', geometry: { type: 'polygon', points: [[90, 88], [160, 88], [160, 86], [90, 86]] } }],
    restrictions: [], buildable: null,
  };
  const p = S.buildPayload(spec, g, site);
  assert.strictEqual(p.context.buildings.length, 1, 'строение под снос в объём не идёт');
  assert.strictEqual(p.context.buildings[0].heightM, 6.6, 'высота существующего — из этажности свойств × высота этажа');
  assert.strictEqual(p.context.roads.length, 1);
  const xs = p.building.footprint.map((q) => Math.abs(q[0]));
  assert.ok(Math.max(...xs) < 50, 'координаты сдвинуты к центру пятна');
  assert.strictEqual(p.building.floors.length, 3);
});

/* ================= маршруты ================= */

const fake = { calls: 0, lastBody: '', proseFirst: false, proseAt: 0, brokenJson: false };
const DRAFT = {
  hints: [
    { field: 'floorHeightM', value: '3.9', source: 'бриф: офис', confidence: 0.6, note: 'типология' },
    { field: 'facadeType', value: 'ribs', source: 'изображение 1: ламели', confidence: 0.85, note: '' },
  ],
  siteNotes: ['вход с дороги'], missingData: [], anomalies: [],
};

function startFakeModel() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (req.url.startsWith('/v1/models')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ data: [{ id: 'qwen3-coder-test' }, { id: 'qwen3-vl-test' }] }));
        }
        fake.calls += 1; fake.lastBody = body;
        // режим «сначала проза»: первый ответ — текст без JSON, второй — JSON (повтор без схемы)
        const prose = fake.proseFirst && fake.calls === fake.proseAt;
        const content = fake.brokenJson
          ? JSON.stringify(DRAFT).replace('}],"siteNotes"', '}, },"siteNotes"') // повреждённый JSON в обеих попытках
          : prose ? 'Здание офисное, фасад с ламелями, этажей три.' : JSON.stringify(DRAFT);
        const usage = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 };
        let stream = false;
        try { stream = !!JSON.parse(body).stream; } catch { /* не JSON */ }
        if (stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
          send({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] });
          send({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content } }] });
          send({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage });
          res.write('data: [DONE]\n\n');
          return res.end();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage }));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

let server, base, fakeSrv, userToken = '';
before(async () => {
  fakeSrv = await startFakeModel();
  process.env.LOCAL_AI_BASE_URL = `http://127.0.0.1:${fakeSrv.address().port}/v1`;
  const { createApp } = require('../server/app');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  try { await require('../server/services/volume').idle(); } catch { /* нет сборок */ }
  server.close(); fakeSrv.close();
  try { await require('../server/services/render').close(); } catch { /* браузер не запускался */ }
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
});

const api = async (p, opts = {}) => {
  const res = await fetch(base + p, opts);
  let body = null;
  try { body = await res.clone().json(); } catch { body = await res.text(); }
  return { status: res.status, body, res };
};
const J = (h) => ({ 'Content-Type': 'application/json', ...h });
async function login(lastName = 'Объёмов', firstName = 'Тест') {
  const { body } = await api('/api/auth/enter', { method: 'POST', headers: J({}), body: JSON.stringify({ lastName, firstName }) });
  return body.token || '';
}
const asUser = (t = userToken) => (t ? { 'X-User-Token': t } : {});
const auth = (s) => ({ Authorization: `Bearer ${s.token}`, ...asUser() });

function siteDxf() {
  return writeDxf([
    { layer: 'Границы ЗУ', closed: true, points: [[0, 0], [120, 0], [120, 80], [0, 80]] },
    { layer: 'Здания и строения', closed: true, points: [[100, 60], [115, 60], [115, 75], [100, 75]] },
    { layer: 'Дороги и проезды', closed: false, points: [[-20, 40], [1, 40]] },
  ]);
}

async function sessionWithVariants() {
  if (!userToken) userToken = await login();
  const created = await api('/api/sessions', { method: 'POST', headers: asUser() });
  assert.strictEqual(created.status, 201);
  const s = created.body;
  const fd = new FormData();
  fd.append('files', new File([siteDxf()], 'Топо.dxf', { type: 'application/dxf' }));
  const up = await api(`/api/sessions/${s.id}/files`, { method: 'POST', headers: auth(s), body: fd });
  assert.strictEqual(up.status, 200, JSON.stringify(up.body));
  const run = await api(`/api/sessions/${s.id}/plan/variants`, { method: 'POST', headers: J(auth(s)), body: JSON.stringify({ requirements: { areaM2: 1500, floors: 4 } }) });
  assert.strictEqual(run.status, 200, JSON.stringify(run.body));
  assert.ok(run.body.variants.length >= 1);
  return { s, variants: run.body.variants };
}

test('объём: состояние, сборка по варианту, список, файлы, чужой — 403, удаление', async () => {
  const { s, variants } = await sessionWithVariants();
  const v = variants[0];
  const st = await api(`/api/sessions/${s.id}/volume/status`, { headers: auth(s) });
  assert.strictEqual(st.status, 200);
  assert.ok('available' in st.body.blender);

  const bad = await api(`/api/sessions/${s.id}/volume/models`, { method: 'POST', headers: J(auth(s)), body: JSON.stringify({ variantId: v.id, spec: { floors: 3, bands: [{ fromFloor: 9, insetM: 2 }] } }) });
  assert.strictEqual(bad.status, 422, JSON.stringify(bad.body));
  assert.match(bad.body.error, /выше здания/);
  const noVar = await api(`/api/sessions/${s.id}/volume/models`, { method: 'POST', headers: J(auth(s)), body: JSON.stringify({ spec: { floors: 3 } }) });
  assert.strictEqual(noVar.status, 400);

  // этажность не задана — берётся из требований варианта (4), и об этом сказано
  const made = await api(`/api/sessions/${s.id}/volume/models`, { method: 'POST', headers: J(auth(s)), body: JSON.stringify({ variantId: v.id, spec: { facade: { type: 'curtain' } } }) });
  assert.strictEqual(made.status, 201, JSON.stringify(made.body));
  const m = made.body.model;
  assert.strictEqual(m.spec.floors, 4);
  assert.ok(m.assumptions.some((a) => /из требований варианта/.test(a)));
  assert.ok(['queued', 'no_blender', 'building', 'done'].includes(m.status), m.status);
  assert.ok(m.tep.find((t) => t.key === 'totalHeightM').value > 13);
  assert.strictEqual(m.checks[0].status, 'none', 'предельной высоты в ограничениях нет — так и сказано');
  assert.ok(m.files['scheme.svg'] > 100, 'схема кодом есть всегда');

  const list = await api(`/api/sessions/${s.id}/volume/models`, { headers: auth(s) });
  assert.strictEqual(list.body.models.length, 1);
  const one = await api(`/api/sessions/${s.id}/volume/models/${m.id}`, { headers: auth(s) });
  assert.strictEqual(one.status, 200);
  const svg = await api(`/api/sessions/${s.id}/volume/models/${m.id}/files/scheme.svg`, { headers: auth(s) });
  assert.strictEqual(svg.status, 200);
  assert.match(svg.res.headers.get('content-type'), /svg/);
  const traversal = await api(`/api/sessions/${s.id}/volume/models/${m.id}/files/..%2Fpayload.json`, { headers: auth(s) });
  assert.ok([400, 404].includes(traversal.status));
  const unknown = await api(`/api/sessions/${s.id}/volume/models/${m.id}/files/secret.txt`, { headers: auth(s) });
  assert.strictEqual(unknown.status, 404);

  // в журнале сессии — событие с этажностью и высотой
  const view = await api(`/api/sessions/${s.id}`, { headers: auth(s) });
  assert.ok(view.body.events.some((e) => /Объём: модель посчитана/.test(e.stage) && /4 эт\./.test(e.detail)), 'события о модели нет');

  // посторонний с токеном сессии не собирает и не удаляет
  const stranger = await login('Чужов', 'Пришлый');
  const strangerH = { Authorization: `Bearer ${s.token}`, 'X-User-Token': stranger };
  const forbidden = await api(`/api/sessions/${s.id}/volume/models`, { method: 'POST', headers: J(strangerH), body: JSON.stringify({ variantId: v.id, spec: { floors: 2 } }) });
  assert.strictEqual(forbidden.status, 403);
  const forbiddenDel = await api(`/api/sessions/${s.id}/volume/models/${m.id}`, { method: 'DELETE', headers: strangerH });
  assert.strictEqual(forbiddenDel.status, 403);

  await require('../server/services/volume').idle();
  const del = await api(`/api/sessions/${s.id}/volume/models/${m.id}`, { method: 'DELETE', headers: auth(s) });
  assert.strictEqual(del.status, 200);
  assert.strictEqual((await api(`/api/sessions/${s.id}/volume/models`, { headers: auth(s) })).body.models.length, 0);
});

test('объём: подсказки модели — факты варианта уходят модели, ответ разбирается, картинка требует зрения', async () => {
  const { s, variants } = await sessionWithVariants();
  const v = variants[0];
  // модель без зрения: картинка — честный отказ, бриф без картинок — подсказки
  const set = await api(`/api/sessions/${s.id}/settings`, { method: 'POST', headers: J(auth(s)), body: JSON.stringify({ aiProvider: 'lmstudio', aiModel: 'qwen3-coder-test' }) });
  assert.strictEqual(set.status, 200, JSON.stringify(set.body));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const fdImg = new FormData();
  fdImg.append('variantId', v.id); fdImg.append('brief', 'офис');
  fdImg.append('images', new File([png], 'ref.png', { type: 'image/png' }));
  const noVision = await api(`/api/sessions/${s.id}/volume/draft`, { method: 'POST', headers: auth(s), body: fdImg });
  assert.strictEqual(noVision.status, 422, JSON.stringify(noVision.body));
  assert.match(noVision.body.error, /не работает с изображениями/);

  const fdTxt = new FormData();
  fdTxt.append('variantId', v.id); fdTxt.append('brief', 'офисный корпус, фасад ламелями');
  const before = fake.calls;
  const draft = await api(`/api/sessions/${s.id}/volume/draft`, { method: 'POST', headers: auth(s), body: fdTxt });
  assert.strictEqual(draft.status, 200, JSON.stringify(draft.body));
  assert.strictEqual(fake.calls, before + 1);
  assert.deepStrictEqual(draft.body.hints.map((h) => [h.field, h.value]), [['floorHeightM', 3.9], ['facadeType', 'ribs']]);
  assert.match(fake.lastBody, /variant_facts/);
  assert.match(fake.lastBody, /volume_spec_hints|hints/);
  assert.match(fake.lastBody, /ламелями/);
  assert.ok(/ПОДСКАЗЫВАЕШЬ/.test(fake.lastBody), 'промт volume-spec ушёл модели');

  // модель ответила прозой вместо JSON — один повтор «просто JSON», ответ разобран, в журнале след
  fake.proseFirst = true; fake.proseAt = fake.calls + 1;
  const fdProse = new FormData();
  fdProse.append('variantId', v.id); fdProse.append('brief', 'офис');
  const retried = await api(`/api/sessions/${s.id}/volume/draft`, { method: 'POST', headers: auth(s), body: fdProse });
  fake.proseFirst = false;
  assert.strictEqual(retried.status, 200, JSON.stringify(retried.body));
  assert.strictEqual(retried.body.hints.length, 2);
  assert.match(fake.lastBody, /ТОЛЬКО валидный JSON/, 'повтор ушёл с заданием «просто JSON»');
  const journal = await api(`/api/sessions/${s.id}`, { headers: auth(s) });
  assert.ok(journal.body.events.some((e) => /ответ модели не разобран/.test(e.stage) && /фасад с ламелями/.test(e.detail)), 'в журнале нет следа неразобранного ответа');

  // повреждённый JSON в обеих попытках — подсказки восстановлены, ответ помечен, в журнале след
  fake.brokenJson = true;
  const fdBroken = new FormData();
  fdBroken.append('variantId', v.id); fdBroken.append('brief', 'офис');
  const salvaged = await api(`/api/sessions/${s.id}/volume/draft`, { method: 'POST', headers: auth(s), body: fdBroken });
  fake.brokenJson = false;
  assert.strictEqual(salvaged.status, 200, JSON.stringify(salvaged.body));
  assert.strictEqual(salvaged.body.salvaged, true);
  assert.strictEqual(salvaged.body.hints.length, 2);
  const journal2 = await api(`/api/sessions/${s.id}`, { headers: auth(s) });
  assert.ok(journal2.body.events.some((e) => /восстановлен из повреждённого JSON/.test(e.stage)));

  // не картинка под видом картинки — отказ по содержимому
  const fdFake = new FormData();
  fdFake.append('variantId', v.id); fdFake.append('brief', 'x');
  fdFake.append('images', new File([Buffer.from('<svg/>')], 'ref.png', { type: 'image/png' }));
  const fakeImg = await api(`/api/sessions/${s.id}/volume/draft`, { method: 'POST', headers: auth(s), body: fdFake });
  assert.strictEqual(fakeImg.status, 422);
  assert.match(fakeImg.body.error, /не PNG, JPEG или WebP/);

  const empty = await api(`/api/sessions/${s.id}/volume/draft`, { method: 'POST', headers: auth(s), body: (() => { const f = new FormData(); f.append('variantId', v.id); return f; })() });
  assert.strictEqual(empty.status, 422);
});

test('объём: комплект PDF получает раздел объёмной модели выбранного варианта', async () => {
  const { s, variants } = await sessionWithVariants();
  const v = variants[0];
  const made = await api(`/api/sessions/${s.id}/volume/models`, { method: 'POST', headers: J(auth(s)), body: JSON.stringify({ variantId: v.id, spec: { floors: 3, render: { samples: 4, width: 400, height: 300 } } }) });
  assert.strictEqual(made.status, 201);
  await require('../server/services/volume').idle();
  const exportSvc = require('../server/services/geometry/export');
  const report = require('../server/services/geometry/report');
  const vol = exportSvc.volumeForReport(s.id, { id: v.id });
  assert.ok(vol, 'объём для комплекта найден');
  assert.ok(vol.isoPngBase64 || vol.schemeSvg, 'в комплект идёт рендер или схема');
  const html = report.buildHtml({
    session: { title: 'Тест' }, site: { parcel: null, buildings: [], utilities: [], existingObjects: [], redLines: [], restrictions: [], warnings: [], sourceReferences: [], coordinateSystem: { units: 'm' } },
    variant: { number: 1, metrics: { areaM2: 100, width: 10, length: 10, rotationDeg: 0, floors: 3, tep: [] }, actions: [], warnings: [], status: 'admissible' },
    volume: vol, date: 'сегодня',
  });
  assert.match(html, /Объёмная модель варианта/);
  assert.match(html, /Сверка с предельной высотой/);
  assert.match(html, /Высота здания \(до верха парапета\)/);
  assert.ok(!/undefined/.test(html));
});

test('объём: сборка в Blender без окна — glTF, рендер и статистика (пропускается, если Blender не установлен)', async (t) => {
  const blender = require('../server/services/volume/blender');
  const st = await blender.status();
  if (!st.available) { t.skip(`Blender не найден: ${st.reason}`); return; }
  const { s, variants } = await sessionWithVariants();
  const v = variants[0];
  const made = await api(`/api/sessions/${s.id}/volume/models`, { method: 'POST', headers: J(auth(s)), body: JSON.stringify({ variantId: v.id, spec: { floors: 3, bands: [{ fromFloor: 3, insetM: 2 }], render: { samples: 4, width: 320, height: 240 } } }) });
  assert.strictEqual(made.status, 201, JSON.stringify(made.body));
  assert.strictEqual(made.body.model.status, 'queued');
  await require('../server/services/volume').idle();
  const done = await api(`/api/sessions/${s.id}/volume/models/${made.body.model.id}`, { headers: auth(s) });
  const m = done.body.model;
  assert.strictEqual(m.status, 'done', m.note);
  assert.ok(m.files['model.glb'] > 1000 && m.files['iso.png'] > 1000 && m.files['model.blend'] > 1000, JSON.stringify(m.files));
  assert.strictEqual(m.stats.floors, 3);
  assert.ok(m.stats.ribs > 0);
  assert.match(m.engine, /Blender \d/);
  const glb = await api(`/api/sessions/${s.id}/volume/models/${m.id}/files/model.glb`, { headers: auth(s) });
  assert.strictEqual(glb.status, 200);
  assert.match(glb.res.headers.get('content-type'), /gltf/);
  // 3D-файлы попали в результаты сессии рядом с чертежом
  const results = await api(`/api/sessions/${s.id}/results`, { headers: auth(s) });
  assert.ok(results.body.results.some((r) => r.format === 'glb'), JSON.stringify(results.body.results.map((r) => r.filename)));
});
