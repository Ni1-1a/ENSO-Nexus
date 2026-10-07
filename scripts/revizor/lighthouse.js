#!/usr/bin/env node
'use strict';
/**
 * Lighthouse для норм скорости CH-06 (LCP ≤ 2,5 с, CLS ≤ 0,1; INP в лаборатории
 * не меряется — вместо него TBT как ориентир, а INP берётся с реальных людей).
 *
 *   node scripts/revizor/lighthouse.js --pages ntd.html,index.html [--base http://127.0.0.1:3000] [--out .revizor/lighthouse/<дерево>]
 *
 * Без --base поднимает платформу сам (как screens.js). Chromium берётся у Playwright.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a.startsWith('--')) out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else out._.push(a); }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pages = String(args.pages || 'index.html').split(',').map((s) => s.trim()).filter(Boolean);
  const out = path.resolve(ROOT, args.out || `.revizor/lighthouse/${Date.now()}`);
  fs.mkdirSync(out, { recursive: true });
  const { chromium } = require('playwright');
  const chromePath = chromium.executablePath();
  let server = null; let base = args.base;
  if (!base) {
    // тот же запуск, что у screens.js: временная база, мёртвая нейросеть
    const screens = path.join(__dirname, 'screens.js');
    const mod = fs.readFileSync(screens, 'utf8');
    if (!mod.includes('startServer')) throw new Error('screens.js без startServer');
    // поднимаем через дочерний процесс screens.js нельзя — повторяем минимально
    const os = require('os'); const net = require('net'); const { spawn } = require('node:child_process');
    const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-lh-'));
    const env = { ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1', DATA_DIR: dataDir, USERS_FILE: path.join(dataDir, 'users.json'), ANTHROPIC_API_KEY: '', LOCAL_AI_BASE_URL: 'http://127.0.0.1:1/v1', NORMO_DATABASE_URL: 'postgresql://127.0.0.1:1/none' };
    const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: 'ignore' });
    base = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 100 && !up; i++) { try { up = (await fetch(`${base}/api/health`)).ok; } catch { await new Promise((r) => setTimeout(r, 200)); } }
    if (!up) { child.kill(); throw new Error('сервер не поднялся'); }
    server = { child, dataDir };
  }
  const findings = []; const rows = []; let seq = 0;
  try {
    for (const pageName of pages) {
      const url = `${base}/${pageName}`;
      const jsonPath = path.join(out, `${pageName.replace('.html', '')}.json`);
      const r = spawnSync('npx', ['lighthouse', url, '--output=json', `--output-path=${jsonPath}`, '--only-categories=performance,accessibility', '--chrome-flags=--headless=new --no-sandbox', '--quiet', '--form-factor=desktop', '--screenEmulation.disabled'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, CHROME_PATH: chromePath }, maxBuffer: 64 * 1024 * 1024 });
      if (!fs.existsSync(jsonPath)) { rows.push({ page: pageName, error: (r.stderr || r.stdout || '').slice(-300) }); continue; }
      const lh = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      const a = lh.audits;
      const num = (id) => (a[id] && typeof a[id].numericValue === 'number' ? a[id].numericValue : null);
      if (lh.runtimeError && lh.runtimeError.code && lh.runtimeError.code !== 'NO_ERROR') { rows.push({ page: pageName, error: `${lh.runtimeError.code}: ${lh.runtimeError.message}` }); continue; }
      const row = { page: pageName, lcp: num('largest-contentful-paint') === null ? null : num('largest-contentful-paint') / 1000, cls: num('cumulative-layout-shift'), tbt: num('total-blocking-time'), perf: Math.round(((lh.categories.performance || {}).score || 0) * 100), a11y: Math.round(((lh.categories.accessibility || {}).score || 0) * 100) };
      rows.push(row);
      if (row.lcp === null || row.cls === null) { rows[rows.length - 1].error = 'Lighthouse не измерил LCP или CLS (страница не отрисовалась или ушла на вход)'; continue; }
      const f = (rule, level, title, ev) => findings.push({ id: `F-${String(++seq).padStart(3, '0')}`, rule, level, owner: 'agent', status: 'open', title, file: `public/${pageName}`, evidence: ev, source: 'tool' });
      if (row.lcp > 2.5) f('AX-6', 'major', `LCP ${row.lcp.toFixed(2)} с больше 2,5 с`, `Lighthouse, ${pageName}`);
      if (row.cls > 0.1) f('AX-6', 'major', `CLS ${row.cls.toFixed(3)} больше 0,1`, `Lighthouse, ${pageName}`);
      if (row.tbt !== null && row.tbt > 200) f('AX-6', 'nit', `TBT ${Math.round(row.tbt)} мс (ориентир INP 200 мс)`, `Lighthouse, ${pageName}; INP меряется на реальных людях`);
    }
  } finally {
    if (server) { server.child.kill(); fs.rmSync(server.dataDir, { recursive: true, force: true }); }
  }
  const summary = { pages, out: path.relative(ROOT, out), rows, findings, checks: [{ check: 'lighthouse', status: rows.some((r) => r.error) ? 'fail' : findings.some((x) => x.level !== 'nit') ? 'fail' : 'pass', detail: rows.map((r) => r.error ? `${r.page}: ${r.error.slice(0, 120)}` : `${r.page}: LCP ${r.lcp.toFixed(2)} с, CLS ${r.cls.toFixed(3)}, TBT ${Math.round(r.tbt)} мс, perf ${r.perf}, a11y ${r.a11y}`).join('; '), artifacts: [path.relative(ROOT, out)] }] };
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(summary.checks[0].detail);
}

main().catch((err) => { console.error(`Ошибка Lighthouse: ${err.message}`); process.exit(1); });
