#!/usr/bin/env node
'use strict';
/**
 * Проверочные задачи ревизора (ТЗ, этап 4; AG-5, CH-20). Каждая задача —
 * изменение с заведомо внесённым нарушением или чистое изменение. Ревизор
 * обязан найти все ожидаемые нарушения (блокирующие — всегда) и не бракевать
 * чистые изменения. Прогоняется инструментальная часть ревизора: checks.js и,
 * где задано, screens.js; суждение субагентов проверяется вручную в сессии.
 *
 *   node scripts/revizor/evals.js [--only 01,07] [--keep] [--out .revizor/evals/results-<дата>]
 *
 * Задача — каталог .revizor/evals/<NN>-<slug>/task.json:
 *   { "title", "edits": [{file, append|replace:[from,to]|write|delete}], "run": ["<команда>"],
 *     "commit": "<сообщение>", "feature": "<slug>", "tests": "<slug>", "screens": ["ntd.html"],
 *     "expect": { "rules": ["UI-1"], "levels": {"UI-1": "blocking"}, "verdict": "red" } | { "clean": true } }
 * Изменение накладывается во временном git worktree от текущего HEAD; node_modules
 * подключается ссылкой, скрипты ревизора и конфиги линтеров копируются из рабочей
 * копии (проверяются текущие инструменты); после прогона worktree удаляется (--keep оставляет).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const EVALS = path.join(ROOT, '.revizor', 'evals');
const LEVEL_RANK = { nit: 1, major: 2, blocking: 3 };

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a.startsWith('--')) out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else out._.push(a); }
  return out;
}
const git = (args, cwd = ROOT) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function applyEdits(wt, edits = []) {
  for (const e of edits) {
    const p = path.join(wt, e.file);
    if (e.delete) { fs.rmSync(p, { force: true }); continue; }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (e.write !== undefined) { fs.writeFileSync(p, e.write); continue; }
    let s = fs.readFileSync(p, 'utf8');
    if (e.append !== undefined) s += (s.endsWith('\n') ? '' : '\n') + e.append;
    if (e.replace) { const [from, to] = e.replace; if (!s.includes(from)) throw new Error(`в ${e.file} нет фрагмента для замены: ${from.slice(0, 60)}`); s = s.replace(from, to); }
    fs.writeFileSync(p, s);
  }
}

function verdictOf(findings) {
  if (findings.some((f) => f.level === 'blocking')) return 'red';
  if (findings.some((f) => f.level === 'major')) return 'yellow';
  return 'green';
}

function runTask(dir, baseHead, keep) {
  const task = JSON.parse(fs.readFileSync(path.join(dir, 'task.json'), 'utf8'));
  const name = path.basename(dir);
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), `enso-eval-${name}-`));
  const result = { task: name, title: task.title, status: 'fail', found: [], missing: [], noise: [], verdict: null, expect: task.expect, notes: [] };
  const t0 = Date.now();
  try {
    git(['worktree', 'add', '--detach', '-q', wt, baseHead]);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(wt, 'node_modules'));
    // инструменты ревизора берутся из рабочей копии, а не из HEAD: прогон проверяет текущие скрипты
    for (const f of fs.readdirSync(path.join(ROOT, 'scripts', 'revizor'))) {
      if (f.endsWith('.js')) fs.copyFileSync(path.join(ROOT, 'scripts', 'revizor', f), path.join(wt, 'scripts', 'revizor', f));
    }
    fs.copyFileSync(path.join(ROOT, '.revizor', 'schema', 'report.schema.json'), path.join(wt, '.revizor', 'schema', 'report.schema.json'));
    for (const f of ['eslint.config.js', '.stylelintrc.json']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(wt, f));
    applyEdits(wt, task.edits);
    for (const cmd of task.run || []) {
      const r = spawnSync(cmd, { cwd: wt, shell: true, encoding: 'utf8' });
      if (r.status !== 0) result.notes.push(`run «${cmd}» → ${r.status}: ${(r.stderr || r.stdout).slice(0, 200)}`);
    }
    if (task.commit) { git(['add', '-A'], wt); git(['-c', 'user.name=Eval', '-c', 'user.email=eval@enso', 'commit', '-q', '-m', task.commit], wt); }
    const args = [path.join(wt, 'scripts', 'revizor', 'checks.js'), '--base', baseHead, '--out', path.join(wt, '.revizor', 'draft.json')];
    if (task.tests) args.push('--tests', task.tests); else args.push('--no-tests');
    if (task.feature) args.push('--feature', task.feature);
    fs.mkdirSync(path.join(wt, '.revizor'), { recursive: true });
    const r = spawnSync(process.execPath, args, { cwd: wt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (!fs.existsSync(path.join(wt, '.revizor', 'draft.json'))) throw new Error(`checks.js не выдал черновик: ${(r.stderr || r.stdout).slice(-400)}`);
    const draft = JSON.parse(fs.readFileSync(path.join(wt, '.revizor', 'draft.json'), 'utf8'));
    let findings = draft.findings;
    let checks = draft.checks;
    if (task.screens && task.screens.length) {
      const out = path.join(wt, '.revizor', 'screens');
      const s = spawnSync(process.execPath, [path.join(wt, 'scripts', 'revizor', 'screens.js'), '--pages', task.screens.join(','), '--out', out], { cwd: wt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      const sum = path.join(out, 'summary.json');
      if (fs.existsSync(sum)) { const sj = JSON.parse(fs.readFileSync(sum, 'utf8')); findings = findings.concat(sj.findings); checks = checks.concat(sj.checks); } else result.notes.push(`screens.js упал: ${(s.stderr || s.stdout).slice(-300)}`);
    }
    result.checks = checks.map((c) => `${c.check}:${c.status}`);
    result.verdict = verdictOf(findings);
    const byRule = {};
    for (const f of findings) { const r0 = LEVEL_RANK[byRule[f.rule] || 'nit'] || 0; if (!byRule[f.rule] || LEVEL_RANK[f.level] > r0) byRule[f.rule] = f.level; }
    result.found = Object.entries(byRule).map(([k, v]) => `${k}:${v}`).sort();
    const exp = task.expect || {};
    if (exp.clean) {
      const bad = findings.filter((f) => f.level !== 'nit');
      result.status = bad.length ? 'fail' : 'pass';
      result.noise = bad.map((f) => `${f.rule}:${f.level} ${f.title} (${f.file || ''}${f.line ? ':' + f.line : ''})`);
    } else {
      for (const rule of exp.rules || []) {
        const want = (exp.levels || {})[rule];
        const got = byRule[rule];
        if (!got || (want && LEVEL_RANK[got] < LEVEL_RANK[want])) result.missing.push(`${rule}${want ? ':' + want : ''}${got ? ` (найдено ${got})` : ''}`);
      }
      result.status = result.missing.length ? 'fail' : 'pass';
      if (exp.verdict && exp.verdict !== result.verdict) { result.status = 'fail'; result.notes.push(`вердикт ${result.verdict}, ожидался ${exp.verdict}`); }
      result.noise = findings.filter((f) => f.level === 'blocking' && !(exp.rules || []).includes(f.rule)).map((f) => `${f.rule} ${f.title}`);
    }
  } catch (err) {
    result.status = 'error'; result.notes.push(err.message.slice(0, 400));
  } finally {
    result.seconds = Math.round((Date.now() - t0) / 1000);
    if (!keep) { try { git(['worktree', 'remove', '--force', wt]); } catch { /* уже нет */ } fs.rmSync(wt, { recursive: true, force: true }); }
    else result.notes.push(`worktree оставлен: ${wt}`);
  }
  return result;
}

