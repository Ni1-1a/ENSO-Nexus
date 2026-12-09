'use strict';
/**
 * Claude по подписке владельца (провайдер `claude-sub`, тестовый маршрут 13.10.2026).
 *
 * Подписка личная: условия Anthropic не разрешают раздавать её другим людям.
 * Поэтому провайдер отвечает ТОЛЬКО записи с `owner: true` — и не открывается
 * ни отметкой cloudAi, ни CLOUD_AI_OPEN, ни списком «открыто всем». Остальные
 * не видят его даже в списке моделей.
 *
 * Настоящий шлюз мака не вызывается: адрес указывает на поддельный
 * OpenAI-совместимый сервер, поднятый здесь же.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');

process.env.DATA_DIR = path.join(os.tmpdir(), `pilot1-claudesub-${process.pid}`);
process.env.USERS_FILE = path.join(os.tmpdir(), `pilot1-claudesub-users-${process.pid}.json`);
process.env.ANTHROPIC_API_KEY = '';
process.env.LOCAL_AI_TIMEOUT = '5000';
delete process.env.CLOUD_AI_OPEN;
process.env.CLOUD_AI_OPEN_PROVIDERS = 'claude-sub,kimi';

const { test, before, after } = require('node:test');
const assert = require('node:assert');

let server = null;
let requests = [];

function startFakeServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { /* не JSON */ }
        requests.push({ url: req.url, body: parsed, auth: req.headers.authorization || '' });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        send({ choices: [{ delta: { content: 'ответ подписки' } }] });
        send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
        res.end('data: [DONE]\n\n');
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/sub/claude/v1`));
  });
}

function stubModelManager() {
  const p = require.resolve('../server/services/model-manager');
  require.cache[p] = {
    id: p, filename: p, loaded: true, exports: {
      ensureLoaded: async () => {}, acquireUse: () => {}, releaseUse: () => {},
      desiredContext: () => 32768, listLoaded: async () => [],
      feasibility: async () => ({ feasible: true, note: '' }),
    },
  };
}

let adapter, users, cloudAccess, providers, config, db, now;

/** Человек в users.json с нужными флагами; возвращает его запись. */
function makeUser(lastName, firstName, flags) {
  const res = users.enter({ lastName, firstName, pin: '2468' });
  assert.strictEqual(res.status, 'active');
  const store = JSON.parse(fs.readFileSync(process.env.USERS_FILE, 'utf8'));
  const rec = store.users.find((u) => u.id === res.user.id);
  Object.assign(rec, flags);
  fs.writeFileSync(process.env.USERS_FILE, JSON.stringify(store, null, 2));
  return users.byId(rec.id);
}

function makeSession(userId) {
  const id = `sub-${crypto.randomBytes(6).toString('hex')}`;
  db.prepare('INSERT INTO sessions (id, token, user_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?)')
    .run(id, 'tok', userId || '', 'idle', now(), now());
  return id;
}

const call = (sid) => adapter.plainCall({
  system: 'с', sessionId: sid, route: { provider: 'claude-sub', model: 'claude-sonnet-5-5' },
  messages: [{ role: 'user', content: 'привет' }],
});

before(async () => {
  process.env.CLAUDE_SUB_BASE_URL = await startFakeServer();
  process.env.CLAUDE_SUB_API_KEY = 'sk-enso-sub-test';
  process.env.LOCAL_AI_BASE_URL = 'http://127.0.0.1:9/v1';
  stubModelManager();
  adapter = require('../server/services/claude/adapter');
  users = require('../server/services/users');
  cloudAccess = require('../server/services/ai/cloud-access');
  providers = require('../server/services/providers');
  config = require('../server/config');
  ({ db, now } = require('../server/db'));
});

after(() => {
  if (server) server.close();
  fs.rmSync(process.env.USERS_FILE, { force: true });
});

test('владелец доходит до шлюза подписки — с ключом маршрута', async () => {
  const owner = makeUser('Владельцев', 'Никита', { owner: true });
  requests = [];
  const out = await call(makeSession(owner.id));
  assert.strictEqual(out.text, 'ответ подписки');
  assert.strictEqual(requests.length, 1);
  assert.strictEqual(requests[0].url, '/sub/claude/v1/chat/completions');
  assert.strictEqual(requests[0].auth, 'Bearer sk-enso-sub-test');
  assert.strictEqual(requests[0].body.model, 'claude-sonnet-5-5');
});

test('отметка cloudAi подписку НЕ открывает — запрос никуда не уходит', async () => {
  const u = makeUser('Облачнов', 'Пётр', { cloudAi: true });
  requests = [];
  await assert.rejects(() => call(makeSession(u.id)), (err) => {
    assert.ok(err instanceof adapter.AiUnavailableError);
    assert.match(err.message, /только владельцу/);
    return true;
  });
  assert.strictEqual(requests.length, 0);
});

test('ни CLOUD_AI_OPEN, ни список «открыто всем» подписку не открывают', async () => {
  const u = makeUser('Обычнов', 'Иван', {});
  assert.strictEqual(cloudAccess.openToEveryone('claude-sub'), false, 'в CLOUD_AI_OPEN_PROVIDERS он есть, но открываться не должен');
  const was = config.cloudAiOpen;
  config.cloudAiOpen = true;
  try {
    requests = [];
    await assert.rejects(() => call(makeSession(u.id)), /только владельцу/);
    assert.strictEqual(requests.length, 0);
    // а обычный Kimi при CLOUD_AI_OPEN открыт — значит, отказ именно про подписку
    assert.strictEqual(cloudAccess.userAllowed(u, 'kimi'), true);
  } finally {
    config.cloudAiOpen = was;
  }
});

test('проект без хозяина подписку не получает', async () => {
  requests = [];
  await assert.rejects(() => call(makeSession('')), /только владельцу/);
  assert.strictEqual(requests.length, 0);
});

test('в списке моделей подписку видит только владелец', async () => {
  const owner = makeUser('Хозяинов', 'Олег', { owner: true });
  const other = makeUser('Гостев', 'Семён', { cloudAi: true });
  const ownList = await providers.listProvidersFor(owner, 'enso-nexus.com');
  const otherList = await providers.listProvidersFor(other, 'enso-nexus.com');
  const anonList = await providers.listProvidersFor(null, 'enso-nexus.com');
  const mine = ownList.find((p) => p.id === 'claude-sub');
  assert.ok(mine && mine.available, 'владельцу провайдер виден и доступен');
  assert.ok(!otherList.some((p) => p.id === 'claude-sub'), 'человеку с cloudAi не виден вовсе');
  assert.ok(!anonList.some((p) => p.id === 'claude-sub'), 'анониму не виден вовсе');
  const v = await providers.validateChoice('claude-sub', 'claude-sonnet-5-5', other, 'enso-nexus.com');
  assert.strictEqual(v.ok, false, 'чужой выбор подписки отклоняется');
  assert.match(v.error, /только владельцу/, 'причина — человек, а не адрес');
});

test('подписка не попадает в счётчик расходов: за токены не платим', () => {
  const pricing = require('../server/services/pricing');
  assert.strictEqual(pricing.costUsd('claude-sub', 'claude-sonnet-5-5', { input_tokens: 1e6, output_tokens: 1e6 }), 0);
});
