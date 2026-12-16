#!/usr/bin/env node
'use strict';
/* global PerformanceObserver -- код внутри page.evaluate исполняется в браузере */
/**
 * Снимки экрана и проверки доступности ревизора (ТЗ, раздел 3; CH-01…CH-05,
 * CH-11, CH-12). Поднимает платформу на свободном порту с временной базой,
 * входит тестовым человеком, снимает каждую страницу на 320, 768 и 1440 px в
 * светлой и тёмной теме, гоняет axe-core, меряет цели нажатия, горизонтальную
 * прокрутку, фокус и reduced-motion.
 *
 *   node scripts/revizor/screens.js --pages ntd.html,index.html --out .revizor/screens/<дерево>
 *        [--scenario scripts/revizor/scenarios/<slug>.js] [--project] [--base http://127.0.0.1:3000]
 *
 * --scenario: модуль, экспортирующий { states: { empty: async (page, ctx) => {}, loading: …, error: …, success: … } }
 *   — состояния экрана UI-12; без сценария снимается только состояние после загрузки.
 * --base: не поднимать сервер, снимать с готового стенда (вход всё равно делается по API).
 * Результат: png-снимки и summary.json с замечаниями в формате черновика отчёта.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const WIDTHS = [320, 768, 1440];
const THEMES = ['light', 'dark'];

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else out._.push(a);
  }
  return out;
}
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Хранилище входа клиента — как в public/auth.js: ключ enso-pilot1-auth, значение {token, user}. */
function authKey() {
  const s = fs.readFileSync(path.join(ROOT, 'public', 'auth.js'), 'utf8');
  const m = /const AUTH_KEY = ['"]([^'"]+)['"]/.exec(s);
  return m ? m[1] : 'enso-pilot1-auth';
}

async function startServer() {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-screens-'));
  const env = {
    ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1', DATA_DIR: dataDir,
    USERS_FILE: path.join(dataDir, 'users.json'), ANTHROPIC_API_KEY: '', LOCAL_AI_BASE_URL: 'http://127.0.0.1:1/v1',
    RATE_LIMIT_GENERAL: '10000', RATE_LIMIT_EXPENSIVE: '10000', RATE_LIMIT_AUTH: '10000', NORMO_DATABASE_URL: 'postgresql://127.0.0.1:1/none',
  };
  const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) return { child, base, dataDir, log: () => log }; } catch { /* ещё поднимается */ }
    await sleep(200);
  }
  child.kill();
  throw new Error(`сервер не поднялся за 20 с:\n${log.slice(-800)}`);
}

/**
 * Останавливает сервер и убирает его папку. На Windows файлы базы заняты, пока процесс
 * не вышел, поэтому сначала ждём выхода; неудалённая папка — не повод терять итог снимков.
 */
async function stopServer({ child, dataDir }) {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((r) => child.once('exit', r));
    child.kill();
    await Promise.race([exited, sleep(5000)]);
  }
  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
  catch (err) { console.error(`временная папка оставлена (${err.code}): ${dataDir}`); }
}

async function login(base) {
  const r = await fetch(`${base}/api/auth/enter`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lastName: 'Ревизор', firstName: 'Снимки', pin: '2468' }) });
  const b = await r.json();
  if (!b.token) throw new Error(`вход не удался: ${JSON.stringify(b).slice(0, 200)}`);
  return { token: b.token, user: b.user || null };
}

