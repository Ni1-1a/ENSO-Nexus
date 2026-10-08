'use strict';
/**
 * Сканер источников агентов Claude Code (ТЗ, раздел 4): обходит корни,
 * находит репозитории с папкой .claude и собирает снимок — агентов
 * (.claude/agents/*.md), навыки (.claude/skills/<имя>/SKILL.md), команды
 * (.claude/commands/*.md), серверы MCP (.mcp.json) и по одному «рабочему
 * месту Claude Code» на репозиторий (сессии Claude Code в нём попадают в
 * журнал). Ничего не пишет: снимок уходит в реестр (registry.ingestSnapshot)
 * или по сети на сервер (scripts/office/scan.js).
 *
 * Модуль не зависит от конфигурации сервера: тот же код запускает сканер на
 * маке. Даты создания и правки — из git, если файл в репозитории, иначе из
 * файловой системы. Идентификатор агента стабилен: sha1(машина + путь).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const DEFAULT_EXCLUDE = new Set(['node_modules', '.git', '.venv', 'venv', 'dist', 'build', 'Library', '__pycache__', '.Trash', 'claude-skills-library', 'ComfyUI', 'backups', 'data']);
const DEFAULT_MAX_DEPTH = 8;
const MAX_PROMPT_CHARS = 60_000;

/* ---------------- frontmatter ---------------- */

/**
 * Разбор YAML-шапки файла агента или навыка. Основной разбор — js-yaml (есть
 * в платформе); без него работает упрощённый разбор «ключ: значение» и
 * списков через запятую — этого хватает для name, description, tools, model.
 */
function parseFrontmatter(text) {
  const source = String(text || '').replace(/^ /, '');
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) return { data: {}, body: source.trim() };
  const raw = match[1];
  const body = source.slice(match[0].length).trim();
  let data = null;
  try {
    data = require('js-yaml').load(raw);
  } catch {
    data = null;
  }
  if (!data || typeof data !== 'object') data = simpleYaml(raw);
  return { data, body };
}

function simpleYaml(raw) {
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!m) continue;
    const value = m[2].trim();
    if (!value) continue;
    out[m[1]] = value.replace(/^['"]|['"]$/g, '');
  }
  return out;
}

/** tools: «Read, Grep» или список → массив имён без пустых. */
function toList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(',').map((v) => v.trim()).filter(Boolean);
  return [];
}

/** Первая фраза описания — назначение одной строкой (до 140 знаков). */
function oneLine(text, limit = 140) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const sentence = /^(.{20,}?[.!?])(\s|$)/.exec(flat);
  const base = sentence ? sentence[1] : flat;
  return base.length > limit ? `${base.slice(0, limit - 1).trimEnd()}…` : base;
}

/* ---------------- файлы и git ---------------- */

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

const gitRootCache = new Map();

/** Корень git-репозитория для каталога, либо '' — с кэшем на обход. */
function gitRoot(dir) {
  if (gitRootCache.has(dir)) return gitRootCache.get(dir);
  let root = '';
  try {
    root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
  } catch { root = ''; }
  gitRootCache.set(dir, root);
  return root;
}

/** Даты файла: из git (первый и последний коммит), иначе из файловой системы. */
function fileDates(file) {
  const dir = path.dirname(file);
  const root = gitRoot(dir);
  let created = '';
  let modified = '';
  if (root) {
    try {
      const log = execFileSync('git', ['log', '--follow', '--format=%aI', '--', file], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 }).trim().split('\n').filter(Boolean);
      if (log.length) { modified = log[0]; created = log[log.length - 1]; }
    } catch { /* файл ещё не закоммичен */ }
  }
  try {
    const stat = fs.statSync(file);
    if (!created) created = (stat.birthtime && stat.birthtime.getTime() > 0 ? stat.birthtime : stat.mtime).toISOString();
    if (!modified) modified = stat.mtime.toISOString();
    // незакоммиченная правка свежее последнего коммита
    if (stat.mtime.toISOString() > modified) modified = stat.mtime.toISOString();
  } catch { /* файл пропал между обходом и чтением */ }
  return { created: created || new Date().toISOString(), modified: modified || created || new Date().toISOString() };
}

function hashOf(parts) {
  return crypto.createHash('sha1').update(parts.join('\u0000')).digest('hex');
}

function stableId(prefix, machine, absolutePath) {
  return `${prefix}-${hashOf([machine, absolutePath]).slice(0, 14)}`;
}

