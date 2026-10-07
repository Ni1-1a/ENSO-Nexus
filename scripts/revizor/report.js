#!/usr/bin/env node
'use strict';
/**
 * Отчёт ревизора: запись, проверка по схеме, обновление замечаний, Markdown
 * для людей (ТЗ, раздел 3; RL-1, RL-2, CH-21). Без зависимостей.
 *
 *   node scripts/revizor/report.js write  --mode release-gate --feature ntd --round 1 --in draft.json [--tree <hex>] [--out .revizor/reports]
 *   node scripts/revizor/report.js update --in .revizor/reports/<tree>.json --finding F-003 --status fixed --fix "<коммит>"
 *   node scripts/revizor/report.js validate --in report.json
 *   node scripts/revizor/report.js verdict --tree <hex>            # печатает вердикт, выход 0 только при green
 *   node scripts/revizor/report.js render --in report.json          # Markdown в stdout
 *
 * write: берёт черновик (findings, checks, summary, questions), дописывает
 * schema, tree, commit, branch, policyVersion, createdAt, round, counts и
 * вердикт по RL-2, проверяет по .revizor/schema/report.schema.json и кладёт
 * <tree>.json и <tree>.md. Любое изменение кода даёт другой хеш — старый
 * отчёт остаётся историей, но публикацию не разрешает.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('node:child_process');
const { treeHash } = require('./tree-hash');

const ROOT = path.join(__dirname, '..', '..');
const SCHEMA_PATH = path.join(ROOT, '.revizor', 'schema', 'report.schema.json');
const REPORTS_DIR = path.join(ROOT, '.revizor', 'reports');
const LEVEL_RU = { blocking: 'Б', major: 'С', nit: 'Р' };
const VERDICT_RU = { green: 'зелёный', yellow: 'жёлтый', red: 'красный', none: 'без вердикта' };

function fail(msg) { console.error(`Ошибка: ${msg}`); process.exit(1); }

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; } else out._.push(a);
  }
  return out;
}

function git(args) {
  try { return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

function policyVersion() {
  const m = /^Версия (\d+\.\d+\.\d+)/m.exec(fs.readFileSync(path.join(ROOT, 'docs', 'policy', 'POLICY.md'), 'utf8'));
  return m ? m[1] : '0.0.0';
}

/* ---------------- проверка по схеме (подмножество JSON Schema, которого хватает нашей схеме) ---------------- */

function validate(doc, schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8')), at = '$') {
  const errors = [];
  const check = (value, sch, where) => {
    if (sch.const !== undefined && value !== sch.const) { errors.push(`${where}: ожидается ${JSON.stringify(sch.const)}`); return; }
    if (sch.enum && !sch.enum.includes(value)) { errors.push(`${where}: значение ${JSON.stringify(value)} не из ${sch.enum.join('|')}`); return; }
    if (sch.type === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) { errors.push(`${where}: ожидается объект`); return; }
      for (const req of sch.required || []) if (!(req in value)) errors.push(`${where}: нет обязательного поля ${req}`);
      for (const [k, v] of Object.entries(value)) {
        if (sch.properties && sch.properties[k]) check(v, sch.properties[k], `${where}.${k}`);
        else if (sch.additionalProperties === false) errors.push(`${where}: лишнее поле ${k}`);
      }
      return;
    }
    if (sch.type === 'array') {
      if (!Array.isArray(value)) { errors.push(`${where}: ожидается массив`); return; }
      value.forEach((item, i) => check(item, sch.items, `${where}[${i}]`));
      return;
    }
    if (sch.type === 'string') {
      if (typeof value !== 'string') { errors.push(`${where}: ожидается строка`); return; }
      if (sch.minLength && value.length < sch.minLength) errors.push(`${where}: короче ${sch.minLength} знаков`);
      if (sch.pattern && !new RegExp(sch.pattern).test(value)) errors.push(`${where}: не подходит под ${sch.pattern}`);
      if (sch.format === 'date-time' && Number.isNaN(Date.parse(value))) errors.push(`${where}: не дата-время`);
      return;
    }
    if (sch.type === 'integer') {
      if (!Number.isInteger(value)) { errors.push(`${where}: ожидается целое`); return; }
      if (sch.minimum !== undefined && value < sch.minimum) errors.push(`${where}: меньше ${sch.minimum}`);
      if (sch.maximum !== undefined && value > sch.maximum) errors.push(`${where}: больше ${sch.maximum}`);
    }
  };
  check(doc, schema, at);
  return errors;
}

