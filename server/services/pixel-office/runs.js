'use strict';
/**
 * Журнал запусков (ТЗ, раздел 9) — единственный ответ на вопрос «какие
 * задачи я ставил». Запись делает сервер офиса (запуски из офиса), хук Claude
 * Code (через ingest) и платформа. Лимиты (раздел 10): число запусков в час и
 * недельный потолок расхода — считаются по этому же журналу.
 */
const crypto = require('node:crypto');
const { open, now } = require('./db');
const config = require('../../config');

const STATUSES = new Set(['running', 'done', 'failed', 'stopped']);
const ORIGINS = new Set(['office', 'claude-code', 'platform']);
const WEEK_MS = 7 * 86400_000;
const HOUR_MS = 3600_000;

/** Краткая суть поручения — первая фраза, до 120 знаков (код, не модель). */
function gistOf(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const sentence = /^(.{12,}?[.!?])(\s|$)/.exec(flat);
  const base = sentence ? sentence[1] : flat;
  return base.length > 120 ? `${base.slice(0, 119).trimEnd()}…` : base;
}

const str = (v, limit) => String(v == null ? '' : v).slice(0, limit);
const int = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0);

function toPublic(row) {
  if (!row) return null;
  let files = [];
  try { files = JSON.parse(row.files_changed || '[]'); } catch { files = []; }
  const started = Date.parse(row.started_at);
  const finished = row.finished_at ? Date.parse(row.finished_at) : NaN;
  return {
    id: row.id, agentId: row.agent_id, origin: row.origin, machine: row.machine, sessionId: row.session_id,
    request: row.request, gist: row.gist, result: row.result, filesChanged: files, status: row.status, error: row.error,
    model: row.model, inputTokens: row.input_tokens, outputTokens: row.output_tokens, cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens, costUsd: row.cost_usd, turns: row.turns,
    startedAt: row.started_at, finishedAt: row.finished_at,
    durationMs: Number.isFinite(started) && Number.isFinite(finished) ? Math.max(0, finished - started) : null,
  };
}

