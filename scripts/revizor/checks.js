#!/usr/bin/env node
'use strict';
/**
 * Программные проверки ревизора по CHECKS.md (CD-16: всё, что можно проверить
 * инструментом, проверяет инструмент). Выдаёт черновик отчёта для
 * scripts/revizor/report.js: {checks: [...], findings: [...]}.
 *
 *   node scripts/revizor/checks.js --json [--base main] [--files a.js,b.css] [--all]
 *        [--feature <slug>] [--no-tests] [--tests <slug>] [--out draft.json]
 *
 * По умолчанию объём — файлы, изменённые относительно --base (или индекса и
 * рабочего дерева, если базы нет); --all — вся платформа (аудит).
 * Что проверяется: tests (CD-8), eslint/stylelint (CH-16, CH-08, CH-12),
 * html (UI-5, UI-9, UI-11, UI-18), tokens (CH-10), glossary (CH-14),
 * placeholders (CH-22), commits (CH-17), skills (CH-19), passport (PD-1),
 * media (CH-09), claude-md (CD-15). Без зависимостей.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const PX_SCALE = new Set([2, 4, 6, 8, 10, 12, 16, 24, 32, 48, 64]);
const BREAKPOINTS = new Set([640, 800, 1100, 1440]);
const COMMIT_RE = /^(feat|fix|docs|style|refactor|perf|test|build|chore|ci|revert)(\([\wЀ-ӿ.-]+\))?!?: .+/;
const COMMITS_SINCE = '2026-10-07 16:45'; // решение владельца 07.10.2026: формат с момента установки хуков
// слова, которых в интерфейсе нет (GLOSSARY, столбец «Не говорим»); регистр не важен
const GLOSSARY_DENY = [
  // \b в JS не знает кириллицы — границы слова через просмотр назад/вперёд
  [/(?<![а-яёa-z0-9])пользовател/i, 'пользователь', 'человек'], [/(?<![а-яёa-z0-9])юзер/i, 'юзер', 'человек'], [/(?<![а-яёa-z0-9])аккаунт/i, 'аккаунт', 'человек'],
  [/(?<![а-яёa-z0-9])админ(?!истр)/i, 'админ', 'владелец'], [/(?<![а-яёa-z0-9])дашборд/i, 'дашборд', 'стол проекта'], [/(?<![а-яё])упс(?![а-яё])/i, 'упс', 'без междометий'],
  [/(?<![а-яёa-z0-9])кейс/i, 'кейс', 'проект'], [/(?<![а-яёa-z0-9])фич[аиуе](?![а-яё])/i, 'фича', 'функция'], [/(?<![а-яёa-z0-9])чанк/i, 'чанк', 'выдержка'], [/(?<![а-яёa-z0-9])сниппет/i, 'сниппет', 'выдержка'],
  [/(?<![а-яёa-z0-9])ассистент/i, 'ассистент', 'помощник'], [/чат-бот/i, 'чат-бот', 'помощник'], [/(?<![а-яёa-z0-9])стейджинг/i, 'стейджинг', 'стенд'],
  [/(?<![а-яёa-z0-9])продакшен/i, 'продакшен', 'боевая среда'], [/искусственн[а-яё]+ интеллект/i, 'искусственный интеллект', 'нейросеть'],
  [/(?<![а-яёa-z0-9])мои проекты/i, 'мои проекты', 'проекты'], [/(?<![а-яёa-z0-9])ваши проекты/i, 'ваши проекты', 'проекты'],
];
const PLACEHOLDER_RE = /\b(TODO|FIXME|lorem ipsum)\b|заглушк|href="#"(?![^>]*data-)|\bвременно\b|\bпотом доделать\b/i;

function git(args) {
  try { return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    else out._.push(a);
  }
  return out;
}
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const exists = (p) => fs.existsSync(path.join(ROOT, p));
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/* ---------------- объём ---------------- */