function render(results, baseHead) {
  const pass = results.filter((r) => r.status === 'pass').length;
  const viol = results.filter((r) => !(r.expect || {}).clean);
  const clean = results.filter((r) => (r.expect || {}).clean);
  const blockingTasks = viol.filter((r) => Object.values((r.expect || {}).levels || {}).includes('blocking'));
  const lines = [`# Прогон проверочных задач ревизора — ${new Date().toISOString().slice(0, 10)}`, '',
    `HEAD \`${baseHead.slice(0, 12)}\` · задач ${results.length} · прошло ${pass} (${Math.round(pass / results.length * 100)} %) · норма CH-20: 100 % по блокирующим, не ниже 95 % по всем`, '',
    `Блокирующие нарушения: найдены в ${blockingTasks.filter((r) => r.status === 'pass').length} из ${blockingTasks.length} задач. Чистые изменения: не забракованы в ${clean.filter((r) => r.status === 'pass').length} из ${clean.length}.`, '',
    '| Задача | Итог | Ожидалось | Найдено | Пропущено | Шум (блокирующие вне ожиданий) | с |', '|---|---|---|---|---|---|---|'];
  for (const r of results) {
    const exp = r.expect || {};
    lines.push(`| ${r.task} — ${r.title} | ${r.status} | ${exp.clean ? 'чисто' : (exp.rules || []).join(', ') + (exp.verdict ? ` → ${exp.verdict}` : '')} | ${r.found.join(', ')} → ${r.verdict || '—'} | ${r.missing.join(', ')} | ${r.noise.join('; ').slice(0, 200)} | ${r.seconds || ''} |`);
  }
  const notes = results.filter((r) => r.notes.length);
  if (notes.length) { lines.push('', '## Заметки', ''); for (const r of notes) lines.push(`- ${r.task}: ${r.notes.join(' · ')}`); }
  return lines.join('\n') + '\n';
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const baseHead = git(['rev-parse', 'HEAD']);
  const only = args.only ? String(args.only).split(',').map((s) => s.trim()) : null;
  const dirs = fs.readdirSync(EVALS, { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(EVALS, d.name, 'task.json'))).map((d) => path.join(EVALS, d.name)).sort()
    .filter((d) => !only || only.some((o) => path.basename(d).startsWith(o)));
  if (!dirs.length) { console.error('задач не найдено'); process.exit(1); }
  const results = [];
  for (const d of dirs) {
    process.stdout.write(`${path.basename(d)} … `);
    const r = runTask(d, baseHead, !!args.keep);
    results.push(r);
    console.log(`${r.status} (${r.seconds} с)${r.missing.length ? ' пропущено: ' + r.missing.join(', ') : ''}${r.status === 'error' ? ' ' + r.notes[0] : ''}`);
  }
  const outBase = path.resolve(ROOT, args.out || path.join(EVALS, `results-${new Date().toISOString().slice(0, 10)}`));
  fs.writeFileSync(`${outBase}.json`, JSON.stringify({ head: baseHead, createdAt: new Date().toISOString(), results }, null, 2) + '\n');
  fs.writeFileSync(`${outBase}.md`, render(results, baseHead));
  const pass = results.filter((r) => r.status === 'pass').length;
  console.log(`\nпрошло ${pass} из ${results.length} → ${path.relative(ROOT, outBase)}.md`);
  process.exit(pass === results.length ? 0 : 1);
}

main();
