'use strict';
/**
 * База пиксельного офиса — отдельный файл data/pixel-office.db (SQLite, как и
 * вся платформа: правило CD-2 запрещает переход на PostgreSQL без решения
 * владельца; ТЗ говорит «отдельная схема» — отдельный файл и есть отдельная
 * схема). Боевые таблицы app.db офис только читает (людей, служебную сессию).
 *
 * Таблицы: pixel_office_agents (реестр), pixel_office_overrides (ручные поля,
 * которые сканер не затирает), pixel_office_runs (журнал запусков),
 * pixel_office_model_changes (история смены мозгов), pixel_office_floors,
 * pixel_office_meta. Миграции — аддитивные (CREATE IF NOT EXISTS + ALTER).
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('../../config');

let handle = null;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS pixel_office_agents (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,                 -- claude-code | claude-code-session | platform | director
  machine TEXT NOT NULL DEFAULT '',     -- mac | server | platform
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT '',     -- назначение одной строкой (авто, правится в overrides)
  system_prompt TEXT NOT NULL DEFAULT '',
  skills TEXT NOT NULL DEFAULT '[]',    -- JSON [{name, description, path, kind}]
  tools TEXT NOT NULL DEFAULT '[]',     -- JSON [string]
  disallowed_tools TEXT NOT NULL DEFAULT '[]',
  mcp TEXT NOT NULL DEFAULT '[]',       -- JSON [string]
  model TEXT NOT NULL DEFAULT '',       -- модель из источника (как записана: opus | claude-…)
  floor_hint INTEGER,                   -- floor: из frontmatter
  repo TEXT NOT NULL DEFAULT '',
  repo_root TEXT NOT NULL DEFAULT '',
  source_path TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active', -- active | removed | disabled
  created_at TEXT NOT NULL,
  modified_at TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  extra TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_pixel_office_agents_machine ON pixel_office_agents(machine, status);
CREATE TABLE IF NOT EXISTS pixel_office_overrides (
  agent_id TEXT PRIMARY KEY,
  floor INTEGER,
  floor_manual INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',       -- переопределение мозгов из офиса
  hidden INTEGER NOT NULL DEFAULT 0,    -- «Убрать из офиса»
  pending_file_model TEXT NOT NULL DEFAULT '', -- «Записать в файл агента» ждёт сканер той машины
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pixel_office_runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  origin TEXT NOT NULL,                 -- office | claude-code | platform
  machine TEXT NOT NULL DEFAULT '',
  external_id TEXT NOT NULL DEFAULT '', -- id сессии или субагента Claude Code — защита от повторов
  session_id TEXT NOT NULL DEFAULT '',  -- сессия Agent SDK для продолжения диалога
  request TEXT NOT NULL DEFAULT '',
  gist TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '',
  files_changed TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'running', -- running | done | failed | stopped
  error TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  turns INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_pixel_office_runs_agent ON pixel_office_runs(agent_id, started_at);
CREATE INDEX IF NOT EXISTS idx_pixel_office_runs_started ON pixel_office_runs(started_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pixel_office_runs_external ON pixel_office_runs(external_id) WHERE external_id <> '';
CREATE TABLE IF NOT EXISTS pixel_office_model_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  from_model TEXT NOT NULL DEFAULT '',
  to_model TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'office', -- office | file | reset
  changed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pixel_office_model_changes_agent ON pixel_office_model_changes(agent_id, changed_at);
CREATE TABLE IF NOT EXISTS pixel_office_floors (
  n INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  who TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS pixel_office_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function open() {
  if (handle) return handle;
  fs.mkdirSync(config.dataDir, { recursive: true });
  const file = path.join(config.dataDir, 'pixel-office.db');
  handle = new DatabaseSync(file);
  try { fs.chmodSync(file, 0o600); } catch { /* чужая файловая система */ }
  handle.exec(SCHEMA);
  return handle;
}

/** Для тестов: закрыть и забыть соединение (новый DATA_DIR — новая база). */
function close() {
  if (handle) { try { handle.close(); } catch { /* уже закрыта */ } }
  handle = null;
}

const now = () => new Date().toISOString();

module.exports = { open, close, now };