async function makeProject(base, token) {
  const r = await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-User-Token': token }, body: JSON.stringify({ name: 'Проект для снимков' }) });
  const b = await r.json();
  return b.project ? b.project.id : '';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pages = String(args.pages || 'index.html').split(',').map((s) => s.trim()).filter(Boolean);
  const out = path.resolve(ROOT, args.out || `.revizor/screens/${Date.now()}`);
  fs.mkdirSync(out, { recursive: true });
  const { chromium } = require('playwright');
  const { AxeBuilder } = require('@axe-core/playwright');
  const scenario = args.scenario ? require(path.resolve(ROOT, args.scenario)) : null;

  let server = null; let base = args.base;
  if (!base) { server = await startServer(); base = server.base; }
  const auth = await login(base);
  const token = auth.token;
  const projectId = args.project === false ? '' : await makeProject(base, token);
  const key = authKey();
  const findings = []; const shots = []; const vitals = []; let seq = 0;
  const finding = (rule, level, title, file, evidence) => findings.push({ id: `F-${String(++seq).padStart(3, '0')}`, rule, level, owner: 'agent', status: 'open', title, file, evidence: String(evidence).slice(0, 400), source: 'tool' });

  const browser = await chromium.launch();
  try {
    for (const pageName of pages) {
      const url = `${base}/${pageName}${projectId && pageName !== 'index.html' && pageName !== 'office.html' && pageName !== 'print.html' ? `?project=${projectId}` : pageName === 'index.html' && projectId ? `?project=${projectId}` : ''}`;
      for (const theme of THEMES) {
        for (const width of WIDTHS) {
          const context = await browser.newContext({ viewport: { width, height: width < 768 ? 740 : 900 }, deviceScaleFactor: 1, colorScheme: theme, hasTouch: width <= 800, isMobile: width <= 800 });
          await context.addInitScript(([k, a, th]) => {
            localStorage.setItem(k, JSON.stringify(a)); localStorage.setItem('enso-pilot1-theme', th);
            // CH-06 без Lighthouse: LCP, CLS и долгие задачи через PerformanceObserver (web.dev, Web Vitals)
            window.__vitals = { lcp: 0, cls: 0, tbt: 0 };
            try {
              new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__vitals.lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
              new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__vitals.cls += e.value; }).observe({ type: 'layout-shift', buffered: true });
              new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__vitals.tbt += Math.max(0, e.duration - 50); }).observe({ type: 'longtask', buffered: true });
            } catch (e) { window.__vitals.error = String(e); }
          }, [key, auth, theme]);
          const page = await context.newPage();
          const errors = [];
          page.on('pageerror', (e) => errors.push(e.message));
          page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
          await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 }).catch((e) => errors.push(`goto: ${e.message}`));
          await sleep(400);
          const tag = `${pageName.replace('.html', '')}-${theme}-${width}`;
          if (width === 1440 && theme === 'light') {
            await sleep(1500);
            const v = await page.evaluate(() => window.__vitals || null).catch(() => null);
            if (v) {
              vitals.push({ page: pageName, lcp: v.lcp / 1000, cls: v.cls, tbt: v.tbt });
              if (v.lcp / 1000 > 2.5) finding('AX-6', 'major', `LCP ${(v.lcp / 1000).toFixed(2)} с больше 2,5 с`, `public/${pageName}`, `PerformanceObserver на стенде, 1440/light`);
              if (v.cls > 0.1) finding('AX-6', 'major', `CLS ${v.cls.toFixed(3)} больше 0,1`, `public/${pageName}`, `PerformanceObserver на стенде, 1440/light`);
              if (v.tbt > 200) finding('AX-6', 'nit', `Долгие задачи ${Math.round(v.tbt)} мс (ориентир INP 200 мс)`, `public/${pageName}`, 'longtask на стенде; INP меряется на реальных людях');
            }
          }
          const states = scenario && scenario.states ? scenario.states : { loaded: async () => {} };
          for (const [stateName, run] of Object.entries(states)) {
            try { await run(page, { base, token, projectId, width, theme }); } catch (e) { errors.push(`сценарий ${stateName}: ${e.message}`); }
            await sleep(250);
            const file = path.join(out, `${tag}-${stateName}.png`);
            await page.screenshot({ path: file, fullPage: true });
            shots.push(path.relative(ROOT, file));
            // CH-04: горизонтальная прокрутка на 320
            if (width === 320) {
              const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
              if (over > 2) finding('AX-4', 'blocking', `Горизонтальная прокрутка на 320 px (${stateName})`, `public/${pageName}`, `scrollWidth больше clientWidth на ${over}px; снимок ${path.relative(ROOT, file)}`);
            }
            // CH-02: размеры целей
            const min = width <= 800 ? 44 : 24;
            const small = await page.evaluate((m) => {
              const sel = 'button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=tab], summary';
              const bad = [];
              for (const el of document.querySelectorAll(sel)) {
                const r = el.getBoundingClientRect();
                const cs = getComputedStyle(el);
                if (r.width === 0 || r.height === 0 || cs.visibility === 'hidden' || el.closest('[hidden]')) continue;
                if (el.tagName === 'A' && el.closest('p, li, td')) continue; // строчная ссылка — исключение WCAG
                if (Math.min(r.width, r.height) < m) bad.push(`${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : ''} ${Math.round(r.width)}×${Math.round(r.height)}`);
              }
              return bad.slice(0, 12);
            }, min);
            if (small.length) finding('AX-2', 'blocking', `Цели меньше ${min}×${min} px на ${width} (${stateName})`, `public/${pageName}`, small.join('; '));
            // CH-01, CH-05, CH-03: axe-core
            try {
              const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
              for (const v of axe.violations) {
                const rule = v.id === 'color-contrast' ? 'AX-1' : /label|name|button-name|link-name|aria/.test(v.id) ? 'AX-7' : v.id === 'link-in-text-block' ? 'AX-5' : 'AX-3';
                const level = v.impact === 'critical' || v.impact === 'serious' ? 'blocking' : 'major';
                finding(rule, level, `axe: ${v.id} (${v.impact}) на ${width}/${theme}/${stateName}`, `public/${pageName}`, `${v.help}; ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
              }
            } catch (e) { errors.push(`axe: ${e.message}`); }
          }
          // CH-03: фокус виден на первых элементах
          const focusBad = await page.evaluate(() => {
            const out = [];
            const els = [...document.querySelectorAll('button, a[href], input, select, textarea')].filter((e) => e.offsetParent && !e.closest('[hidden]')).slice(0, 12);
            for (const el of els) {
              el.focus();
              const cs = getComputedStyle(el);
              const ring = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0;
              const shadow = cs.boxShadow && cs.boxShadow !== 'none';
              if (!ring && !shadow) out.push(`${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}`);
            }
            return out;
          });
          if (focusBad.length) finding('AX-3', 'major', `Фокус не виден (${width}/${theme})`, `public/${pageName}`, focusBad.join(', '));
          // CH-12: reduced-motion
          await page.emulateMedia({ reducedMotion: 'reduce' });
          await sleep(300);
          const anim = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length);
          if (anim > 0) finding('UI-15', 'major', `При prefers-reduced-motion идут анимации (${width}/${theme})`, `public/${pageName}`, `document.getAnimations(): ${anim}`);
          if (errors.length) finding('CD-13', 'major', `Ошибки в консоли страницы (${width}/${theme})`, `public/${pageName}`, errors.slice(0, 5).join(' | '));
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
    if (server) await stopServer(server);
  }
  const summary = { pages, out: path.relative(ROOT, out), shots: shots.length, vitals, findings, checks: [
    { check: 'CH-06', status: vitals.length ? (findings.some((f) => f.rule === 'AX-6' && f.level !== 'nit') ? 'fail' : 'pass') : 'skip', detail: vitals.map((v) => `${v.page}: LCP ${v.lcp.toFixed(2)} с, CLS ${v.cls.toFixed(3)}, долгие задачи ${Math.round(v.tbt)} мс (лаборатория, 1440/light)`).join('; ') },
    { check: 'screens', status: shots.length ? 'pass' : 'fail', detail: `${shots.length} снимков: ${pages.join(', ')} × ${WIDTHS.join('/')} × ${THEMES.join('/')}`, artifacts: [path.relative(ROOT, out)] },
    { check: 'axe', status: findings.some((f) => /^AX-(1|5|7|3)$/.test(f.rule) && f.title.startsWith('axe')) ? 'fail' : 'pass', detail: `нарушений axe: ${findings.filter((f) => f.title.startsWith('axe')).length}` },
    { check: 'CH-02', status: findings.some((f) => f.rule === 'AX-2') ? 'fail' : 'pass', detail: `страниц с малыми целями: ${new Set(findings.filter((f) => f.rule === 'AX-2').map((f) => f.file)).size}` },
    { check: 'CH-04', status: findings.some((f) => f.rule === 'AX-4') ? 'fail' : 'pass' },
    { check: 'CH-12', status: findings.some((f) => f.rule === 'UI-15') ? 'fail' : 'pass' },
  ] };
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(`снимков ${shots.length}, замечаний ${findings.length} → ${path.relative(ROOT, out)}/summary.json`);
}

main().catch((err) => { console.error(`Ошибка снимков: ${err.message}`); process.exit(1); });