function changedFiles(args) {
  if (args.files) return String(args.files).split(',').map((s) => s.trim()).filter(Boolean);
  if (args.all) {
    const walk = (dir, acc) => {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const p = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) { if (!/^(node_modules|data|logs|backups|\.git|\.revizor|vendor|models)$/.test(e.name)) walk(p, acc); } else acc.push(p);
      }
      return acc;
    };
    return walk('public', []).concat(walk('server', []), walk('scripts', []), walk('tests', []), walk('prompts', []));
  }
  const base = args.base || '';
  const set = new Set();
  if (base) git(['diff', '--name-only', `${base}...HEAD`]).split('\n').forEach((f) => f && set.add(f));
  git(['diff', '--name-only', 'HEAD']).split('\n').forEach((f) => f && set.add(f));
  git(['ls-files', '--others', '--exclude-standard']).split('\n').forEach((f) => f && set.add(f));
  return [...set].filter((f) => exists(f));
}


/* ---------------- изменённые строки: ошибки считаются только в них ---------------- */

const lineCache = new Map();
/** Set номеров изменённых строк файла относительно базы; null — файл новый или базы нет (весь файл). */
function changedLines(file, base) {
  if (!base) return null;
  if (lineCache.has(file)) return lineCache.get(file);
  let set = null;
  const tracked = git(['ls-files', '--error-unmatch', file]);
  if (tracked) {
    const inBase = git(['cat-file', '-e', `${base}:${file}`]) === '' && git(['ls-tree', base, '--', file]);
    if (inBase) {
      const diff = git(['diff', '-U0', base, '--', file]);
      set = new Set();
      for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
        const start = Number(m[1]); const len = m[2] === undefined ? 1 : Number(m[2]);
        for (let i = 0; i < len; i++) set.add(start + i);
      }
    }
  }
  lineCache.set(file, set);
  return set;
}
const inScope = (file, line, base) => { const s = changedLines(file, base); return !s || s.has(line); };

/* ---------------- проверки ---------------- */

const findings = [];
const checks = [];
let seq = 0;
function finding(rule, level, title, file, line, evidence, owner = 'agent') {
  findings.push({ id: `F-${String(++seq).padStart(3, '0')}`, rule, level, owner, status: 'open', title, file, line: line || undefined, evidence: String(evidence).slice(0, 400), source: 'tool' });
}
function check(name, status, detail, artifacts) {
  checks.push({ check: name, status, detail: detail ? String(detail).slice(0, 600) : undefined, artifacts });
}

