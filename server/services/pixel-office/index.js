'use strict';
/**
 * Офис — служба модуля (ТЗ 08.10.2026). Склеивает части: базу,
 * реестр, журнал, раннер, чат и сканер этой машины. Страница /office сама
 * ничего не читает и не запускает — только это API.
 *
 * Сканер здесь — для машины, на которой работает сервер (корни —
 * OFFICE_SCAN_ROOTS, по умолчанию папка платформы): по расписанию раз в
 * OFFICE_SCAN_INTERVAL_MINUTES и при изменении файлов .claude/agents.
 * Сканер мака — scripts/office/scan.js, он шлёт снимок в ingest.
 */
const fs = require('node:fs');
const path = require('node:path');
const config = require('../../config');
const dbModule = require('./db');
const floors = require('./floors');
const registry = require('./registry');
const runs = require('./runs');
const runner = require('./runner');
const chat = require('./chat');
const scanner = require('./scanner');
const presence = require('./presence');

let timer = null;
const watchers = [];
let watchTimer = null;
let lastScan = null;

/** Снимок этой машины → реестр. Ошибка обхода не роняет сервер: пишется в журнал процесса. */
function scanLocal() {
  const roots = config.officeScanRoots.filter((r) => r && fs.existsSync(r));
  const snapshot = scanner.scan({ roots, machine: config.officeMachine, ...floors.scanDefaults() });
  const counts = registry.ingestSnapshot(snapshot);
  lastScan = { at: snapshot.scannedAt, agents: snapshot.agents.length, counts };
  return lastScan;
}

function watchAgentDirs(roots) {
  for (const w of watchers.splice(0)) { try { w.close(); } catch { /* уже закрыт */ } }
  for (const root of roots) {
    let repos = [];
    try { repos = scanner.findRepos(root, floors.scanDefaults()); } catch { repos = []; }
    for (const repo of repos) {
      for (const sub of ['agents', 'skills', 'commands']) {
        const dir = path.join(repo, '.claude', sub);
        if (!fs.existsSync(dir)) continue;
        try {
          const w = fs.watch(dir, { recursive: true }, () => {
            clearTimeout(watchTimer);
            watchTimer = setTimeout(() => { try { scanLocal(); } catch (err) { console.warn('[pixel-office] сканер:', err.message); } }, 2000);
            watchTimer.unref();
          });
          w.unref();
          watchers.push(w);
        } catch { /* наблюдение недоступно на этой файловой системе — остаётся расписание */ }
      }
    }
  }
}

function schedule() {
  if (timer) { clearInterval(timer); timer = null; }
  const minutes = config.officeScanIntervalMinutes;
  if (minutes <= 0) return;
  timer = setInterval(() => {
    try { registry.syncPlatformAgents(); scanLocal(); } catch (err) { console.warn('[pixel-office] сканер по расписанию:', err.message); }
  }, minutes * 60_000);
  timer.unref();
}

/** Вызывается при сборке приложения. */
function init() {
  dbModule.open();
  registry.seedFloors();
  registry.syncPlatformAgents();
  const interrupted = runs.recoverInterrupted();
  if (interrupted) console.log(`[pixel-office] прерванных запусков после перезапуска: ${interrupted}`);
  try { scanLocal(); } catch (err) { console.warn('[pixel-office] сканер при старте:', err.message); }
  if (config.officeScanIntervalMinutes > 0) {
    schedule();
    watchAgentDirs(config.officeScanRoots.filter((r) => r && fs.existsSync(r)));
  }
}

/** Для тестов: остановить расписание и закрыть базу. */
function shutdown() {
  if (timer) { clearInterval(timer); timer = null; }
  clearTimeout(watchTimer);
  for (const w of watchers.splice(0)) { try { w.close(); } catch { /* уже закрыт */ } }
  dbModule.close();
}

/** Сводка снимка без путей файловой системы: наружу уходят только дата и число агентов. */
function scanBrief(meta) {
  return meta && typeof meta === 'object' ? { at: meta.at, agents: meta.agents } : null;
}

function status() {
  return {
    machine: config.officeMachine,
    runner: config.officeRunner,
    runnerReady: config.officeRunner && !!runner.sdk(),
    runnerAuth: config.officeRunnerAuth,
    runPermissions: config.officeRunPermissions,
    accessKey: !!config.officeAccessKey,
    lastScan,
    scans: { mac: scanBrief(registry.meta('scan:mac')), server: scanBrief(registry.meta('scan:server')) },
    limits: runs.limits(),
    floors: floors.floors(),
  };
}

module.exports = { init, shutdown, status, scanLocal, registry, runs, runner, chat, floors, scanner, presence, db: dbModule };
