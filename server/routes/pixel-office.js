'use strict';
/**
 * Маршруты офиса (ТЗ, раздел 11). Монтируются на скрытом пути
 * config.officePath (по умолчанию /office): GET / — страница, /api/* — API.
 * Входа нет (решение владельца): защита — скрытый адрес, noindex на каждом
 * ответе, ограничители частоты и потолки расхода. Методы ingest принимают
 * только запросы с сервисным ключом X-Office-Key — это канал между машинами.
 */
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const config = require('../config');
const { rateLimit, logErrorResponses, wrap } = require('../middleware');
const office = require('../services/pixel-office');

const { registry, runs, runner, chat, presence } = office;
const PAGE = path.join(__dirname, '..', '..', 'public', 'pixel-office.html');

const router = express.Router();
router.use(logErrorResponses);
router.use((req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('Cache-Control', 'no-store');
  next();
});
router.use(rateLimit(config.rateLimitGeneral, 'pixel-office'));

const hostOf = (req) => String(req.headers.host || '').split(':')[0].toLowerCase();

/**
 * Точка подключения доступа (ТЗ, раздел 10): при заданном OFFICE_ACCESS_KEY всё
 * API офиса, кроме канала машин (у него свой ключ), требует X-Office-Access.
 * Пустой ключ — вход не нужен (решение владельца 08.10.2026).
 */
function sameKey(expected, given) {
  if (!expected || !given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
router.use('/api', (req, res, next) => {
  if (!config.officeAccessKey || req.path.startsWith('/ingest/')) return next();
  if (sameKey(config.officeAccessKey, String(req.headers['x-office-access'] || ''))) return next();
  res.status(401).json({ error: 'Нужен ключ доступа к офису', needKey: true });
});

/* ---------------- страница ---------------- */

router.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(PAGE, { headers: { 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex, nofollow, noarchive' } });
});

/* ---------------- реестр ---------------- */

router.get('/api/status', (req, res) => {
  res.json({ ok: true, ...office.status() });
});

router.get('/api/floors', (req, res, next) => {
  try {
    res.json({ ok: true, floors: registry.floorsWithAgents(), feed: runs.recent(20), limits: runs.limits(), machine: config.officeMachine, runner: config.officeRunner, people: presence.list() });
  } catch (err) { next(err); }
});

router.get('/api/search', (req, res, next) => {
  try { res.json({ ok: true, agents: registry.search(req.query.q) }); } catch (err) { next(err); }
});

router.get('/api/models', (req, res, next) => {
  try { res.json({ ok: true, models: office.floors.models(), defaultModel: office.floors.defaultModel() }); } catch (err) { next(err); }
});

router.get('/api/limits', (req, res) => { res.json({ ok: true, ...runs.limits() }); });

router.get('/api/agents/:id', (req, res, next) => {
  try {
    const agent = registry.get(req.params.id, { full: true });
    res.json({ ok: true, agent, run: runner.availability(agent) });
  } catch (err) { next(err); }
});

router.patch('/api/agents/:id', express.json({ limit: '64kb' }), (req, res, next) => {
  try { res.json({ ok: true, agent: registry.patch(req.params.id, req.body || {}) }); } catch (err) { next(err); }
});

router.delete('/api/agents/:id', (req, res, next) => {
  try { registry.hide(req.params.id); res.json({ ok: true }); } catch (err) { next(err); }
});

router.post('/api/agents/:id/restore', (req, res, next) => {
  try { registry.unhide(req.params.id); res.json({ ok: true, agent: registry.get(req.params.id) }); } catch (err) { next(err); }
});

router.post('/api/agents/:id/write-model', (req, res, next) => {
  try {
    const out = registry.requestFileModel(req.params.id, { localMachine: config.officeMachine, writer: office.scanner.writeModelToFile });
    res.json({ ok: true, ...out, agent: registry.get(req.params.id) });
  } catch (err) { next(err); }
});

/* ---------------- общий офис: кто из людей сейчас здесь ---------------- */

/** Отметка присутствия от открытой страницы; в ответ — все, кто сейчас в офисе. */
router.post('/api/presence', express.json({ limit: '4kb' }), (req, res, next) => {
  try {
    const me = presence.touch(req.body);
    res.json({ ok: true, me: me.id, people: presence.list() });
  } catch (err) { next(err); }
});

router.delete('/api/presence/:id', (req, res) => {
  presence.leave(req.params.id);
  res.json({ ok: true, people: presence.list() });
});

/* ---------------- поток событий ---------------- */

function sse(res) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  const send = (event, data) => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15000);
  ping.unref();
  const end = () => { clearInterval(ping); if (!res.writableEnded) res.end(); };
  return { send, end };
}

const sseError = (err) => {
  const { AiUnavailableError } = require('../services/claude/adapter');
  const status = err.status || (err instanceof AiUnavailableError ? 503 : 500);
  if (status >= 500 && !(err instanceof AiUnavailableError)) console.error('[pixel-office]', err);
  return { error: status >= 500 && !(err instanceof AiUnavailableError) && !err.status ? 'Внутренняя ошибка сервера' : (err.message || 'Внутренняя ошибка сервера'), status };
};

/** Режим «Справка»: поток — text (дельты), done (весь ответ) | error. */
router.post('/api/agents/:id/ask', rateLimit(config.rateLimitExpensive, 'pixel-office-ask'), express.json({ limit: '256kb' }), wrap(async (req, res) => {
  const body = req.body || {};
  let agent;
  try { agent = registry.get(req.params.id, { full: false }); } catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
  if (typeof body.message !== 'string' || !body.message.trim()) return res.status(422).json({ error: 'Напишите вопрос' });
  const stream = sse(res);
  stream.send('start', { agentId: agent.id, mode: 'help' });
  try {
    const out = await chat.askAgent({ agentId: agent.id, message: body.message, history: body.history, host: hostOf(req) }, { onText: (delta) => stream.send('text', { delta }) });
    stream.send('done', out);
  } catch (err) {
    stream.send('error', sseError(err));
  }
  stream.end();
}));

/** Директор здания: структурный ответ одним событием done. */
router.post('/api/director', rateLimit(config.rateLimitExpensive, 'pixel-office-director'), express.json({ limit: '256kb' }), wrap(async (req, res) => {
  const body = req.body || {};
  if (typeof body.message !== 'string' || !body.message.trim()) return res.status(422).json({ error: 'Напишите вопрос директору' });
  const stream = sse(res);
  stream.send('start', { mode: 'director' });
  try {
    const out = await chat.director({ message: body.message, history: body.history, host: hostOf(req) });
    stream.send('done', out);
  } catch (err) {
    stream.send('error', sseError(err));
  }
  stream.end();
}));

/** Режим «Запуск»: настоящий агент, поток событий раннера до done. */
router.post('/api/agents/:id/run', rateLimit(config.rateLimitExpensive, 'pixel-office-run'), express.json({ limit: '256kb' }), (req, res) => {
  const body = req.body || {};
  let agent;
  try { agent = registry.get(req.params.id, { full: true }); } catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
  if (typeof body.message !== 'string') return res.status(400).json({ error: 'Поле message должно быть строкой' });
  if (body.sessionId !== undefined && typeof body.sessionId !== 'string') return res.status(400).json({ error: 'Поле sessionId должно быть строкой' });
  let run;
  try { run = runner.start({ agent, prompt: body.message, resume: body.sessionId || '' }); } catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
  const stream = sse(res);
  stream.send('run', { runId: run.id, agentId: agent.id, model: agent.model });
  const unsubscribe = runner.subscribe(run.id, (event) => {
    stream.send(event.type, event);
    if (event.type === 'done') { stream.end(); }
  });
  // «close» у req в Node 16+ приходит сразу после чтения тела; отписываемся по закрытию ответа
  res.on('close', () => { if (unsubscribe) unsubscribe(); });
});

/** Переподключение к идущему или недавнему запуску. */
router.get('/api/runs/:id/events', (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) return res.status(404).json({ error: 'Запуск не найден' });
  const stream = sse(res);
  const unsubscribe = runner.subscribe(run.id, (event) => { stream.send(event.type, event); if (event.type === 'done') stream.end(); });
  if (!unsubscribe) { stream.send('done', { status: run.status, error: run.error, result: run.result, run }); stream.end(); return; }
  res.on('close', () => unsubscribe());
});