/* ---------------- вердикт и счётчики (RL-2) ---------------- */

function counts(findings) {
  const c = { blocking: 0, major: 0, nit: 0, human: 0, fixed: 0 };
  for (const f of findings) {
    if (f.status === 'fixed') { c.fixed++; continue; }
    if (f.status === 'wontfix') continue;
    c[f.level]++;
    if (f.owner === 'human') c.human++;
  }
  return c;
}

function verdictFor(mode, findings, passportOk) {
  if (mode === 'feature-brief' || mode === 'signature-ideas') return 'none';
  const c = counts(findings);
  if (c.blocking > 0) return 'red';
  if (c.major > 0 || !passportOk) return 'yellow';
  return 'green';
}

/* ---------------- Markdown ---------------- */

function render(r) {
  const c = r.counts || counts(r.findings);
  const lines = [];
  lines.push(`# Отчёт ревизора — ${r.feature} · ${r.mode}`);
  lines.push('');
  lines.push(`**Вердикт: ${VERDICT_RU[r.verdict]}** · круг ${r.round} · дерево \`${r.tree.slice(0, 12)}\` · коммит \`${(r.commit || '').slice(0, 12) || '—'}\` · ветка ${r.branch || '—'} · политика ${r.policyVersion} · ${r.createdAt}${r.author ? ` · ${r.author}` : ''}`);
  lines.push('');
  lines.push(r.summary);
  lines.push('');
  lines.push(`Замечаний открыто: блокирующих ${c.blocking}, существенных ${c.major}, рекомендаций ${c.nit}; человеку ${c.human}; исправлено ${c.fixed}.`);
  lines.push('');
  if (r.findings.length) {
    lines.push('## Замечания');
    lines.push('');
    lines.push('| № | Правило | Ур. | Кому | Статус | Что | Где | Доказательство | Исправление |');
    lines.push('|---|---|---|---|---|---|---|---|---|');
    for (const f of r.findings) {
      const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '';
      lines.push(`| ${f.id} | ${f.rule} | ${LEVEL_RU[f.level]} | ${f.owner === 'human' ? 'владелец' : 'ревизор'} | ${f.status} | ${f.title} | ${where} | ${String(f.evidence).replace(/\|/g, '\\|').replace(/\n/g, ' ')} | ${f.fix || ''} |`);
    }
    lines.push('');
  }
  if (r.checks && r.checks.length) {
    lines.push('## Программные проверки');
    lines.push('');
    lines.push('| Проверка | Итог | Подробности |');
    lines.push('|---|---|---|');
    for (const ch of r.checks) lines.push(`| ${ch.check} | ${ch.status} | ${(ch.detail || '').replace(/\|/g, '\\|').replace(/\n/g, ' ')}${ch.artifacts && ch.artifacts.length ? ` · ${ch.artifacts.join(', ')}` : ''} |`);
    lines.push('');
  }
  if (r.questions && r.questions.length) {
    lines.push('## Вопросы владельцу');
    lines.push('');
    r.questions.forEach((q, i) => lines.push(`${i + 1}. ${q}`));
    lines.push('');
  }
  if (r.passport) lines.push(`Паспорт: \`${r.passport}\``);
  return lines.join('\n');
}

/* ---------------- команды ---------------- */

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (err) { fail(`не прочитать ${p}: ${err.message}`); return null; }
}

