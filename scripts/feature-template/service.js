'use strict';
/**
 * Модуль «__NAME__» — служба: таблица __TABLE__ в основной SQLite вне TTL
 * сессий, записи живут в проекте; результат готовится в фоне
 * (queued → running → done | failed, клиент опрашивает).
 *
 * Правило платформы (CD-1): нейросеть интерпретирует и планирует, числа и
 * геометрию считает код. Обращение к модели — ТОЛЬКО через
 * services/claude/adapter.js (CD-4), промт — ТОЛЬКО из prompts/ (AG-1),
 * ответ — по JSON Schema и валидируется (AG-2). В заготовке обращения к
 * модели нет: run() помечает запись готовой. Заполняется по паспорту
 * docs/features/__SLUG__/FEATURE.md.
 */
const crypto = require('node:crypto');
const { db, now } = require('../../db');
const projects = require('../projects');

db.exec(`
CREATE TABLE IF NOT EXISTS __TABLE__ (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',    -- queued | running | done | failed
  progress TEXT NOT NULL DEFAULT '',
  error_text TEXT NOT NULL DEFAULT '',
  result_json TEXT,
  created_by TEXT NOT NULL DEFAULT '',
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx___TABLE___project ON __TABLE__(project_id, deleted_at, created_at);
`);

const MAX_TITLE = 200;
const PROJECT_ID_RE = /^[\w-]{1,64}$/;
const NOT_FOUND = 'Запись не найдена';

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const userName = (user) => (user ? `${user.lastName || ''} ${user.firstName || ''}`.trim() : '');

function rowById(id) {
  return db.prepare('SELECT * FROM __TABLE__ WHERE id = ?').get(id) || null;
}

function toView(r, full, user) {
  let result = null;
  try { result = r.result_json ? JSON.parse(r.result_json) : null; } catch { result = null; }
  const out = {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    status: r.status,
    progress: r.progress || '',
    error: r.error_text || '',
    createdBy: r.created_by,
    createdByName: r.created_by_name,
    createdAt: r.created_at,
    finishedAt: r.finished_at || null,
  };
  if (full) {
    out.result = result;
    out.canDelete = !projects.entityDenial(r, user, { write: true, notFound: NOT_FOUND });
  }
  return out;
}

/** Проект записи: пустой — «Ранние работы»; чужой или удалённый — 404 (CD-13). */
function resolveProject(raw, user) {
  if (raw != null && typeof raw !== 'string') throw httpError(400, 'Некорректный идентификатор проекта');
  const s = String(raw == null ? '' : raw).trim();
  if (!s) { projects.ensureLegacy(); return projects.LEGACY_ID; }
  if (!PROJECT_ID_RE.test(s)) throw httpError(400, 'Некорректный идентификатор проекта');
  const access = projects.accessTo(s, user);
  if (!access.see || access.deleted) throw httpError(404, 'Проект не найден');
  return s;
}

/** Отказ по правилу записи модуля: чужой проект — 404, чужая запись на правку — 403. */
function denial(row, user, opts = {}) {
  return projects.entityDenial(row, user, { notFound: NOT_FOUND, ...opts });
}

/** Запись по ссылке — читает тот, кто видит проект. */
function get(id, user) {
  const r = rowById(id);
  const d = denial(r, user);
  if (d) throw httpError(d.status, d.error);
  if (r.deleted_at) throw httpError(404, NOT_FOUND);
  return toView(r, true, user);
}

