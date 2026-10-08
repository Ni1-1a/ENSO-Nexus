#!/usr/bin/env node
'use strict';
/**
 * Сканер пиксельного офиса на маке (ТЗ, раздел 4): обходит корни из
 * scan.config.json, собирает снимок агентов Claude Code и шлёт его на сервер
 * платформы по защищённому каналу (X-Office-Key). Заодно выполняет отложенные
 * «Записать в файл агента» для этой машины и досылает очередь хука.
 *
 *   node scripts/office/scan.js                 # снимок → сервер
 *   node scripts/office/scan.js --dry-run       # только показать, что нашлось
 *   node scripts/office/scan.js --config <файл> # другой список корней
 *   node scripts/office/scan.js --if-older 10   # сканировать, только если прошлый снимок старше N минут
 *
 * Запускается руками и из хуков Claude Code (scripts/office/hook.js): launchd
 * на маке не читает ~/Desktop (TCC), поэтому расписание живёт в хуках —
 * сессия Claude Code и так работает в папке Work.
 */
const fs = require('node:fs');
const path = require('node:path');
const scanner = require('../../server/services/pixel-office/scanner');
const client = require('./office-client');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else out._.push(a);
  }
  return out;
}

function loadScanConfig(file) {
  const text = fs.readFileSync(file, 'utf8');
  const cfg = JSON.parse(text);
  if (!Array.isArray(cfg.roots) || !cfg.roots.length) throw new Error(`В ${file} нет списка roots`);
  return cfg;
}

async function applyPending(cfg, pending) {
  for (const item of pending || []) {
    try {
      const changed = scanner.writeModelToFile(item.sourcePath, item.model);
      await client.post(cfg, `ingest/pending/${encodeURIComponent(item.id)}`, { ok: true });
      client.log(cfg, `модель ${item.model} записана в ${item.sourcePath}${changed ? '' : ' (уже была)'}`);
    } catch (err) {
      try { await client.post(cfg, `ingest/pending/${encodeURIComponent(item.id)}`, { ok: false, error: err.message }); } catch { /* сервер пропал — повторим в следующий раз */ }
      client.log(cfg, `модель не записана в ${item.sourcePath}: ${err.message}`);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const configFile = path.resolve(args.config || process.env.OFFICE_SCAN_CONFIG || path.join(__dirname, 'scan.config.json'));
  const scanCfg = loadScanConfig(configFile);
  const cfg = client.settings();
  const machine = scanCfg.machine || cfg.machine;
  const stampFile = path.join(cfg.queueDir, '.last-scan');
  if (args['if-older']) {
    const minutes = Number(args['if-older']) || 10;
    try {
      const last = Number(fs.readFileSync(stampFile, 'utf8'));
      if (Number.isFinite(last) && Date.now() - last < minutes * 60_000) { console.log(`снимок свежий (< ${minutes} мин) — пропуск`); return; }
    } catch { /* ещё не сканировали */ }
  }
  const roots = scanCfg.roots.map(client.expand).filter((r) => fs.existsSync(r));
  if (!roots.length) throw new Error(`Ни один корень из ${configFile} не существует`);
  const snapshot = scanner.scan({ roots, machine, excludeDirs: scanCfg.excludeDirs || [], maxDepth: scanCfg.maxDepth || 8, includeSessions: scanCfg.includeSessions !== false });
  console.log(`машина ${machine}: репозиториев ${snapshot.repos.length}, агентов ${snapshot.agents.length}`);
  for (const repo of snapshot.repos) console.log(`  ${repo.root}: агентов ${repo.agents}, навыков ${repo.skills}, MCP ${repo.mcp.length}`);
  if (args['dry-run']) {
    for (const a of snapshot.agents) console.log(`    ${a.source === 'claude-code' ? 'агент' : 'место'} ${a.name} · ${a.purpose || '—'} · модель ${a.model || 'по умолчанию'} · этаж ${a.floorHint ?? '—'}`);
    return;
  }
  const sent = await client.flush(cfg);
  if (sent) console.log(`дослано из очереди: ${sent}`);
  const out = await client.post(cfg, 'ingest/agents', snapshot);
  console.log(`сервер принял: ${JSON.stringify(out.counts)}`);
  client.log(cfg, `снимок отправлен: ${snapshot.agents.length} агентов, ${JSON.stringify(out.counts)}`);
  fs.mkdirSync(cfg.queueDir, { recursive: true });
  fs.writeFileSync(stampFile, String(Date.now()));
  if (Array.isArray(out.pending) && out.pending.length) {
    console.log(`отложенных записей модели: ${out.pending.length}`);
    await applyPending(cfg, out.pending);
  }
}

if (require.main === module) {
  main().catch((err) => { console.error(`Ошибка сканера: ${err.message}`); process.exit(1); });
}

module.exports = { main, loadScanConfig };
