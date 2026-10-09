#!/usr/bin/env node
'use strict';
/**
 * Хук Claude Code для журнала пиксельного офиса (ТЗ, раздел 9). Читает JSON
 * события из stdin и шлёт запись о запуске на сервер; при недоступности
 * сервера копит очередь на диске и досылает позже.
 *
 * События:
 *   SubagentStop — завершился субагент (.claude/agents/<имя>.md): запрос и итог
 *                  из его транскрипта, модель и токены — из сообщений.
 *   SessionEnd   — закончилась сессия Claude Code в репозитории: запись за
 *                  «рабочее место Claude Code» этого репозитория.
 *   SessionStart — повод обновить снимок агентов (не чаще чем раз в 10 минут).
 *
 * Хук молчит в stdout (ничего не блокирует), пишет только в журнал файла.
 * Запуски раннера офиса на сервере хук не дублирует: у них в окружении есть
 * ENSO_OFFICE_RUN_ID.
 *
 * Регистрация — в ~/.claude/settings.json (scripts/office/install-mac.js).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const client = require('./office-client');
const scanner = require('../../server/services/pixel-office/scanner');

const MAX_TEXT = 60_000;
const { BUILTIN_AGENTS, builtinId } = require('../../server/services/pixel-office/builtin-agents');
const BUILTIN_NAMES = new Set(BUILTIN_AGENTS.map((b) => b.name));

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
    setTimeout(() => resolve(data), 3000).unref();
  });
}

/** Транскрипт JSONL → { request, result, model, usage, startedAt, finishedAt, files }. */
function readTranscript(file) {
  const out = { request: '', result: '', model: '', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, startedAt: '', finishedAt: '', files: [], turns: 0 };
  let text = '';
  try { text = fs.readFileSync(client.expand(file), 'utf8'); } catch { return out; }
  const files = new Set();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || !o.message) continue;
    const stamp = o.timestamp || '';
    if (stamp && (!out.startedAt || stamp < out.startedAt)) out.startedAt = stamp;
    if (stamp && stamp > out.finishedAt) out.finishedAt = stamp;
    const content = o.message.content;
    if (o.type === 'user' && !o.isMeta) {
      const textParts = typeof content === 'string' ? [content] : (Array.isArray(content) ? content.filter((b) => b && b.type === 'text').map((b) => b.text) : []);
      const human = textParts.join('\n').trim();
      // первое человеческое сообщение — поручение; результаты инструментов не считаются
      if (human && !out.request && !/^<(command-name|local-command|system-reminder)/.test(human)) out.request = human.slice(0, MAX_TEXT);
    }
    if (o.type === 'assistant') {
      out.turns++;
      if (o.message.model && !/synthetic/.test(o.message.model)) out.model = o.message.model;
      const u = o.message.usage || {};
      out.usage.input += Number(u.input_tokens) || 0;
      out.usage.output += Number(u.output_tokens) || 0;
      out.usage.cacheRead += Number(u.cache_read_input_tokens) || 0;
      out.usage.cacheWrite += Number(u.cache_creation_input_tokens) || 0;
      if (Array.isArray(content)) {
        const textBlocks = content.filter((b) => b && b.type === 'text' && b.text && b.text.trim());
        if (textBlocks.length) out.result = textBlocks.map((b) => b.text).join('\n').slice(0, MAX_TEXT);
        for (const b of content) {
          if (b && b.type === 'tool_use' && b.input && typeof b.input.file_path === 'string' && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name)) files.add(b.input.file_path);
        }
      }
    }
  }
  out.files = [...files];
  return out;
}

/** Репозиторий события: ближайший каталог с .claude вверх от cwd. */
function repoRootOf(cwd) {
  let dir = path.resolve(cwd || process.cwd());
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(dir, '.claude'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(cwd || process.cwd());
}

/** Файл агента по имени типа субагента в репозитории (или в ~/.claude/agents). */
function agentFileFor(repoRoot, agentType) {
  const name = String(agentType || '').trim();
  if (!name) return '';
  const candidates = [path.join(repoRoot, '.claude', 'agents'), client.expand('~/.claude/agents')];
  for (const dir of candidates) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { continue; }
    for (const f of files) {
      const full = path.join(dir, f);
      if (f === `${name}.md`) return full;
      const { data } = scanner.parseFrontmatter(fs.readFileSync(full, 'utf8'));
      if (data && data.name === name) return full;
    }
  }
  return '';
}