/** Новый запуск (из офиса — status running; из хука — сразу итоговый). */
function create(fields) {
  const db = open();
  const id = fields.id || crypto.randomUUID();
  const status = STATUSES.has(fields.status) ? fields.status : 'running';
  const origin = ORIGINS.has(fields.origin) ? fields.origin : 'office';
  const request = str(fields.request, 200_000);
  db.prepare(`INSERT INTO pixel_office_runs (id, agent_id, origin, machine, external_id, session_id, request, gist, result, files_changed, status, error, model,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, turns, started_at, finished_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, str(fields.agentId, 80), origin, str(fields.machine, 40), str(fields.externalId, 200), str(fields.sessionId, 200),
    request, fields.gist ? str(fields.gist, 160) : gistOf(request), str(fields.result, 400_000), JSON.stringify(Array.isArray(fields.filesChanged) ? fields.filesChanged.slice(0, 500) : []),
    status, str(fields.error, 4000), str(fields.model, 120),
    int(fields.inputTokens), int(fields.outputTokens), int(fields.cacheReadTokens), int(fields.cacheWriteTokens), Number(fields.costUsd) || 0, int(fields.turns),
    str(fields.startedAt, 40) || now(), fields.finishedAt ? str(fields.finishedAt, 40) : (status === 'running' ? null : now()),
  );
  return get(id);
}

function finish(id, fields) {
  const db = open();
  const row = db.prepare('SELECT * FROM pixel_office_runs WHERE id = ?').get(id);
  if (!row) return null;
  const status = STATUSES.has(fields.status) ? fields.status : 'done';
  db.prepare(`UPDATE pixel_office_runs SET status = ?, result = ?, error = ?, files_changed = ?, model = ?, session_id = ?,
      input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?, cost_usd = ?, turns = ?, finished_at = ? WHERE id = ?`).run(
    status, str(fields.result ?? row.result, 400_000), str(fields.error ?? row.error, 4000),
    JSON.stringify(Array.isArray(fields.filesChanged) ? fields.filesChanged.slice(0, 500) : JSON.parse(row.files_changed || '[]')),
    str(fields.model || row.model, 120), str(fields.sessionId || row.session_id, 200),
    int(fields.inputTokens ?? row.input_tokens), int(fields.outputTokens ?? row.output_tokens), int(fields.cacheReadTokens ?? row.cache_read_tokens), int(fields.cacheWriteTokens ?? row.cache_write_tokens),
    Number(fields.costUsd ?? row.cost_usd) || 0, int(fields.turns ?? row.turns), fields.finishedAt || now(), id,
  );
  return get(id);
}

function get(id) {
  return toPublic(open().prepare('SELECT * FROM pixel_office_runs WHERE id = ?').get(String(id || '')));
}

/**
 * Запись от хука или платформы. external_id защищает от повторов: тот же
 * субагент или сессия, присланные дважды, обновляют запись, а не множат её.
 */
function ingest(record) {
  const r = record && typeof record === 'object' ? record : {};
  if (!r.agentId || typeof r.agentId !== 'string') { const e = new Error('Укажите agentId запуска'); e.status = 422; throw e; }
  if (!ORIGINS.has(r.origin)) { const e = new Error('origin запуска: office, claude-code или platform'); e.status = 422; throw e; }
  if (r.status && !STATUSES.has(r.status)) { const e = new Error('status запуска: running, done, failed или stopped'); e.status = 422; throw e; }
  for (const key of ['request', 'result', 'model', 'externalId', 'machine', 'error', 'gist']) {
    if (r[key] !== undefined && typeof r[key] !== 'string') { const e = new Error(`Поле ${key} должно быть строкой`); e.status = 400; throw e; }
  }
  const external = str(r.externalId, 200);
  if (external) {
    const existing = open().prepare('SELECT id FROM pixel_office_runs WHERE external_id = ?').get(external);
    if (existing) return { run: finish(existing.id, { ...r, status: r.status || 'done' }), duplicate: true };
  }
  return { run: create({ ...r, status: r.status || 'done' }), duplicate: false };
}

/** Журнал с фильтрами: агент, статус, период, источник; новые сверху. */
function list({ agentId = '', status = '', origin = '', from = '', to = '', limit = 50, offset = 0 } = {}) {
  const where = [];
  const args = [];
  if (agentId) { where.push('agent_id = ?'); args.push(String(agentId)); }
  if (status) {
    if (!STATUSES.has(status)) { const e = new Error('status: running, done, failed или stopped'); e.status = 422; throw e; }
    where.push('status = ?'); args.push(status);
  }
  if (origin) { where.push('origin = ?'); args.push(String(origin)); }
  if (from) { where.push('started_at >= ?'); args.push(String(from)); }
  if (to) { where.push('started_at <= ?'); args.push(String(to)); }
  const lim = Math.min(Math.max(1, Number(limit) || 50), 500);
  const off = Math.max(0, Number(offset) || 0);
  const sql = `SELECT * FROM pixel_office_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC LIMIT ? OFFSET ?`;
  const rows = open().prepare(sql).all(...args, lim, off);
  const total = open().prepare(`SELECT COUNT(*) AS n FROM pixel_office_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`).get(...args).n;
  return { runs: rows.map(toPublic), total };
}

/** Лента «Что происходило» — последние запуски по всем агентам. */
function recent(limit = 20) {
  return list({ limit }).runs;
}

/* ---------------- лимиты ---------------- */

/** Расход за окно: запуски из офиса считаются в недельный потолок. */
function usage() {
  const db = open();
  const weekAgo = new Date(Date.now() - WEEK_MS).toISOString();
  const hourAgo = new Date(Date.now() - HOUR_MS).toISOString();
  const week = db.prepare(`SELECT COUNT(*) AS runs, COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0) AS tokens, COALESCE(SUM(cost_usd), 0) AS usd
    FROM pixel_office_runs WHERE origin = 'office' AND started_at >= ?`).get(weekAgo);
  const hour = db.prepare("SELECT COUNT(*) AS runs FROM pixel_office_runs WHERE origin = 'office' AND started_at >= ?").get(hourAgo);
  return { weekRuns: week.runs, weekTokens: week.tokens, weekUsd: week.usd, hourRuns: hour.runs };
}

/** Потолки и остатки; blocked — запуск сейчас запрещён, reason — что сказать человеку. */
function limits() {
  const u = usage();
  const perHour = config.officeRunsPerHour;
  const weekTokens = config.officeWeeklyTokens;
  const weekUsd = config.officeWeeklyUsd;
  let blocked = false;
  let reason = '';
  if (perHour > 0 && u.hourRuns >= perHour) {
    blocked = true;
    reason = `Достигнут лимит запусков: ${perHour} в час. Следующий запуск станет доступен в течение часа.`;
  } else if (weekTokens > 0 && u.weekTokens >= weekTokens) {
    blocked = true;
    reason = `Достигнут недельный потолок расхода: ${fmt(u.weekTokens)} из ${fmt(weekTokens)} токенов за 7 дней. Запуск заблокирован до освобождения окна.`;
  } else if (weekUsd > 0 && u.weekUsd >= weekUsd) {
    blocked = true;
    reason = `Достигнут недельный потолок расхода: ${u.weekUsd.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} из ${weekUsd.toLocaleString('ru-RU', { maximumFractionDigits: 2 })}\u00a0USD за 7 дней. Запуск заблокирован до освобождения окна.`;
  }
  return { runsPerHour: perHour, hourRuns: u.hourRuns, weekTokens, weekTokensUsed: u.weekTokens, weekUsd, weekUsdUsed: u.weekUsd, weekRuns: u.weekRuns, blocked, reason };
}

function fmt(n) { return Number(n || 0).toLocaleString('ru-RU'); }

/** После перезапуска сервера: бывшие «идёт» — прерваны. */
function recoverInterrupted() {
  const db = open();
  const stuck = db.prepare("SELECT id FROM pixel_office_runs WHERE status = 'running' AND origin = 'office'").all();
  for (const row of stuck) finish(row.id, { status: 'failed', error: 'Запуск прерван перезапуском сервера — запустите агента повторно.' });
  return stuck.length;
}

module.exports = { create, finish, get, ingest, list, recent, usage, limits, recoverInterrupted, gistOf, STATUSES, ORIGINS };