router.post('/api/runs/:id/stop', (req, res, next) => {
  try { res.json({ ok: true, run: runner.stop(req.params.id) }); } catch (err) { next(err); }
});

/* ---------------- журнал ---------------- */

router.get('/api/runs', (req, res, next) => {
  try {
    const q = req.query;
    res.json({ ok: true, ...runs.list({ agentId: q.agent, status: q.status, origin: q.origin, from: q.from, to: q.to, limit: q.limit, offset: q.offset }) });
  } catch (err) { next(err); }
});

router.get('/api/runs/:id', (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) return res.status(404).json({ error: 'Запуск не найден' });
  res.json({ ok: true, run });
});

/* ---------------- ingest: канал между машинами ---------------- */

function keyOk(req) {
  return sameKey(config.officeIngestKey, String(req.headers['x-office-key'] || ''));
}

function requireKey(req, res, next) {
  if (!config.officeIngestKey) return res.status(503).json({ error: 'Канал сканера не настроен: задайте OFFICE_INGEST_KEY на сервере' });
  if (!keyOk(req)) return res.status(403).json({ error: 'Неверный ключ канала офиса' });
  next();
}

router.post('/api/ingest/agents', requireKey, express.json({ limit: '32mb' }), (req, res, next) => {
  try {
    const counts = registry.ingestSnapshot(req.body);
    res.json({ ok: true, counts, pending: registry.pendingFileModels(req.body.machine) });
  } catch (err) { next(err); }
});

router.post('/api/ingest/runs', requireKey, express.json({ limit: '4mb' }), (req, res, next) => {
  try {
    const body = req.body || {};
    const records = Array.isArray(body.runs) ? body.runs : [body];
    if (records.length > 200) return res.status(422).json({ error: 'За один запрос принимается до 200 записей' });
    const out = records.map((r) => runs.ingest(r));
    res.json({ ok: true, accepted: out.length, duplicates: out.filter((o) => o.duplicate).length, ids: out.map((o) => o.run.id) });
  } catch (err) { next(err); }
});

router.get('/api/ingest/pending', requireKey, (req, res) => {
  res.json({ ok: true, pending: registry.pendingFileModels(req.query.machine) });
});

router.post('/api/ingest/pending/:id', requireKey, express.json({ limit: '16kb' }), (req, res, next) => {
  try {
    const body = req.body || {};
    registry.pendingDone(req.params.id, { ok: body.ok === true, error: typeof body.error === 'string' ? body.error : '' });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

/** Карта сайта и поисковики: офис закрыт (ТЗ, раздел 10). */
function robots(req, res) {
  res.type('text/plain');
  res.setHeader('Cache-Control', 'no-cache');
  const lines = ['User-agent: *'];
  // путь по умолчанию запрещается явно; нестандартный скрытый путь в robots.txt не называется
  if (config.officePath === '/office') lines.push('Disallow: /office');
  lines.push('Disallow: /api/');
  res.send(`${lines.join('\n')}\n`);
}

module.exports = { router, robots };