/** Создать запись: заводится здесь, результат готовит start(). */
function create({ projectId = '', title, user = null }) {
  if (title != null && typeof title !== 'string') throw httpError(400, 'Поле title должно быть строкой');
  const text = clip(title, MAX_TITLE + 1);
  if (!text) throw httpError(422, 'Укажите название записи');
  if (text.length > MAX_TITLE) throw httpError(422, `Название длиннее ${MAX_TITLE} знаков — сократите его`);
  const pid = resolveProject(projectId, user);
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO __TABLE__
      (id, project_id, title, status, created_by, created_by_name, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?)`)
    .run(id, pid, text, 'queued', (user && user.id) || '', userName(user), now(), now());
  projects.touch(pid);
  return toView(rowById(id), true, user);
}

/** Записи проекта (или всех видимых проектов), новые сверху. */
function list({ projectId = '', user = null, limit = 50 } = {}) {
  const pid = projects.filterId(projectId, user);
  const n = Math.max(1, Math.min(200, limit));
  let rows;
  if (pid) {
    rows = db.prepare('SELECT * FROM __TABLE__ WHERE project_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT ?').all(pid, n);
  } else {
    rows = projects.onlyVisible(
      db.prepare('SELECT * FROM __TABLE__ WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT ?').all(n * 4), user,
    ).slice(0, n);
  }
  return rows.map((r) => toView(r, false, user));
}

/** Мягкое удаление: автор записи или владелец проекта. */
function remove(id, user) {
  const r = rowById(id);
  const d = denial(r, user, { write: true });
  if (d) throw httpError(d.status, d.error);
  if (r.deleted_at) throw httpError(404, NOT_FOUND);
  db.prepare('UPDATE __TABLE__ SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now(), now(), id);
  return true;
}

/* ---------------- выполнение в фоне ---------------- */

const running = new Set();

function setProgress(id, progress) {
  db.prepare("UPDATE __TABLE__ SET status = 'running', progress = ?, updated_at = ? WHERE id = ?").run(progress, now(), id);
}

function finish(id, result) {
  db.prepare("UPDATE __TABLE__ SET status = 'done', progress = '', result_json = ?, finished_at = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(result), now(), now(), id);
}

function fail(id, message) {
  db.prepare("UPDATE __TABLE__ SET status = 'failed', progress = '', error_text = ?, finished_at = ?, updated_at = ? WHERE id = ?")
    .run(message, now(), now(), id);
}

/**
 * Работа над записью. В заготовке — один шаг без нейросети. Реальная работа
 * пишется здесь по сценарию паспорта; каждый шаг — setProgress с подписью,
 * которую видит человек (UI-12).
 */
async function run(id) {
  try {
    const row = rowById(id);
    if (!row || row.deleted_at) return;
    setProgress(id, 'Выполняется…');
    finish(id, { text: `Запись «${row.title}» готова.` });
  } catch (err) {
    fail(id, err.message || 'Не удалось выполнить. Повторите позже.');
  } finally {
    running.delete(id);
  }
}

function start(id) {
  if (running.has(id)) return false;
  running.add(id);
  setImmediate(() => run(id).catch((err) => console.error('[__SLUG__] запись упала:', err.message)));
  return true;
}

/** Записи, прерванные перезапуском, помечаются ошибкой при первом обращении к модулю. */
function recoverInterrupted() {
  const r = db.prepare(`UPDATE __TABLE__ SET status = 'failed', progress = '',
      error_text = 'Работа прервана перезапуском сервера — создайте запись ещё раз.',
      finished_at = ?, updated_at = ? WHERE status IN ('queued','running')`).run(now(), now());
  if (r.changes) console.log(`[__SLUG__/recovery] прерванных записей: ${r.changes}`);
}

/** Строка состояния модуля в сводке проекта (projects.summarize) — подключается руками. */
function summary(projectId) {
  const row = db.prepare('SELECT count(*) AS n, max(created_at) AS at FROM __TABLE__ WHERE project_id = ? AND deleted_at IS NULL')
    .get(projectId);
  if (!row || !row.n) return { state: 'none', count: 0, line: 'Не создавалось' };
  return { state: 'ok', count: row.n, line: `${row.n} зап.`, at: row.at };
}

module.exports = { MAX_TITLE, create, list, get, remove, start, recoverInterrupted, summary, _run: run };
