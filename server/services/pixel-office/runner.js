'use strict';
/**
 * Раннер (ТЗ, разделы 6 и 11): по команде API запускает настоящего агента
 * Claude Code через Claude Agent SDK в его репозитории и транслирует поток
 * событий обратно. Раннер живёт только на машине, где лежит репозиторий
 * агента; решение владельца 08.10.2026 — запуск из офиса только для агентов
 * на сервере. Агенты другой машины видны, но «Запустить» у них неактивна с
 * пояснением.
 *
 * Права: агент работает со своими инструментами и правилами репозитория
 * (.claude/settings.json); вопросы «разрешить?» без человека решаются в
 * пользу агента и записываются в поток событий — тот же круг прав, что задан
 * агенту. Одновременно у агента идёт не больше одного запуска из офиса.
 * Поток: init → text (дельты) → tool / tool_result → done | error.
 */
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const config = require('../../config');
const runs = require('./runs');
const { now } = require('./db');

const active = new Map(); // runId → { emitter, buffer, abort, agentId, finished }
const BUFFER_MAX = 4000;
const KEEP_FINISHED_MS = 10 * 60_000;
const TOOL_INPUT_CHARS = 1200;
const TOOL_RESULT_CHARS = 1500;
const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** Корень репозитория агента — из строки реестра (в карточку наружу не отдаётся). */
function repoRootOf(agent) {
  const row = require('./registry').rowOf(agent.id);
  return row ? row.repo_root : '';
}

let sdkOverride = null;
/** Для тестов: подмена Agent SDK фальшивым query() — проверяется подключение хуков и прав без модели. */
function _setSdk(fake) { sdkOverride = fake; }

function sdk() {
  if (sdkOverride) return sdkOverride;
  try { return require('@anthropic-ai/claude-agent-sdk'); } catch { return null; }
}

/** Можно ли запустить агента здесь и сейчас: {ok, reason}. */
function availability(agent) {
  if (!agent) return { ok: false, reason: 'Агент не найден' };
  if (agent.source === 'director') return { ok: false, reason: 'Директор направляет к агентам, а сам задачи не выполняет.' };
  if (agent.source === 'builtin') return { ok: false, reason: 'Встроенный агент Claude Code вызывается из сессии Claude Code — его запуски оттуда попадают в журнал.' };
  if (agent.source === 'platform') return { ok: false, reason: 'Агент платформы работает в своём модуле: откройте модуль в проекте.' };
  if (agent.source === 'claude-code-session') return { ok: false, reason: 'Это рабочее место сессий Claude Code: его журнал пополняют сами сессии, из офиса оно не запускается.' };
  if (agent.status === 'removed') return { ok: false, reason: 'Агент удалён из источника — запускать нечего.' };
  if (!config.officeRunner) return { ok: false, reason: 'Раннер на этой машине выключен: запуск агентов из офиса включается на сервере (OFFICE_RUNNER=1).' };
  if (agent.machine !== config.officeMachine) {
    return { ok: false, reason: `Файл агента лежит на машине «${agent.machine}», а раннер — на «${config.officeMachine}»: запуск из офиса только для агентов на сервере (решение владельца 08.10.2026).` };
  }
  if (!sdk()) return { ok: false, reason: 'Claude Agent SDK не установлен на сервере: выполните npm install в папке платформы.' };
  if (!repoRootOf(agent) || !fs.existsSync(repoRootOf(agent))) return { ok: false, reason: 'Папка репозитория агента не найдена на этой машине.' };
  const limits = runs.limits();
  if (limits.blocked) return { ok: false, reason: limits.reason, limits };
  if (agent.runningRunId) return { ok: false, reason: 'У этого агента уже идёт запуск из офиса — дождитесь его завершения или прервите.' };
  return { ok: true, reason: '' };
}

/*
 * Окружение процесса агента — по белому списку (CD-3): системные переменные,
 * настройки Claude Code и, в режиме `api`, только ключ и адрес Anthropic.
 * Ключи других провайдеров, ключ канала офиса и прочие секреты .env в процесс
 * агента не попадают. В режиме `cli` ключей Anthropic тоже нет — агент входит
 * своим входом Claude Code.
 */
const ENV_KEEP = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TMP', 'TEMP', 'TERM', 'NODE_ENV', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'CLAUDE_CONFIG_DIR',
  // Windows: системные переменные без секретов (имена путей и оболочки)
  'Path', 'USERPROFILE', 'USERNAME', 'SystemRoot', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA']);