function buildRecord(event, cfg) {
  const hook = event.hook_event_name;
  const cwd = event.cwd || process.cwd();
  const repoRoot = repoRootOf(cwd);
  if (hook === 'SubagentStop') {
    const file = agentFileFor(repoRoot, event.agent_type);
    // встроенный субагент Claude Code (Explore, Plan…) — сидит в холле под стабильным id
    const builtin = !file && BUILTIN_NAMES.has(String(event.agent_type || ''));
    if (!file && !builtin) return null; // агент плагина или неизвестный — не в здании
    const t = readTranscript(event.agent_transcript_path || '');
    return {
      agentId: builtin ? builtinId(event.agent_type) : scanner.stableId('a', cfg.machine, file),
      origin: 'claude-code',
      machine: cfg.machine,
      externalId: `${cfg.machine}:${event.session_id || ''}:${event.agent_id || crypto.randomUUID()}`,
      request: t.request,
      result: String(event.last_assistant_message || t.result || '').slice(0, MAX_TEXT),
      filesChanged: t.files,
      status: 'done',
      model: t.model,
      inputTokens: t.usage.input, outputTokens: t.usage.output, cacheReadTokens: t.usage.cacheRead, cacheWriteTokens: t.usage.cacheWrite,
      turns: t.turns,
      startedAt: t.startedAt || new Date().toISOString(),
      finishedAt: t.finishedAt || new Date().toISOString(),
    };
  }
  if (hook === 'SessionEnd') {
    const t = readTranscript(event.transcript_path || '');
    if (!t.request && !t.result) return null; // пустая сессия — нечего записывать
    return {
      agentId: scanner.stableId('r', cfg.machine, repoRoot),
      origin: 'claude-code',
      machine: cfg.machine,
      externalId: `${cfg.machine}:session:${event.session_id || crypto.randomUUID()}`,
      request: t.request,
      result: t.result,
      filesChanged: t.files,
      status: 'done',
      model: t.model,
      inputTokens: t.usage.input, outputTokens: t.usage.output, cacheReadTokens: t.usage.cacheRead, cacheWriteTokens: t.usage.cacheWrite,
      turns: t.turns,
      startedAt: t.startedAt || new Date().toISOString(),
      finishedAt: t.finishedAt || new Date().toISOString(),
    };
  }
  return null;
}

/** Снимок агентов — отдельным процессом, чтобы не задерживать хук. */
function scheduleScan(cfg) {
  const script = path.join(__dirname, 'scan.js');
  const child = execFile(process.execPath, [script, '--if-older', '10'], { detached: true, stdio: 'ignore', env: process.env, cwd: path.join(__dirname, '..', '..') }, () => {});
  child.unref();
}

async function main() {
  const raw = await readStdin();
  if (process.env.ENSO_OFFICE_RUN_ID) return; // внутри запуска раннера — журнал ведёт сам раннер
  let event = null;
  try { event = JSON.parse(raw); } catch { event = null; }
  if (!event || typeof event !== 'object') return;
  const cfg = client.settings();
  if (event.hook_event_name === 'SessionStart') { scheduleScan(cfg); await client.flush(cfg, { max: 50 }).catch(() => 0); return; }
  const record = buildRecord(event, cfg);
  if (!record) return;
  const out = await client.send(cfg, 'ingest/runs', record);
  client.log(cfg, `${event.hook_event_name}: ${out.sent ? 'отправлено' : 'в очереди'} ${record.externalId}`);
  if (out.sent) await client.flush(cfg, { max: 50 }).catch(() => 0);
}

if (require.main === module) {
  main().catch((err) => { try { client.log(client.settings(), `хук: ${err.message}`); } catch { /* совсем без журнала */ } });
}

module.exports = { readTranscript, buildRecord, agentFileFor, repoRootOf };