/* ---------------- обход ---------------- */

/** Каталоги репозиториев: те, где лежит .claude (обход вглубь до maxDepth). */
function findRepos(root, { excludeDirs = DEFAULT_EXCLUDE, maxDepth = DEFAULT_MAX_DEPTH } = {}) {
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const names = new Set(entries.map((e) => e.name));
    if (names.has('.claude') && fs.existsSync(path.join(dir, '.claude'))) found.push(dir);
    if (depth >= maxDepth) return;
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      if (e.name === '.claude' || excludeDirs.has(e.name)) continue;
      if (e.name.startsWith('.') && e.name !== '.claude') continue;
      walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(path.resolve(root), 0);
  return found;
}

function listMarkdown(dir) {
  const out = [];
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

/** Навыки репозитория: .claude/skills/<имя>/SKILL.md и команды .claude/commands/*.md. */
function repoSkills(repoRoot) {
  const skills = [];
  const skillsDir = path.join(repoRoot, '.claude', 'skills');
  let dirs = [];
  try { dirs = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { dirs = []; }
  for (const d of dirs) {
    const file = path.join(skillsDir, d.name, 'SKILL.md');
    const text = readText(file);
    if (!text) continue;
    const { data, body } = parseFrontmatter(text);
    skills.push({
      kind: 'skill',
      name: String(data.name || d.name),
      description: oneLine(data.description || body, 220),
      path: file,
    });
  }
  const commandsDir = path.join(repoRoot, '.claude', 'commands');
  for (const file of listMarkdown(commandsDir)) {
    const { data, body } = parseFrontmatter(readText(file));
    const name = path.basename(file, '.md');
    skills.push({ kind: 'command', name: `/${name}`, description: oneLine(data.description || body, 220), path: file });
  }
  return skills;
}

/** Серверы MCP репозитория — имена из .mcp.json. */
function repoMcp(repoRoot) {
  const text = readText(path.join(repoRoot, '.mcp.json'));
  if (!text) return [];
  try {
    const json = JSON.parse(text);
    return Object.keys(json.mcpServers || {});
  } catch { return []; }
}

function floorHint(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 5 ? n : null;
}

/** Один агент из файла .claude/agents/<имя>.md. */
function readAgentFile(file, { machine, repoRoot, skills, mcp }) {
  const text = readText(file);
  if (!text) return null;
  const { data, body } = parseFrontmatter(text);
  const name = String(data.name || path.basename(file, '.md')).trim();
  if (!name) return null;
  const description = String(data.description || '').trim();
  const tools = toList(data.tools);
  const disallowedTools = toList(data.disallowedTools);
  const ownSkills = toList(data.skills);
  const agentMcp = Array.isArray(data.mcpServers) ? data.mcpServers.map((s) => (typeof s === 'string' ? s : (s && s.name) || '')).filter(Boolean) : [];
  const dates = fileDates(file);
  const prompt = body.length > MAX_PROMPT_CHARS ? `${body.slice(0, MAX_PROMPT_CHARS)}\n…` : body;
  const agentSkills = ownSkills.length
    ? ownSkills.map((n) => skills.find((s) => s.name === n) || { kind: 'skill', name: n, description: 'навык указан в файле агента, но в репозитории не найден', path: '' })
    : [];
  const record = {
    id: stableId('a', machine, file),
    source: 'claude-code',
    machine,
    name,
    description,
    purpose: oneLine(description),
    systemPrompt: prompt,
    skills: agentSkills,
    repoSkills: skills,
    tools,
    disallowedTools,
    mcp: [...new Set([...agentMcp, ...mcp])],
    model: String(data.model || '').trim(),
    floorHint: floorHint(data.floor),
    permissionMode: String(data.permissionMode || ''),
    color: String(data.color || ''),
    repo: path.basename(repoRoot),
    repoRoot,
    sourcePath: file,
    createdAt: dates.created,
    modifiedAt: dates.modified,
  };
  record.contentHash = hashOf([name, description, prompt, JSON.stringify(tools), JSON.stringify(disallowedTools), JSON.stringify(ownSkills), record.model, String(record.floorHint)]);
  return record;
}

/** Рабочее место Claude Code в репозитории: его сессии — тоже работа агента. */
function sessionAgent(repoRoot, { machine, skills, mcp }) {
  const claudeMd = readText(path.join(repoRoot, 'CLAUDE.md'));
  const firstParagraph = claudeMd.split(/\n\s*\n/).map((p) => p.replace(/^#.*$/m, '').trim()).find((p) => p && !p.startsWith('#')) || '';
  const description = firstParagraph ? oneLine(firstParagraph, 220) : `Сессии Claude Code в папке ${path.basename(repoRoot)}`;
  const dates = fileDates(path.join(repoRoot, fs.existsSync(path.join(repoRoot, 'CLAUDE.md')) ? 'CLAUDE.md' : '.claude'));
  const record = {
    id: stableId('r', machine, repoRoot),
    source: 'claude-code-session',
    machine,
    name: `Claude Code · ${path.basename(repoRoot)}`,
    description,
    purpose: oneLine(description),
    systemPrompt: claudeMd.length > MAX_PROMPT_CHARS ? `${claudeMd.slice(0, MAX_PROMPT_CHARS)}\n…` : claudeMd,
    skills,
    repoSkills: skills,
    tools: ['все инструменты Claude Code'],
    disallowedTools: [],
    mcp,
    model: '',
    floorHint: null,
    permissionMode: '',
    color: '',
    repo: path.basename(repoRoot),
    repoRoot,
    sourcePath: path.join(repoRoot, 'CLAUDE.md'),
    createdAt: dates.created,
    modifiedAt: dates.modified,
  };
  record.contentHash = hashOf([record.name, description, record.systemPrompt, JSON.stringify(skills.map((s) => s.name)), JSON.stringify(mcp)]);
  return record;
}

/**
 * Снимок по корням. roots — абсолютные пути; machine — «mac» или «server».
 * Возвращает { machine, scannedAt, roots, repos: [{root, agents, skills}], agents: [...] }.
 */
function scan({ roots, machine, excludeDirs, maxDepth, includeSessions = true } = {}) {
  const exclude = new Set([...DEFAULT_EXCLUDE, ...(excludeDirs || [])]);
  const repos = [];
  const agents = [];
  const seen = new Set();
  for (const root of roots || []) {
    for (const repoRoot of findRepos(root, { excludeDirs: exclude, maxDepth: maxDepth || DEFAULT_MAX_DEPTH })) {
      if (seen.has(repoRoot)) continue;
      seen.add(repoRoot);
      const skills = repoSkills(repoRoot);
      const mcp = repoMcp(repoRoot);
      const files = listMarkdown(path.join(repoRoot, '.claude', 'agents'));
      const repoAgents = files.map((f) => readAgentFile(f, { machine, repoRoot, skills, mcp })).filter(Boolean);
      if (includeSessions) repoAgents.push(sessionAgent(repoRoot, { machine, skills, mcp }));
      repos.push({ root: repoRoot, agents: repoAgents.length, skills: skills.length, mcp });
      agents.push(...repoAgents);
    }
  }
  return { machine, scannedAt: new Date().toISOString(), roots: (roots || []).map((r) => path.resolve(r)), repos, agents };
}

/**
 * Записать модель в frontmatter файла агента («Записать в файл агента», ТЗ 8).
 * Правит только строку model: (или добавляет её), остальной файл не трогает;
 * пишет через временный файл. Возвращает true, если файл изменён.
 */
function writeModelToFile(file, model) {
  const text = readText(file);
  if (!text) throw new Error(`Файл агента не найден: ${file}`);
  const m = /^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(text);
  if (!m) throw new Error('В файле агента нет YAML-шапки — модель записать некуда');
  const lines = m[2].split(/\r?\n/);
  const idx = lines.findIndex((l) => /^model\s*:/.test(l));
  const line = `model: ${model}`;
  if (idx >= 0) {
    if (lines[idx].trim() === line) return false;
    lines[idx] = line;
  } else {
    lines.push(line);
  }
  const next = m[1] + lines.join('\n') + m[3] + text.slice(m[0].length);
  const tmp = `${file}.office-tmp`;
  fs.writeFileSync(tmp, next, 'utf8');
  fs.renameSync(tmp, file);
  return true;
}

module.exports = {
  scan, findRepos, repoSkills, repoMcp, readAgentFile, sessionAgent, parseFrontmatter, toList, oneLine, writeModelToFile, fileDates, stableId,
  DEFAULT_EXCLUDE, DEFAULT_MAX_DEPTH,
};