const ENV_ANTHROPIC = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']);
function runnerEnv(runId) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (ENV_KEEP.has(key) || key.startsWith('CLAUDE_CODE_')) env[key] = value;
    else if (config.officeRunnerAuth !== 'cli' && ENV_ANTHROPIC.has(key)) env[key] = value;
  }
  if (!env.HOME && env.USERPROFILE) env.HOME = env.USERPROFILE; // Windows: домашняя папка — USERPROFILE
  if (!env.PATH && env.Path) env.PATH = env.Path;
  env.ENSO_OFFICE_RUN_ID = runId;
  return env;
}

/*
 * Что агенту нельзя при запуске из офиса, даже если его файл это разрешает:
 * секреты и базы платформы, публикация, удаление с корня, передача данных наружу.
 * Проверяется хуком PreToolUse внутри SDK — до исполнения инструмента.
 */
const SECRET_PATH = /(^|\/)([^/]*\.env(\.[\w-]+)?|users\.json(\.[\w-]+)?|\.ssh|id_rsa|id_ed25519|[^/]*\.pem|[^/]*\.key|\.netrc|\.git-credentials|\.npmrc|\.credentials\.json|\.claude\.json|\.aws|\.docker|\.kube|\.config\/gh|backups|uploads|gateway\.json|[^/]*\.db(-wal|-shm|-journal)?)(\/|$)|^\/proc(\/|$)|\/enso\/mac\/|\/\.claude\/\.credentials/i;
const SECRET_COMMAND = /(\.e(nv|n\?|\*|\[)|users\.json|printenv|(^|[\s;|&(])env(\s*$|\s*[|;>)])|export\s+-p|\$\{?[A-Z_]*(KEY|TOKEN|SECRET|PASS)[A-Z_]*|\$\{?(ANTHROPIC|OFFICE|KIMI|GEMINI|GIGACHAT|YANDEX|OPENAI)_|\.ssh\b|\.netrc|\.npmrc|git-credentials|\.credentials|backups\/|\/enso\/mac|\bgit\b[^|;&]*\bpush\b|\brm\s+(-[\w-]+\s+)*(\/|~|\.{0,2}\/?\*|\*)|\bcurl\b[^|;&]*(\$|\s-d\s|--data|\s-T\s|--upload-file|\s-F\s|--form)|\bwget\b|\bscp\b|\bssh\b|\brsync\b|\bnc\b|\bncat\b|\bbase64\b)/i;
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash']);
const NETWORK_TOOLS = new Set(['WebFetch', 'WebSearch']);
const PATH_KEYS = ['file_path', 'path', 'notebook_path', 'directory'];

/** Настоящий путь (символические ссылки раскрыты) или разрешённый, если файла ещё нет. */
function realPathOf(target) {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

/** Путь внутри корня репозитория агента: относительные пути считаются от корня. */
function insideRoot(candidate, repoRoot) {
  if (!repoRoot) return false;
  const root = realPathOf(repoRoot);
  const full = realPathOf(path.resolve(repoRoot, candidate));
  return full === root || full.startsWith(root + path.sep);
}

function denyTool(reason) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

/**
 * Решение по вызову инструмента: '' — можно, иначе причина отказа.
 * repoRoot — корень репозитория агента: в режиме «только чтение» пути
 * разрешены только внутри него (белый список), сеть закрыта; в режиме
 * «edits» (за ключом доступа) действует чёрный список секретов.
 */
function toolVeto(toolName, toolInput, { repoRoot = '' } = {}) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  // Пути приводятся к прямым косым чертам: SECRET_PATH рассчитан на их, а на Windows path.join даёт обратные.
  const paths = [...PATH_KEYS, 'pattern', 'glob', 'url'].map((k) => input[k]).filter((v) => typeof v === 'string').map((p) => p.replace(/\\/g, '/'));
  if (paths.some((p) => SECRET_PATH.test(p))) return 'Секреты и базы платформы закрыты для запуска из офиса.';
  if (toolName === 'Bash' && typeof input.command === 'string' && SECRET_COMMAND.test(input.command)) return 'Команда касается секретов, публикации, удаления или передачи данных наружу — для запуска из офиса запрещена.';
  if (config.officeRunPermissions === 'read') {
    if (WRITE_TOOLS.has(toolName)) return 'Запуск из офиса в режиме «только чтение» (OFFICE_RUN_PERMISSIONS=read): изменение файлов и команды отклонены.';
    if (NETWORK_TOOLS.has(toolName)) return 'Запуск из офиса в режиме «только чтение»: обращения в сеть отклонены.';
    const filePaths = PATH_KEYS.map((k) => input[k]).filter((v) => typeof v === 'string');
    if (filePaths.some((p) => !insideRoot(p, repoRoot))) return 'Запуск из офиса в режиме «только чтение»: читать можно только файлы репозитория агента.';
  }
  return '';
}

function entryOf(runId) {
  return active.get(runId) || null;
}

function emit(entry, event) {
  const stamped = { ...event, at: now() };
  entry.buffer.push(stamped);
  if (entry.buffer.length > BUFFER_MAX) entry.buffer.splice(0, entry.buffer.length - BUFFER_MAX);
  entry.emitter.emit('event', stamped);
}

/** Подписка на события запуска; сначала отдаётся буфер (для переподключения). */
function subscribe(runId, listener) {
  const entry = entryOf(runId);
  if (!entry) return null;
  for (const event of entry.buffer) listener(event);
  if (entry.finished) return () => {};
  entry.emitter.on('event', listener);
  return () => entry.emitter.off('event', listener);
}

function shortInput(input) {
  try {
    const text = JSON.stringify(input);
    return text.length > TOOL_INPUT_CHARS ? `${text.slice(0, TOOL_INPUT_CHARS)}…` : text;
  } catch { return ''; }
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b && b.type === 'text' ? b.text : '')).join('');
}

/** Причина сбоя по-русски: ключ, сеть, бюджет — без английской простыни. */
function humanError(err) {
  const msg = String((err && err.message) || err || '');
  if (/api key|authentication|401|invalid x-api-key|not logged in|OAuth/i.test(msg)) return 'Раннер не прошёл проверку ключа Anthropic на сервере — проверьте ANTHROPIC_API_KEY и ANTHROPIC_BASE_URL в .env.';
  if (/ENOENT|spawn/i.test(msg) && /claude/i.test(msg)) return 'Исполняемый файл Claude Code не найден: переустановите @anthropic-ai/claude-agent-sdk.';
  if (/abort/i.test(msg)) return 'Запуск прерван.';
  return `Не удалось выполнить запуск: ${msg.slice(0, 400)}`;
}

/**
 * Старт: запись в журнале со статусом «идёт», поток событий — через
 * subscribe(run.id). resume — сессия SDK прошлого запуска (диалог в чате).
 */
function start({ agent, prompt, resume = '' }) {
  const check = availability(agent);
  if (!check.ok) { const e = new Error(check.reason); e.status = check.limits ? 429 : 409; throw e; }
  const text = String(prompt || '').trim();
  if (!text) { const e = new Error('Напишите, что поручить агенту'); e.status = 422; throw e; }
  if (text.length > 20_000) { const e = new Error('Поручение длиннее 20 000 знаков — сократите его'); e.status = 422; throw e; }
  const run = runs.create({ agentId: agent.id, origin: 'office', machine: config.officeMachine, request: text, model: agent.model, sessionId: resume, status: 'running' });
  const entry = { emitter: new EventEmitter(), buffer: [], abort: new AbortController(), agentId: agent.id, finished: false };
  entry.emitter.setMaxListeners(50);
  active.set(run.id, entry);
  drive(run, agent, text, resume, entry).catch((err) => console.error('[pixel-office] раннер:', err));
  return run;
}

async function drive(run, agent, prompt, resume, entry) {
  const { query } = sdk();
  const repoRoot = repoRootOf(agent);
  let sessionId = resume || '';
  let modelUsed = agent.model || '';
  let streamedChars = 0;
  const files = new Set();
  let finalStatus = 'failed';
  let finalText = '';
  let error = '';
  let usage = {};
  let cost = 0;
  let turns = 0;
  emit(entry, { type: 'start', runId: run.id, agentId: agent.id, model: modelUsed });
  try {
    const q = query({
      prompt,
      options: {
        cwd: repoRoot,
        agent: agent.name,
        model: agent.model || undefined,
        resume: resume || undefined,
        abortController: entry.abort,
        includePartialMessages: true,
        // настройки — только репозитория агента: пользовательские правила «allow» машины сюда не попадают
        settingSources: ['project'],
        maxTurns: config.officeRunMaxTurns,
        maxBudgetUsd: config.officeRunMaxUsd > 0 ? config.officeRunMaxUsd : undefined,
        // вопросы «разрешить инструмент?» без человека: секреты и опасное — отказ, остальное — в пользу агента, всё видно в потоке
        canUseTool: async (toolName, input) => {
          const veto = toolVeto(toolName, input, { repoRoot });
          emit(entry, { type: 'permission', tool: toolName, input: shortInput(input), allowed: !veto, reason: veto });
          return veto ? { behavior: 'deny', message: veto } : { behavior: 'allow' };
        },
        hooks: {
          PreToolUse: [{
            hooks: [async (hookInput) => {
              const veto = toolVeto(hookInput.tool_name, hookInput.tool_input, { repoRoot });
              if (veto) emit(entry, { type: 'permission', tool: hookInput.tool_name, input: shortInput(hookInput.tool_input || {}), allowed: false, reason: veto });
              return veto ? denyTool(veto) : {};
            }],
          }],
        },
        env: runnerEnv(run.id),
        stderr: (data) => { const line = String(data || '').trim(); if (line) emit(entry, { type: 'log', text: line.slice(0, 500) }); },
      },
    });
    for await (const msg of q) {
      if (msg.type === 'system' && msg.subtype === 'init') {
        sessionId = msg.session_id || sessionId;
        modelUsed = msg.model || modelUsed;
        emit(entry, { type: 'init', sessionId, model: modelUsed, tools: (msg.tools || []).slice(0, 60), version: msg.claude_code_version || '' });
        continue;
      }
      if (msg.type === 'stream_event') {
        const streamEvent = msg.event || {};
        if (!msg.parent_tool_use_id && streamEvent.type === 'content_block_delta' && streamEvent.delta && streamEvent.delta.type === 'text_delta' && streamEvent.delta.text) {
          streamedChars += streamEvent.delta.text.length;
          emit(entry, { type: 'text', delta: streamEvent.delta.text });
        }
        continue;
      }
      if (msg.type === 'assistant' && msg.message) {
        const content = Array.isArray(msg.message.content) ? msg.message.content : [];
        if (msg.message.model) modelUsed = msg.message.model;
        for (const block of content) {
          if (!block) continue;
          if (block.type === 'text' && !msg.parent_tool_use_id && streamedChars === 0 && block.text) emit(entry, { type: 'text', delta: block.text });
          if (block.type === 'tool_use') {
            if (FILE_TOOLS.has(block.name) && block.input && typeof block.input.file_path === 'string') files.add(block.input.file_path);
            emit(entry, { type: 'tool', id: block.id || '', name: block.name || '', input: shortInput(block.input || {}), nested: !!msg.parent_tool_use_id });
          }
        }
        streamedChars = 0;
        continue;
      }
      if (msg.type === 'user' && msg.message && Array.isArray(msg.message.content)) {
        for (const block of msg.message.content) {
          if (block && block.type === 'tool_result') {
            const text = textOfContent(block.content);
            emit(entry, { type: 'tool_result', id: block.tool_use_id || '', text: text.length > TOOL_RESULT_CHARS ? `${text.slice(0, TOOL_RESULT_CHARS)}…` : text, error: !!block.is_error });
          }
        }
        continue;
      }
      if (msg.type === 'result') {
        usage = msg.usage || {};
        cost = Number(msg.total_cost_usd) || 0;
        turns = Number(msg.num_turns) || 0;
        sessionId = msg.session_id || sessionId;
        if (msg.subtype === 'success' && !msg.is_error) {
          finalStatus = 'done';
          finalText = String(msg.result || '');
        } else {
          finalStatus = 'failed';
          const errs = Array.isArray(msg.errors) ? msg.errors.join('; ') : '';
          error = msg.subtype === 'error_max_turns' ? `Достигнут предел ходов (${config.officeRunMaxTurns}) — задача не завершена.`
            : msg.subtype === 'error_max_budget_usd' ? `Достигнут бюджет одного запуска (${config.officeRunMaxUsd.toLocaleString('ru-RU')}\u00a0USD).`
              : humanError(errs || msg.subtype || 'ошибка выполнения');
          finalText = String(msg.result || '');
        }
      }
    }
  } catch (err) {
    if (entry.abort.signal.aborted) {
      finalStatus = 'stopped';
      error = '';
    } else {
      finalStatus = 'failed';
      error = humanError(err);
    }
  }
  if (entry.abort.signal.aborted && finalStatus !== 'done') { finalStatus = 'stopped'; error = ''; }
  const finished = runs.finish(run.id, {
    status: finalStatus, result: finalText, error, filesChanged: [...files], model: modelUsed, sessionId,
    inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, cacheReadTokens: usage.cache_read_input_tokens, cacheWriteTokens: usage.cache_creation_input_tokens,
    costUsd: cost, turns,
  });
  entry.finished = true;
  emit(entry, { type: 'done', status: finalStatus, error, result: finalText, sessionId, model: modelUsed, run: finished });
  setTimeout(() => active.delete(run.id), KEEP_FINISHED_MS).unref();
}

/** «Прервать» — прерывание; запись получает статус «прерван». */
function stop(runId) {
  const entry = entryOf(runId);
  const run = runs.get(runId);
  if (!run) { const e = new Error('Запуск не найден'); e.status = 404; throw e; }
  if (!entry || entry.finished || run.status !== 'running') { const e = new Error('Этот запуск уже завершён'); e.status = 409; throw e; }
  emit(entry, { type: 'stopping' });
  entry.abort.abort();
  return runs.get(runId);
}

function isActive(runId) {
  const entry = entryOf(runId);
  return !!(entry && !entry.finished);
}

module.exports = { availability, start, stop, subscribe, isActive, humanError, sdk, runnerEnv, toolVeto, insideRoot, _setSdk };