function runTests(args) {
  if (args['no-tests']) { check('tests', 'skip', 'пропущено по --no-tests'); return; }
  const pattern = args.tests ? `tests/${args.tests}.test.js` : null;
  const cmd = pattern ? ['--test', pattern] : ['--test', ...fs.readdirSync(path.join(ROOT, 'tests')).filter((f) => f.endsWith('.test.js')).map((f) => `tests/${f}`)];
  const r = spawnSync(process.execPath, cmd, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const out = (r.stdout || '') + (r.stderr || '');
  const num = (k) => { const m = new RegExp(`^ℹ ${k} (\\d+)`, 'm').exec(out); return m ? Number(m[1]) : null; };
  const pass = num('pass'); const failN = num('fail');
  const failed = out.split('\n').filter((l) => /^✖ /.test(l)).slice(0, 10).join('; ');
  if (r.status === 0 && failN === 0) check('tests', 'pass', `${pass}/${pass + failN}${pattern ? ` (${pattern})` : ''}`);
  else {
    check('tests', 'fail', `упало ${failN}: ${failed || out.slice(-400)}`);
    finding('CD-8', 'blocking', 'Тесты не проходят', pattern || 'tests/', null, failed || out.slice(-300));
  }
}

function runEslint(files, base) {
  const js = files.filter((f) => /\.(js|mjs)$/.test(f) && !/^(public\/vendor|node_modules)/.test(f));
  if (!js.length) { check('eslint', 'skip', 'js-файлов в объёме нет'); return; }
  const r = spawnSync('npx', ['eslint', '-f', 'json', ...js], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  let res; try { res = JSON.parse(r.stdout); } catch { check('eslint', 'fail', `eslint не запустился: ${(r.stderr || '').slice(0, 300)}`); return; }
  let errors = 0; let warnings = 0; let legacy = 0;
  for (const f of res) {
    const file = rel(f.filePath);
    for (const m of f.messages) {
      if (m.severity !== 2) { warnings++; continue; }
      if (!inScope(file, m.line, base)) { legacy++; continue; }
      errors++;
      finding('CD-7', 'major', `ESLint: ${m.ruleId || 'синтаксис'}`, file, m.line, m.message);
    }
  }
  check('eslint', errors ? 'fail' : 'pass', `${js.length} файлов: ошибок в изменённых строках ${errors}, предупреждений ${warnings}, старых ошибок вне изменений ${legacy} (долг аудита)`);
}

function runStylelint(files, base) {
  const css = files.filter((f) => f.endsWith('.css'));
  if (!css.length) { check('stylelint', 'skip', 'css-файлов в объёме нет'); return; }
  const r = spawnSync('npx', ['stylelint', '-f', 'json', ...css], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  let res; try { res = JSON.parse(r.stdout || r.stderr); } catch { check('stylelint', 'fail', `stylelint не запустился: ${(r.stderr || '').slice(0, 300)}`); return; }
  let errors = 0; let warnings = 0; let legacy = 0;
  const RULE_MAP = { 'color-no-hex': 'UI-1', 'function-disallowed-list': 'UI-1', 'declaration-property-value-disallowed-list': 'UI-15', 'declaration-property-value-allowed-list': 'UI-16', 'unit-allowed-list': 'UI-3' };
  for (const f of res) {
    for (const w of f.warnings) {
      if (w.severity !== 'error') { warnings++; continue; }
      if (!inScope(rel(f.source), w.line, base)) { legacy++; continue; }
      errors++;
      let rule = RULE_MAP[w.rule] || 'CD-7';
      if (w.rule === 'declaration-property-value-disallowed-list' && /property "background-attachment"/.test(w.text)) rule = 'UI-7';
      finding(rule, rule === 'UI-1' ? 'blocking' : 'major', `Stylelint: ${w.rule}`, rel(f.source), w.line, w.text);
    }
  }
  check('stylelint', errors ? 'fail' : 'pass', `${css.length} файлов: ошибок политики в изменённых строках ${errors}, стилистических предупреждений ${warnings}, старых ошибок вне изменений ${legacy} (долг аудита)`);
}

function checkHtml(files, all, baseArg) {
  const allHtml = fs.readdirSync(path.join(ROOT, 'public')).filter((f) => f.endsWith('.html')).map((f) => `public/${f}`);
  const html = all ? allHtml : files.filter((f) => /^public\/[^/]+\.html$/.test(f));
  const assets = files.filter((x) => /^public\/[^/]+\.(css|js)$/.test(x));
  if (!html.length && !assets.length) { check('html', 'skip', 'html, css и js в объёме нет'); return; }
  let bad = 0;
  const versions = {};
  for (const f of html) {
    const s = read(f);
    const isModule = /data-page="module"/.test(s);
    if (!/<script[^>]+src="boot\.js/.test(s)) { bad++; finding('UI-9', 'blocking', 'Страница без boot.js — тема и вид не применятся', f, 1, 'в <head> нет <script src="boot.js…">'); }
    if (!/<link[^>]+href="tokens\.css/.test(s)) { bad++; finding('UI-1', 'major', 'Страница без tokens.css', f, 1, 'нет <link rel="stylesheet" href="tokens.css…">'); }
    if (isModule && !/<script[^>]+src="shell\.js/.test(s)) { bad++; finding('UI-18', 'major', 'Страница-модуль без общего каркаса shell.js', f, 1, 'data-page="module", но shell.js не подключён'); }
    if (isModule && !/<header[^>]*class="[^"]*(glass-bar|toolbar)[^"]*"/.test(s)) { bad++; finding('UI-5', 'major', 'Шапка модуля не общая (.glass-bar/.toolbar)', f, 1, 'нет <header class="… glass-bar"> или .toolbar'); }
    for (const m of s.matchAll(/(?:href|src)="([a-z0-9_.-]+\.(?:css|js))\?v=(\d+)"/gi)) {
      (versions[m[1]] = versions[m[1]] || {})[m[2]] = (versions[m[1]][m[2]] || []).concat(f);
    }
    if (!/<title>[^<]+<\/title>/.test(s)) { bad++; finding('TX-3', 'major', 'Нет <title>', f, 1, '<title> отсутствует'); }
  }
  for (const [asset, vs] of Object.entries(versions)) {
    const keys = Object.keys(vs);
    if (keys.length > 1) { bad++; finding('UI-11', 'major', `Разные ?v= у ${asset}`, 'public/', null, keys.map((k) => `v=${k}: ${vs[k].join(', ')}`).join('; ')); }
  }
  // UI-11: css/js изменён, а версия в html — нет
  const base = baseArg || git(['merge-base', 'HEAD', 'origin/main']) || '';
  for (const f of assets) {
    const asset = path.basename(f);
    const refs = allHtml.filter((h) => read(h).includes(`${asset}?v=`));
    if (!refs.length || !base) continue;
    const was = git(['show', `${base}:${refs[0]}`]);
    const now = read(refs[0]);
    const vWas = (new RegExp(`${asset.replace('.', '\\.')}\\?v=(\\d+)`).exec(was) || [])[1];
    const vNow = (new RegExp(`${asset.replace('.', '\\.')}\\?v=(\\d+)`).exec(now) || [])[1];
    const assetWas = git(['show', `${base}:${f}`]);
    if (assetWas && assetWas !== read(f) && vWas === vNow) { bad++; finding('UI-11', 'major', `${asset} изменён, а ?v= в html не поднят`, refs[0], null, `v=${vNow} и в базе, и сейчас`); }
  }
  check('html', bad ? 'fail' : 'pass', `${html.length} страниц, ${assets.length} css/js, замечаний ${bad}`);
}

function checkTokens() {
  if (!exists('public/tokens.css')) { check('tokens', 'fail', 'нет public/tokens.css'); return; }
  const s = read('public/tokens.css');
  const block = (re) => { const m = re.exec(s); return m ? m[0] : ''; };
  const light = block(/:root \{[\s\S]*?\n\}/);
  const dark = block(/:root\[data-theme="dark"\] \{[\s\S]*?\n\}/);
  const names = (b) => new Set([...b.matchAll(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/gm)].map((m) => m[1]));
  const colorish = (b) => new Set([...b.matchAll(/^\s*(--[a-z0-9-]+)\s*:\s*((?:#|rgba?\(|radial-gradient|inset)[^;]+);/gm)].map((m) => m[1]));
  const lightColors = colorish(light); const darkNames = names(dark);
  const missing = [...lightColors].filter((n) => !darkNames.has(n) && !/^--(progress-title|font-)/.test(n));
  let bad = 0;
  if (missing.length) { bad++; finding('UI-2', 'major', 'У цветовых токенов нет тёмного варианта', 'public/tokens.css', null, missing.join(', ')); }
  const sat = /--glass-sat:\s*([\d.]+)/.exec(s);
  if (sat && Number(sat[1]) > 1.45) { bad++; finding('UI-8', 'major', '--glass-sat выше 1.45', 'public/tokens.css', null, sat[0]); }
  // одно значение — одно назначение: дубликаты значений среди цветовых токенов светлой темы
  const vals = {};
  for (const m of light.matchAll(/^\s*(--[a-z0-9-]+)\s*:\s*(#[0-9a-f]{3,8})\s*;/gim)) (vals[m[2].toLowerCase()] = vals[m[2].toLowerCase()] || []).push(m[1]);
  const dups = Object.entries(vals).filter(([, v]) => v.length > 1).map(([k, v]) => `${k}: ${v.join(', ')}`);
  if (dups.length) finding('UI-2', 'nit', 'Одно значение у нескольких токенов', 'public/tokens.css', null, dups.join('; '));
  check('tokens', bad ? 'fail' : 'pass', `токенов ${names(light).size}, без тёмного варианта ${missing.length}, дублей значений ${dups.length}`);
}

function textsOf(file, s) {
  // тексты интерфейса: текстовые узлы html, атрибуты placeholder/title/aria-label, строковые литералы js (без комментариев)
  const out = [];
  if (file.endsWith('.html')) {
    // вырезаемые блоки заменяются тем же числом переводов строки — номера строк не сдвигаются
    const blank = (m) => m.replace(/[^\n]/g, '');
    const body = s.replace(/<script[\s\S]*?<\/script>/g, blank).replace(/<style[\s\S]*?<\/style>/g, blank).replace(/<!--[\s\S]*?-->/g, blank);
    body.split('\n').forEach((line, i) => {
      const text = line.replace(/<[^>]+>/g, ' ');
      for (const m of line.matchAll(/(?:placeholder|title|aria-label|alt)="([^"]*)"/g)) out.push([i + 1, m[1]]);
      if (text.trim()) out.push([i + 1, text]);
    });
  } else if (file.endsWith('.js')) {
    const noComments = s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    noComments.split('\n').forEach((line, i) => { for (const m of line.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) if (/[а-яё]/i.test(m[2])) out.push([i + 1, m[2]]); });
  } else if (file.endsWith('.md')) {
    s.split('\n').forEach((line, i) => out.push([i + 1, line]));
  }
  return out;
}

function checkGlossary(files, base) {
  const targets = files.filter((f) => /^public\/[^/]+\.(html|js)$/.test(f) || /^prompts\/.*\.md$/.test(f));
  if (!targets.length) { check('glossary', 'skip', 'текстов интерфейса в объёме нет'); return; }
  let hits = 0;
  for (const f of targets) {
    for (const [line, text] of textsOf(f, read(f))) {
      if (!inScope(f, line, base)) continue;
      const low = text.toLowerCase();
      for (const [re, bad, good] of GLOSSARY_DENY) {
        if (re.test(low)) { hits++; if (hits <= 60) finding('TX-3', f.startsWith('prompts/') ? 'nit' : 'major', `Слово не из словаря: «${bad}» → «${good}»`, f, line, text.trim().slice(0, 160)); }
      }
      if (/(^|[\s>«(])мы[\s,.!?»]/.test(low) && !f.startsWith('prompts/')) { hits++; if (hits <= 60) finding('TX-4', 'nit', 'Обращение «мы» в тексте интерфейса', f, line, text.trim().slice(0, 160)); }
    }
  }
  check('glossary', hits ? 'fail' : 'pass', `${targets.length} файлов, попаданий ${hits}`);
}

function checkPlaceholders(files, base) {
  const targets = files.filter((f) => /^public\/[^/]+\.(html|js)$/.test(f) || /^prompts\/.*\.md$/.test(f));
  if (!targets.length) { check('placeholders', 'skip', 'нечего проверять'); return; }
  let hits = 0;
  for (const f of targets) {
    for (const [line, text] of textsOf(f, read(f))) {
      if (!inScope(f, line, base)) continue;
      if (PLACEHOLDER_RE.test(text) && !/демо|mock-banner/i.test(text)) { hits++; if (hits <= 40) finding('RL-3', 'blocking', 'Заглушка или временное содержимое', f, line, text.trim().slice(0, 160)); }
    }
  }
  check('placeholders', hits ? 'fail' : 'pass', `${targets.length} файлов, попаданий ${hits}`);
}

function checkCommits(base) {
  // с --base проверяются коммиты base..HEAD; без неё — всё с даты ввода правила.
  // Голая дата в --since git читает как «сегодня» и ничего не отдаёт; нужна полночь явно
  const log = base ? git(['log', `${base}..HEAD`, '--format=%h %s']) : git(['log', `--since=${COMMITS_SINCE}`, '--format=%h %s']);
  if (!log) { check('commits', 'pass', base ? `коммитов после ${base} нет` : `коммитов с ${COMMITS_SINCE} нет`); return; }
  const bad = log.split('\n').filter((l) => !COMMIT_RE.test(l.slice(8)));
  for (const l of bad.slice(0, 20)) finding('CD-9', 'major', 'Сообщение коммита не по формату тип(область): описание', '', null, l);
  check('commits', bad.length ? 'fail' : 'pass', `с ${COMMITS_SINCE}: ${log.split('\n').length} коммитов, не по формату ${bad.length}`);
}

function checkSkills() {
  const items = [];
  if (exists('.claude/skills')) for (const d of fs.readdirSync(path.join(ROOT, '.claude/skills'))) if (exists(`.claude/skills/${d}/SKILL.md`)) items.push(`.claude/skills/${d}/SKILL.md`);
  if (exists('.claude/agents')) for (const f of fs.readdirSync(path.join(ROOT, '.claude/agents'))) if (f.endsWith('.md')) items.push(`.claude/agents/${f}`);
  if (!items.length) { check('skills', 'skip', 'скилов и субагентов нет'); return; }
  let bad = 0;
  for (const f of items) {
    const s = read(f);
    const fm = /^---\n([\s\S]*?)\n---/.exec(s);
    if (!fm) { bad++; finding('AG-6', 'major', 'Нет фронтматтера', f, 1, 'файл не начинается с ---'); continue; }
    const name = (/^name:\s*(.+)$/m.exec(fm[1]) || [])[1] || '';
    const desc = (/^description:\s*(.+)$/m.exec(fm[1]) || [])[1] || '';
    const lines = s.split('\n').length;
    if (!/^[a-z0-9-]{1,64}$/.test(name)) { bad++; finding('AG-6', 'major', 'Имя не по норме CH-19', f, 2, `name: ${name}`); }
    if (!desc || desc.length > 1024) { bad++; finding('AG-6', 'major', 'Описание пустое или длиннее 1024 знаков', f, 3, `${desc.length} знаков`); }
    if (/^(я|мы|you can)/i.test(desc.trim())) { bad++; finding('AG-6', 'nit', 'Описание не в третьем лице', f, 3, desc.slice(0, 80)); }
    if (f.includes('/skills/') && lines >= 500) { bad++; finding('AG-6', 'major', 'SKILL.md длиннее 500 строк', f, null, `${lines} строк`); }
    if (f.includes('revizor-review') && /^tools:.*\b(Edit|Write)\b/m.test(fm[1])) { bad++; finding('AG-10', 'blocking', 'Проверяющий субагент с правом записи', f, null, 'tools содержит Edit или Write'); }
  }
  check('skills', bad ? 'fail' : 'pass', `${items.length} файлов, замечаний ${bad}`);
}

function checkPassport(slug) {
  if (!slug) { check('passport', 'skip', 'slug не задан'); return; }
  const p = `docs/features/${slug}/FEATURE.md`;
  if (!exists(p)) { finding('PD-1', 'blocking', 'Нет паспорта функции', p, null, 'файл отсутствует', 'human'); check('passport', 'fail', `${p} отсутствует`); return; }
  const s = read(p);
  const heads = [...s.matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => Number(m[1]));
  const expect = Array.from({ length: 13 }, (_, i) => i + 1);
  let bad = 0;
  if (heads.join(',') !== expect.join(',')) { bad++; finding('PD-1', 'blocking', 'Разделы паспорта не в порядке шаблона', p, null, `найдено: ${heads.join(', ')}`); }
  if (/\{\{[А-ЯA-Z]+\}\}/.test(s)) { bad++; finding('PD-1', 'major', 'В паспорте остались поля шаблона {{…}}', p, null, (s.match(/\{\{[^}]+\}\}/g) || []).join(', ')); }
  const section = (n) => { const m = new RegExp(`^## ${n}\\. [^\\n]+\\n([\\s\\S]*?)(?=^## \\d+\\. |\\Z)`, 'm').exec(s); return m ? m[1] : ''; };
  const empty = (n) => section(n).replace(/<!--[\s\S]*?-->/g, '').split('\n').filter((l) => /^[-*|]?\s*\*\*[^*]+\*\*:?\s*$|^\s*$|^[-|\s]+$|^\d+\.\s*$/.test(l) === false).join('').trim().length < 20;
  const must = { 2: 'PD-2', 3: 'PD-3', 11: 'PD-5', 12: 'RL-5' };
  for (const [n, rule] of Object.entries(must)) if (empty(Number(n))) { bad++; finding(rule, 'blocking', `Раздел ${n} паспорта не заполнен`, p, null, 'в разделе нет текста, кроме подсказок', 'human'); }
  const status = (/\| Статус \| ([^|<]+)/.exec(s) || [])[1];
  if (status && !/^(Замысел|В разработке|Эксперимент|Готово|Выводится)\s*$/.test(status.trim())) { bad++; finding('LC-1', 'major', 'Статус функции не из ряда', p, null, status.trim()); }
  check('passport', bad ? 'fail' : 'pass', `${p}: разделов ${heads.length}, замечаний ${bad}`);
}

function checkMedia(files, all, base) {
  const css = all ? fs.readdirSync(path.join(ROOT, 'public')).filter((f) => f.endsWith('.css')).map((f) => `public/${f}`) : files.filter((f) => f.endsWith('.css'));
  if (!css.length) { check('CH-09', 'skip', 'css в объёме нет'); return; }
  let bad = 0; let newPx = 0;
  for (const f of css) {
    const s = read(f);
    s.split('\n').forEach((line, i) => {
      if (!all && !inScope(f, i + 1, base)) return;
      for (const m of line.matchAll(/@media[^{]*\(\s*(?:max|min)-width:\s*(\d+)px/g)) if (!BREAKPOINTS.has(Number(m[1]))) { bad++; if (bad <= 20) finding('UI-3', all ? 'nit' : 'major', `Точка перелома ${m[1]}px вне списка CH-09`, f, i + 1, line.trim().slice(0, 120)); }
      if (!all && /^\s*(margin|padding|gap)[a-z-]*:/.test(line)) for (const m of line.matchAll(/(\d+)px/g)) if (!PX_SCALE.has(Number(m[1])) && Number(m[1]) !== 0 && Number(m[1]) !== 1) { newPx++; if (newPx <= 20) finding('UI-3', 'nit', `Отступ ${m[1]}px вне шкалы --sp-*`, f, i + 1, line.trim().slice(0, 120)); }
    });
  }
  check('CH-09', bad ? (all ? 'warn' : 'fail') : 'pass', `${css.length} файлов, точек вне списка ${bad}, отступов вне шкалы ${newPx}`);
}

function checkClaudeMd() {
  if (!exists('CLAUDE.md')) { check('CD-15', 'skip', 'нет CLAUDE.md'); return; }
  const n = read('CLAUDE.md').split('\n').filter((l, i, a) => i < a.length - 1 || l !== '').length;
  if (n > 200) finding('CD-15', 'major', 'CLAUDE.md длиннее 200 строк', 'CLAUDE.md', null, `${n} строк`);
  check('CD-15', n > 200 ? 'fail' : 'pass', `CLAUDE.md: ${n} строк`);
}

/* ---------------- запуск ---------------- */

function main() {
  const args = parseArgs(process.argv.slice(2));
  const files = changedFiles(args);
  const all = !!args.all;
  runTests(args);
  const base = args.all ? '' : (args.base || '');
  runEslint(files, base);
  runStylelint(files, base);
  checkHtml(files, all, base);
  checkTokens();
  checkGlossary(files, base);
  checkPlaceholders(files, base);
  checkCommits(base);
  checkSkills();
  checkPassport(args.feature);
  checkMedia(files, all, base);
  checkClaudeMd();
  const draft = { scope: files.length, files: files.slice(0, 200), checks: checks.map((c) => ({ check: c.check, status: c.status, ...(c.detail ? { detail: c.detail } : {}), ...(c.artifacts ? { artifacts: c.artifacts } : {}) })), findings, summary: `Программные проверки: файлов в объёме ${files.length}; замечаний ${findings.length} (блокирующих ${findings.filter((f) => f.level === 'blocking').length}, существенных ${findings.filter((f) => f.level === 'major').length}, рекомендаций ${findings.filter((f) => f.level === 'nit').length}).` };
  const text = JSON.stringify(draft, null, 2);
  if (args.out) { fs.writeFileSync(path.resolve(ROOT, args.out), text + '\n'); console.log(`черновик: ${args.out}`); }
  if (args.json || !args.out) process.stdout.write(text + '\n');
  if (!args.json && !args.out) return;
  if (!args.json) for (const c of checks) console.log(`${c.status.padEnd(5)} ${c.check} — ${c.detail || ''}`);
}

main();