function writeReport(args) {
  const draft = readJson(args.in);
  const mode = args.mode || draft.mode;
  if (!mode) fail('нужен --mode');
  const feature = args.feature || draft.feature;
  if (!feature) fail('нужен --feature (slug или platform)');
  const findings = (draft.findings || []).map((f, i) => ({ id: f.id || `F-${String(i + 1).padStart(3, '0')}`, status: f.status || 'open', source: f.source || 'judgment', ...f }));
  const passportPath = draft.passport !== undefined ? draft.passport : (feature === 'platform' ? '' : `docs/features/${feature}/FEATURE.md`);
  const passportOk = !passportPath || fs.existsSync(path.join(ROOT, passportPath));
  const tree = args.tree || treeHash(args.index ? 'INDEX' : 'HEAD', ROOT);
  const report = {
    schema: 'enso-nexus/revizor/report/1.0.0',
    mode,
    verdict: draft.verdict && mode !== 'feature-brief' && mode !== 'signature-ideas' ? draft.verdict : verdictFor(mode, findings, passportOk),
    tree,
    commit: git(['rev-parse', 'HEAD']),
    branch: git(['branch', '--show-current']),
    feature,
    passport: passportPath,
    policyVersion: policyVersion(),
    createdAt: new Date().toISOString(),
    author: args.author || draft.author || 'revizor-review',
    round: Number(args.round || draft.round || 1),
    findings,
    checks: draft.checks || [],
    questions: draft.questions || [],
    summary: draft.summary || '',
  };
  report.counts = counts(findings);
  // вердикт, объявленный черновиком, не может быть мягче посчитанного (RL-2)
  const computed = verdictFor(mode, findings, passportOk);
  const order = { none: 0, green: 1, yellow: 2, red: 3 };
  if (order[report.verdict] < order[computed]) report.verdict = computed;
  const errors = validate(report);
  if (errors.length) fail(`отчёт не по схеме:\n  ${errors.join('\n  ')}`);
  const outDir = args.out ? path.resolve(ROOT, args.out) : REPORTS_DIR;
  fs.mkdirSync(outDir, { recursive: true });
  const base = path.join(outDir, tree);
  fs.writeFileSync(`${base}.json`, JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(`${base}.md`, render(report) + '\n');
  console.log(`${path.relative(ROOT, base)}.json — вердикт ${VERDICT_RU[report.verdict]}, замечаний ${findings.length}`);
  return report;
}

function updateReport(args) {
  const p = path.resolve(ROOT, args.in);
  const report = readJson(p);
  const f = report.findings.find((x) => x.id === args.finding);
  if (!f) fail(`в отчёте нет замечания ${args.finding}`);
  if (args.status) f.status = args.status;
  if (args.fix) f.fix = args.fix;
  report.counts = counts(report.findings);
  const errors = validate(report);
  if (errors.length) fail(`отчёт не по схеме:\n  ${errors.join('\n  ')}`);
  fs.writeFileSync(p, JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(p.replace(/\.json$/, '.md'), render(report) + '\n');
  console.log(`${args.finding} → ${f.status}${f.fix ? ` (${f.fix})` : ''}; вердикт отчёта не пересчитан — его выносит новый круг проверки`);
}

function verdictCmd(args) {
  const tree = args.tree || treeHash('HEAD', ROOT);
  const p = path.join(REPORTS_DIR, `${tree}.json`);
  if (!fs.existsSync(p)) { console.log(`none — отчёта для дерева ${tree.slice(0, 12)} нет`); process.exit(3); }
  const r = readJson(p);
  const errors = validate(r);
  if (errors.length) { console.log(`invalid — ${errors[0]}`); process.exit(4); }
  console.log(`${r.verdict} — ${r.mode}, круг ${r.round}, ${r.createdAt}`);
  process.exit(r.verdict === 'green' && r.mode === 'release-gate' ? 0 : 5);
}

module.exports = { validate, render, counts, verdictFor, writeReport, REPORTS_DIR };

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (cmd === 'write') writeReport(args);
  else if (cmd === 'update') updateReport(args);
  else if (cmd === 'validate') { const e = validate(readJson(args.in)); if (e.length) fail(e.join('\n  ')); console.log('отчёт по схеме'); }
  else if (cmd === 'verdict') verdictCmd(args);
  else if (cmd === 'render') process.stdout.write(render(readJson(args.in)) + '\n');
  else fail('команда: write | update | validate | verdict | render');
}
