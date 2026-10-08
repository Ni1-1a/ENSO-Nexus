'use strict';
/**
 * Общий клиент сканера и хука пиксельного офиса на маке: адрес сервера и ключ
 * канала из файла окружения, отправка с очередью на диске. Если сервер
 * недоступен, запись сохраняется в очередь и досылается при следующем вызове
 * (ТЗ, раздел 9). Без зависимостей.
 *
 * Файл окружения (по умолчанию ~/enso/mac/office.env):
 *   OFFICE_URL=https://enso-nexus.com/office
 *   OFFICE_INGEST_KEY=<ключ, тот же, что OFFICE_INGEST_KEY в .env сервера>
 *   OFFICE_QUEUE_DIR=~/enso/office-queue        (необязательно)
 *   OFFICE_MACHINE=mac                         (необязательно)
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const home = os.homedir();
const expand = (p) => String(p || '').replace(/^~(?=$|\/)/, home);

function readEnvFile(file) {
  const out = {};
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    out[m[1]] = m[2].replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  }
  return out;
}

/** Настройки: переменные процесса сильнее файла окружения. */
function settings() {
  const file = expand(process.env.OFFICE_ENV_FILE || '~/enso/mac/office.env');
  const fromFile = readEnvFile(file);
  const get = (key, def = '') => (process.env[key] !== undefined ? process.env[key] : (fromFile[key] !== undefined ? fromFile[key] : def));
  return {
    envFile: file,
    url: String(get('OFFICE_URL', '')).replace(/\/+$/, ''),
    key: String(get('OFFICE_INGEST_KEY', '')),
    machine: String(get('OFFICE_MACHINE', 'mac')).toLowerCase(),
    queueDir: expand(get('OFFICE_QUEUE_DIR', '~/enso/office-queue')),
    logFile: expand(get('OFFICE_LOG_FILE', '~/enso/logs/office-mac.log')),
    timeoutMs: Number(get('OFFICE_TIMEOUT_MS', 20000)) || 20000,
  };
}

function log(cfg, line) {
  try {
    fs.mkdirSync(path.dirname(cfg.logFile), { recursive: true });
    fs.appendFileSync(cfg.logFile, `${new Date().toISOString()} ${line}\n`);
  } catch { /* журнал не обязателен */ }
}

/** POST JSON с ключом; бросает при сетевой ошибке или не-2xx. */
async function post(cfg, apiPath, body) {
  if (!cfg.url) throw new Error(`OFFICE_URL не задан: заполните ${cfg.envFile}`);
  if (!cfg.key) throw new Error(`OFFICE_INGEST_KEY не задан: заполните ${cfg.envFile}`);
  const res = await fetch(`${cfg.url}/api/${apiPath.replace(/^\/+/, '')}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Office-Key': cfg.key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Сервер офиса ответил ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function get(cfg, apiPath) {
  const res = await fetch(`${cfg.url}/api/${apiPath.replace(/^\/+/, '')}`, { headers: { 'X-Office-Key': cfg.key }, signal: AbortSignal.timeout(cfg.timeoutMs) });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) { const err = new Error((data && data.error) || `Сервер офиса ответил ${res.status}`); err.status = res.status; throw err; }
  return data;
}

/* ---------------- очередь ---------------- */

/** Ответы, после которых повторять бессмысленно: сервер разобрал запрос и отказал по содержанию. */
const PERMANENT = new Set([400, 422]);

function enqueue(cfg, apiPath, body) {
  fs.mkdirSync(cfg.queueDir, { recursive: true });
  const name = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`;
  const tmp = path.join(cfg.queueDir, `.${name}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify({ apiPath, body, queuedAt: new Date().toISOString() }));
  fs.renameSync(tmp, path.join(cfg.queueDir, name));
  return name;
}

/** Дослать очередь; возвращает число отправленных. Останавливается на первой сетевой ошибке. */
async function flush(cfg, { max = 200 } = {}) {
  let files = [];
  try { files = fs.readdirSync(cfg.queueDir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).sort(); } catch { return 0; }
  let sent = 0;
  for (const file of files.slice(0, max)) {
    const full = path.join(cfg.queueDir, file);
    let item;
    try { item = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { fs.unlinkSync(full); continue; }
    try {
      await post(cfg, item.apiPath, item.body);
      fs.unlinkSync(full);
      sent++;
    } catch (err) {
      // 400/422 — запись сервер не примет никогда: убрать из очереди; 403 (ключ ещё не вписан), 413 (пока велик лимит),
      // 404 (офис ещё не выложен), 429, 5xx — временно, остаётся до следующего раза
      if (PERMANENT.has(err.status)) { log(cfg, `очередь: ${file} отвергнута сервером (${err.status}): ${err.message}`); fs.unlinkSync(full); continue; }
      log(cfg, `очередь: сервер недоступен (${err.message}); осталось ${files.length - sent}`);
      break;
    }
  }
  return sent;
}

/** Отправить сейчас или положить в очередь. */
async function send(cfg, apiPath, body) {
  try {
    const out = await post(cfg, apiPath, body);
    return { sent: true, out };
  } catch (err) {
    if (PERMANENT.has(err.status)) throw err;
    const name = enqueue(cfg, apiPath, body);
    log(cfg, `в очередь ${name}: ${err.message}`);
    return { sent: false, queued: name, error: err.message };
  }
}

module.exports = { settings, post, get, send, flush, enqueue, log, expand, readEnvFile };
