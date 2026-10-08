#!/usr/bin/env node
'use strict';
/**
 * Установка части пиксельного офиса на маке (ТЗ, разделы 4 и 9):
 *   1) ~/enso/mac/office.env — адрес сервера и ключ канала (ключ генерируется,
 *      тот же ключ нужно вписать в OFFICE_INGEST_KEY на сервере);
 *   2) хуки Claude Code в ~/.claude/settings.json — SessionStart (снимок агентов,
 *      не чаще раза в 10 минут), SubagentStop и SessionEnd (журнал запусков);
 *      существующие настройки и хуки сохраняются, свои добавляются один раз;
 *   3) папки очереди и журнала.
 *
 *   node scripts/office/install-mac.js [--url https://enso-nexus.com/office] [--key <ключ>] [--uninstall]
 *
 * launchd не используется: фоновые процессы не читают ~/Desktop (TCC), а сессии
 * Claude Code работают в папке Work и доступ имеют.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const HOME = os.homedir();
const SETTINGS = path.join(HOME, '.claude', 'settings.json');
const ENV_FILE = path.join(HOME, 'enso', 'mac', 'office.env');
const QUEUE_DIR = path.join(HOME, 'enso', 'office-queue');
const LOG_DIR = path.join(HOME, 'enso', 'logs');
const HOOK = path.join(__dirname, 'hook.js');
const MARK = 'enso-pixel-office';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return out;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function hookEntry(event) {
  const entry = { type: 'command', command: `"${process.execPath}" "${HOOK}"`, timeout: event === 'SessionEnd' ? 20 : 60, async: event !== 'SessionEnd' };
  return { matcher: '', hooks: [entry], [MARK]: true };
}

function installHooks(settings) {
  const next = settings && typeof settings === 'object' ? settings : {};
  next.hooks = next.hooks && typeof next.hooks === 'object' ? next.hooks : {};
  for (const event of ['SessionStart', 'SubagentStop', 'SessionEnd']) {
    const list = Array.isArray(next.hooks[event]) ? next.hooks[event] : [];
    const kept = list.filter((g) => !(g && g[MARK]));
    kept.push(hookEntry(event));
    next.hooks[event] = kept;
  }
  return next;
}

function uninstallHooks(settings) {
  if (!settings || !settings.hooks) return settings;
  for (const event of Object.keys(settings.hooks)) {
    if (!Array.isArray(settings.hooks[event])) continue;
    settings.hooks[event] = settings.hooks[event].filter((g) => !(g && g[MARK]));
    if (!settings.hooks[event].length) delete settings.hooks[event];
  }
  return settings;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const settings = readJson(SETTINGS) || {};
  if (args.uninstall) {
    writeAtomic(SETTINGS, `${JSON.stringify(uninstallHooks(settings), null, 2)}\n`);
    console.log(`хуки офиса сняты: ${SETTINGS}`);
    return;
  }
  // 1. файл окружения
  let env = {};
  try {
    for (const line of fs.readFileSync(ENV_FILE, 'utf8').split('\n')) {
      const m = /^\s*([A-Z_]+)\s*=\s*(.*)$/.exec(line);
      if (m && !line.trim().startsWith('#')) env[m[1]] = m[2];
    }
  } catch { env = {}; }
  const url = String(args.url || env.OFFICE_URL || 'https://enso-nexus.com/office');
  const key = String(args.key || env.OFFICE_INGEST_KEY || crypto.randomBytes(24).toString('hex'));
  const text = [
    '# Пиксельный офис — канал мака с сервером платформы (scripts/office/office-client.js).',
    '# Тот же OFFICE_INGEST_KEY должен стоять в .env сервера. Файл в git не уезжает.',
    `OFFICE_URL=${url}`,
    `OFFICE_INGEST_KEY=${key}`,
    'OFFICE_MACHINE=mac',
    `OFFICE_QUEUE_DIR=${QUEUE_DIR}`,
    `OFFICE_LOG_FILE=${path.join(LOG_DIR, 'office-mac.log')}`,
    `OFFICE_SCAN_CONFIG=${path.join(__dirname, 'scan.config.json')}`,
    '',
  ].join('\n');
  writeAtomic(ENV_FILE, text);
  try { fs.chmodSync(ENV_FILE, 0o600); } catch { /* не критично */ }
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
  // 2. хуки
  writeAtomic(SETTINGS, `${JSON.stringify(installHooks(settings), null, 2)}\n`);
  console.log(`окружение: ${ENV_FILE}`);
  console.log(`хуки Claude Code: ${SETTINGS} (SessionStart, SubagentStop, SessionEnd)`);
  console.log(`очередь: ${QUEUE_DIR}`);
  console.log(`ключ канала — в ${ENV_FILE} (OFFICE_INGEST_KEY); тот же ключ вписать в .env сервера`);
  console.log('хуки подхватываются новыми сессиями Claude Code; первый снимок — node scripts/office/scan.js');
}

if (require.main === module) main();

module.exports = { installHooks, uninstallHooks, hookEntry, MARK };
