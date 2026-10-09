'use strict';
/**
 * Реестр агентов пиксельного офиса (ТЗ, раздел 4). Собирается автоматически
 * из снимков сканера и из агентов самой платформы; человек правит только то,
 * чего в источниках нет: этаж, заметки, назначение, мозги (overrides).
 *
 * Снимок — полный список агентов одной машины: кто пропал — становится
 * «удалён из источника» (серый), история запусков сохраняется; кто вернулся —
 * снова активен. Повторная отправка того же снимка ничего не меняет
 * (сравнение по content_hash).
 */
const crypto = require('node:crypto');
const { open, now } = require('./db');
const floors = require('./floors');

const DIRECTOR_ID = 'director';
const TEXT_LIMIT = 4000;

const json = (value, fallback) => { try { return JSON.parse(value); } catch { return fallback; } };

/* ---------------- снимок ---------------- */

function cleanAgent(a) {
  const str = (v, limit = TEXT_LIMIT) => String(v == null ? '' : v).slice(0, limit);
  const list = (v) => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : (x && x.name) || '')).filter(Boolean).slice(0, 200) : []);
  const skills = Array.isArray(a.skills) ? a.skills.slice(0, 200).map((s) => (typeof s === 'string'
    ? { kind: 'skill', name: s, description: '', path: '' }
    : { kind: str(s.kind || 'skill', 20), name: str(s.name, 200), description: str(s.description, 400), path: str(s.path, 1000) })) : [];
  const repoSkills = Array.isArray(a.repoSkills) ? a.repoSkills.slice(0, 200).map((s) => ({ kind: str(s.kind || 'skill', 20), name: str(s.name, 200), description: str(s.description, 400), path: str(s.path, 1000) })) : [];
  return {
    id: str(a.id, 80),
    source: str(a.source || 'claude-code', 40),
    machine: str(a.machine, 40),
    name: str(a.name, 256),
    description: str(a.description, 4000),
    purpose: str(a.purpose, 200),
    systemPrompt: str(a.systemPrompt, 70_000),
    skills,
    repoSkills,
    tools: list(a.tools),
    disallowedTools: list(a.disallowedTools),
    mcp: list(a.mcp),
    model: str(a.model, 120),
    floorHint: Number.isInteger(a.floorHint) ? a.floorHint : null,
    repo: str(a.repo, 200),
    repoRoot: str(a.repoRoot, 1000),
    sourcePath: str(a.sourcePath, 1000),
    createdAt: str(a.createdAt, 40) || now(),
    modifiedAt: str(a.modifiedAt, 40) || now(),
    contentHash: str(a.contentHash, 64),
    extra: { permissionMode: str(a.permissionMode, 40), color: str(a.color, 20) },
  };
}

/**
 * Принять снимок машины. Возвращает счётчики. Проверки: machine и id
 * обязательны; агент другой машины с тем же id не перезаписывается.
 */
function ingestSnapshot(snapshot) {
  const db = open();
  if (!snapshot || typeof snapshot !== 'object') { const e = new Error('Снимок должен быть объектом'); e.status = 422; throw e; }
  const machine = String(snapshot.machine || '').trim();
  if (!/^[\w-]{1,40}$/.test(machine)) { const e = new Error('Укажите машину снимка (machine): mac или server'); e.status = 422; throw e; }
  if (!Array.isArray(snapshot.agents)) { const e = new Error('В снимке нет списка agents'); e.status = 422; throw e; }
  const counts = { added: 0, updated: 0, unchanged: 0, removed: 0, restored: 0 };
  const stamp = now();
  const seen = new Set();
  const select = db.prepare('SELECT id, machine, content_hash, status FROM pixel_office_agents WHERE id = ?');
  const insert = db.prepare(`INSERT INTO pixel_office_agents
    (id, source, machine, name, description, purpose, system_prompt, skills, tools, disallowed_tools, mcp, model, floor_hint, repo, repo_root, source_path, content_hash, status, created_at, modified_at, first_seen_at, seen_at, extra)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?)`);
  const update = db.prepare(`UPDATE pixel_office_agents SET source = ?, name = ?, description = ?, purpose = ?, system_prompt = ?, skills = ?, tools = ?, disallowed_tools = ?, mcp = ?, model = ?, floor_hint = ?, repo = ?, repo_root = ?, source_path = ?, content_hash = ?, status = 'active', created_at = ?, modified_at = ?, seen_at = ?, extra = ? WHERE id = ?`);
  const touch = db.prepare("UPDATE pixel_office_agents SET seen_at = ?, status = 'active' WHERE id = ?");
  const write = () => {
    for (const raw of snapshot.agents) {
      const a = cleanAgent(raw);
      if (!a.id || !a.name) continue;
      if (a.machine !== machine) continue;
      seen.add(a.id);
      const row = select.get(a.id);
      const extra = JSON.stringify({ ...a.extra, repoSkills: a.repoSkills });
      if (!row) {
        insert.run(a.id, a.source, a.machine, a.name, a.description, a.purpose, a.systemPrompt, JSON.stringify(a.skills), JSON.stringify(a.tools), JSON.stringify(a.disallowedTools), JSON.stringify(a.mcp), a.model, a.floorHint, a.repo, a.repoRoot, a.sourcePath, a.contentHash, a.createdAt, a.modifiedAt, stamp, stamp, extra);
        counts.added++;
        continue;
      }
      if (row.machine !== machine) continue;
      if (row.content_hash === a.contentHash && a.contentHash) {
        touch.run(stamp, a.id);
        if (row.status === 'removed') counts.restored++; else counts.unchanged++;
        continue;
      }
      update.run(a.source, a.name, a.description, a.purpose, a.systemPrompt, JSON.stringify(a.skills), JSON.stringify(a.tools), JSON.stringify(a.disallowedTools), JSON.stringify(a.mcp), a.model, a.floorHint, a.repo, a.repoRoot, a.sourcePath, a.contentHash, a.createdAt, a.modifiedAt, stamp, extra, a.id);
      if (row.status === 'removed') counts.restored++; else counts.updated++;
    }
    // пропавшие из снимка этой машины — серые, не удалённые
    const present = db.prepare("SELECT id FROM pixel_office_agents WHERE machine = ? AND status = 'active' AND source IN ('claude-code','claude-code-session')").all(machine);
    const markRemoved = db.prepare("UPDATE pixel_office_agents SET status = 'removed', seen_at = ? WHERE id = ?");
    for (const row of present) {
      if (!seen.has(row.id)) { markRemoved.run(stamp, row.id); counts.removed++; }
    }
    db.prepare('INSERT OR REPLACE INTO pixel_office_meta (key, value) VALUES (?, ?)').run(`scan:${machine}`, JSON.stringify({ at: stamp, agents: seen.size, roots: snapshot.roots || [] }));
  };
  db.exec('BEGIN');
  try { write(); db.exec('COMMIT'); } catch (err) { db.exec('ROLLBACK'); throw err; }
  return counts;
}

/* ---------------- агенты платформы и директор ---------------- */

/**
 * Агенты самой платформы: персоны модулей из «Виртуального офиса» (их промты —
 * настоящие prompts/*.md) и директор здания. Пересобираются при старте и по
 * расписанию; изменение файла промта меняет content_hash — карточка обновится.
 */
function platformAgents() {
  const office = require('../office');
  const prompts = require('../prompts');
  const personas = office.PERSONAS || [];
  const stamp = now();
  const out = [];
  for (const p of personas) {
    const promptTexts = [];
    for (const name of p.prompts || []) {
      try { promptTexts.push(`### prompts/${name}.md\n${prompts.load(name)}`); } catch { /* промт переехал */ }
    }
    const systemPrompt = promptTexts.join('\n\n');
    out.push({
      id: `p-${p.module}`,
      source: 'platform',
      machine: 'platform',
      name: p.name,
      description: `${p.role}. ${p.blurb}`,
      purpose: p.role,
      systemPrompt,
      skills: (p.skills || []).map((s) => ({ kind: 'skill', name: s, description: '', path: '' })),
      tools: [`модуль «${moduleTitle(p.module)}»`],
      disallowedTools: [],
      mcp: [],
      model: '',
      floorHint: null,
      repo: 'enso-platform',
      repoRoot: '',
      sourcePath: `services/office.js → PERSONAS[${p.module}]`,
      createdAt: '2026-09-08T00:00:00.000Z',
      modifiedAt: stamp,
      contentHash: crypto.createHash('sha1').update([p.name, p.role, p.blurb, systemPrompt].join('\u0000')).digest('hex'),
      extra: { module: p.module },
    });
  }
  let directorPrompt = '';
  try { directorPrompt = prompts.load('pixel-office-director'); } catch { directorPrompt = ''; }
  out.push({
    id: DIRECTOR_ID,
    source: 'director',
    machine: 'platform',
    name: 'Директор здания',
    description: 'Маршрутизатор офиса: знает весь реестр, отвечает, к кому идти, или говорит, что подходящего агента нет. Сам задачи не выполняет и агентов не запускает.',
    purpose: 'Подсказывает, какой агент возьмёт задачу',
    systemPrompt: directorPrompt,
    skills: [{ kind: 'skill', name: 'реестр офиса', description: 'сводка агентов: назначения, навыки, этажи, последние запуски', path: '' }],
    tools: ['чтение реестра'],
    disallowedTools: [],
    mcp: [],
    model: floors.helpModel(),
    floorHint: 0,
    repo: 'enso-platform',
    repoRoot: '',
    sourcePath: 'prompts/pixel-office-director.md',
    createdAt: '2026-10-08T00:00:00.000Z',
    modifiedAt: stamp,
    contentHash: crypto.createHash('sha1').update(directorPrompt).digest('hex'),
    extra: {},
  });
  return out;
}

function moduleTitle(key) {
  return { tz: 'Анализ ТЗ', site: 'Посадка здания', doc: 'Проверка документа', normo: 'Нормоконтроль', gge: 'Контроль ГГЭ', akty: 'Акты (АОСР)', ntd: 'Вопрос по нормам' }[key] || key;
}

/** Встроенные агенты Claude Code — в холле; id стабилен («b-<имя>»), хук журнала пишет их запуски по тому же id. */
const { BUILTIN_AGENTS, builtinId } = require('./builtin-agents');

function builtinAgents() {
  return BUILTIN_AGENTS.map((b) => ({
    id: builtinId(b.name),
    source: 'builtin',
    machine: 'platform',
    name: b.name,
    description: b.description,
    purpose: b.purpose,
    systemPrompt: 'Встроенный агент Claude Code: системный промт входит в сам Claude Code и в файлах владельца не хранится.',
    skills: [],
    tools: b.tools,
    disallowedTools: [],
    mcp: [],
    model: '',
    floorHint: null, // этаж — правилом по источнику (builtin → холл), а не меткой файла
    repo: 'Claude Code',
    repoRoot: '',
    sourcePath: 'встроен в Claude Code',
    createdAt: '2026-10-09T00:00:00.000Z',
    modifiedAt: '2026-10-09T00:00:00.000Z',
    contentHash: crypto.createHash('sha1').update(['builtin-v2', b.name, b.description, b.purpose, b.tools.join(',')].join('\u0000')).digest('hex'),
    extra: { builtin: true },
  }));
}

function syncPlatformAgents() {
  return ingestSnapshot({ machine: 'platform', agents: [...platformAgents(), ...builtinAgents()] });
}

/* ---------------- чтение ---------------- */

function overrideOf(id) {
  return open().prepare('SELECT * FROM pixel_office_overrides WHERE agent_id = ?').get(id) || null;
}

function lastRunOf(id) {
  return open().prepare('SELECT id, status, started_at, finished_at, model, gist FROM pixel_office_runs WHERE agent_id = ? ORDER BY started_at DESC LIMIT 1').get(id) || null;
}

function runningOf(id) {
  return open().prepare("SELECT id FROM pixel_office_runs WHERE agent_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1").get(id) || null;
}

/** Состояние персонажа на этаже (ТЗ, раздел 3). */
function stateOf(row, override, lastRun, running) {
  if (row.status === 'removed') return 'removed';
  if (row.status === 'disabled' || (override && override.hidden)) return 'disabled';
  if (running) return 'working';
  if (lastRun && lastRun.status === 'failed') return 'error';
  const created = Date.parse(row.created_at);
  if (Number.isFinite(created) && Date.now() - created < floors.newAgentDays() * 86400_000) return 'new';
  return 'free';
}

function effectiveModel(row, override) {
  const own = floors.resolveModel(row.model);
  const forced = override && override.model ? override.model : '';
  return { effective: forced || own || floors.defaultModel(), own, override: forced, isDefault: !forced && !own };
}

function toPublic(row, { full = false } = {}) {
  const override = overrideOf(row.id);
  const lastRun = lastRunOf(row.id);
  const running = runningOf(row.id);
  const extra = json(row.extra, {});
  const auto = floors.assignFloor(row);
  const floor = override && override.floor !== null && override.floor !== undefined ? Number(override.floor) : auto.floor;
  const model = effectiveModel(row, override);
  const base = {
    id: row.id,
    source: row.source,
    machine: row.machine,
    name: row.name,
    purpose: (override && override.purpose) || row.purpose || String(row.description || '').slice(0, 140),
    floor,
    floorConfirmed: !!(override && override.floor_manual) || auto.confirmed,
    floorReason: override && override.floor_manual ? 'выбран вручную' : auto.reason,
    status: row.status,
    state: stateOf(row, override, lastRun, running),
    model: model.effective,
    modelOwn: model.own,
    modelOverride: model.override,
    modelRaw: row.model,
    repo: row.repo,
    createdAt: row.created_at,
    modifiedAt: row.modified_at,
    lastRun: lastRun ? { id: lastRun.id, status: lastRun.status, startedAt: lastRun.started_at, finishedAt: lastRun.finished_at, model: lastRun.model, gist: lastRun.gist } : null,
    runningRunId: running ? running.id : null,
    hidden: !!(override && override.hidden),
    skillsCount: json(row.skills, []).length,
  };
  if (!full) return base;
  return {
    ...base,
    description: row.description,
    systemPrompt: row.system_prompt,
    skills: json(row.skills, []),
    repoSkills: Array.isArray(extra.repoSkills) ? extra.repoSkills : [],
    tools: json(row.tools, []),
    disallowedTools: json(row.disallowed_tools, []),
    mcp: json(row.mcp, []),
    permissionMode: extra.permissionMode || '',
    sourcePath: row.source_path,
    notes: (override && override.notes) || '',
    pendingFileModel: (override && override.pending_file_model) || '',
    firstSeenAt: row.first_seen_at,
    seenAt: row.seen_at,
    modelHistory: modelHistory(row.id),
  };
}

function rows({ includeHidden = false } = {}) {
  const all = open().prepare('SELECT * FROM pixel_office_agents ORDER BY name').all();
  if (includeHidden) return all;
  return all.filter((r) => { const o = overrideOf(r.id); return !(o && o.hidden); });
}

function list(opts) {
  return rows(opts).map((r) => toPublic(r));
}

function get(id, { full = true } = {}) {
  const row = open().prepare('SELECT * FROM pixel_office_agents WHERE id = ?').get(String(id || ''));
  if (!row) { const e = new Error('Агент не найден'); e.status = 404; throw e; }
  return toPublic(row, { full });
}

function rowOf(id) {
  return open().prepare('SELECT * FROM pixel_office_agents WHERE id = ?').get(String(id || '')) || null;
}

/** Этажи с агентами: для фасада здания. */
function floorsWithAgents() {
  const agents = list();
  return floors.floors().map((f) => ({ ...f, agents: agents.filter((a) => a.floor === f.n) }));
}

/** Поиск по имени, назначению и навыкам. */
function search(query) {
  const q = String(query || '').trim().toLowerCase();
  if (q.length < 2) return [];
  const out = [];
  for (const row of rows({ includeHidden: true })) {
    const skills = json(row.skills, []).map((s) => `${s.name} ${s.description}`).join(' ');
    const hay = `${row.name} ${row.description} ${row.purpose} ${skills} ${json(row.tools, []).join(' ')}`.toLowerCase();
    if (hay.includes(q)) out.push(toPublic(row));
  }
  return out.slice(0, 20);
}

/* ---------------- правки человека ---------------- */

function upsertOverride(id, patch) {
  const db = open();
  const current = overrideOf(id) || { agent_id: id, floor: null, floor_manual: 0, notes: '', purpose: '', model: '', hidden: 0, pending_file_model: '' };
  const next = { ...current, ...patch, updated_at: now() };
  db.prepare(`INSERT INTO pixel_office_overrides (agent_id, floor, floor_manual, notes, purpose, model, hidden, pending_file_model, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(agent_id) DO UPDATE SET floor = excluded.floor, floor_manual = excluded.floor_manual, notes = excluded.notes, purpose = excluded.purpose,
      model = excluded.model, hidden = excluded.hidden, pending_file_model = excluded.pending_file_model, updated_at = excluded.updated_at`)
    .run(id, next.floor, next.floor_manual ? 1 : 0, next.notes, next.purpose, next.model, next.hidden ? 1 : 0, next.pending_file_model, next.updated_at);
  return overrideOf(id);
}

/**
 * PATCH карточки: этаж, заметки, назначение, мозги. Текстовые поля — только
 * строки (CD-13), этаж — из списка, модель — из списка мозгов или '' (сброс).
 */
function patch(id, body) {
  const row = rowOf(id);
  if (!row) { const e = new Error('Агент не найден'); e.status = 404; throw e; }
  const b = body && typeof body === 'object' ? body : {};
  const changes = {};
  if (b.floor !== undefined) {
    const n = Number(b.floor);
    if (!floors.floorNumbers().has(n)) { const e = new Error(`Такого этажа нет: укажите один из ${[...floors.floorNumbers()].sort().join(', ')}`); e.status = 422; throw e; }
    if (row.source === 'director' && n !== 0) { const e = new Error('Директор всегда в холле'); e.status = 422; throw e; }
    if (row.source === 'builtin' && n !== 0) { const e = new Error('Встроенные агенты Claude Code сидят в холле'); e.status = 422; throw e; }
    changes.floor = n;
    changes.floor_manual = 1;
  }
  for (const key of ['notes', 'purpose']) {
    if (b[key] !== undefined) {
      if (typeof b[key] !== 'string') { const e = new Error(`Поле ${key} должно быть строкой`); e.status = 400; throw e; }
      changes[key] = b[key].slice(0, key === 'notes' ? 8000 : 200);
    }
  }
  if (b.model !== undefined) {
    if (typeof b.model !== 'string') { const e = new Error('Поле model должно быть строкой'); e.status = 400; throw e; }
    if (row.source === 'builtin') { const e = new Error('Нейросеть встроенного агента задаёт сессия Claude Code, из офиса она не меняется'); e.status = 422; throw e; }
    const next = b.model.trim();
    if (next && !floors.knownModel(next)) { const e = new Error('Такой модели нет в списке мозгов офиса'); e.status = 422; throw e; }
    const current = effectiveModel(row, overrideOf(id));
    if (next !== current.override) {
      open().prepare('INSERT INTO pixel_office_model_changes (agent_id, from_model, to_model, source, changed_at) VALUES (?,?,?,?,?)')
        .run(id, current.effective, next || (current.own || floors.defaultModel()), next ? 'office' : 'reset', now());
    }
    changes.model = next;
  }
  if (!Object.keys(changes).length) { const e = new Error('Нечего менять: передайте floor, notes, purpose или model'); e.status = 422; throw e; }
  upsertOverride(id, changes);
  return get(id);
}

/** «Убрать из офиса» — скрыть; запись и журнал остаются. */
function hide(id) {
  if (!rowOf(id)) { const e = new Error('Агент не найден'); e.status = 404; throw e; }
  upsertOverride(id, { hidden: 1 });
}

function unhide(id) {
  if (!rowOf(id)) { const e = new Error('Агент не найден'); e.status = 404; throw e; }
  upsertOverride(id, { hidden: 0 });
}

/**
 * «Записать в файл агента»: модель уходит в frontmatter исходного файла.
 * Если файл на этой машине — сразу; иначе ждёт сканер той машины (pending).
 */
function requestFileModel(id, { localMachine, writer }) {
  const row = rowOf(id);
  if (!row) { const e = new Error('Агент не найден'); e.status = 404; throw e; }
  if (row.source !== 'claude-code') { const e = new Error('Модель записывается только в файл агента Claude Code'); e.status = 422; throw e; }
  const model = effectiveModel(row, overrideOf(id)).effective;
  if (row.machine === localMachine && row.source_path && typeof writer === 'function') {
    const changed = writer(row.source_path, model);
    open().prepare('INSERT INTO pixel_office_model_changes (agent_id, from_model, to_model, source, changed_at) VALUES (?,?,?,?,?)').run(id, row.model, model, 'file', now());
    open().prepare('UPDATE pixel_office_agents SET model = ? WHERE id = ?').run(model, id);
    upsertOverride(id, { model: '', pending_file_model: '' });
    return { written: true, pending: false, changed, model };
  }
  upsertOverride(id, { pending_file_model: model });
  return { written: false, pending: true, model, machine: row.machine };
}

/** Отложенные записи модели для машины — забирает её сканер. */
function pendingFileModels(machine) {
  return open().prepare(`SELECT a.id, a.source_path AS sourcePath, o.pending_file_model AS model FROM pixel_office_overrides o
    JOIN pixel_office_agents a ON a.id = o.agent_id WHERE o.pending_file_model <> '' AND a.machine = ?`).all(String(machine || ''));
}

function pendingDone(id, { ok, error = '' }) {
  const row = rowOf(id);
  if (!row) { const e = new Error('Агент не найден'); e.status = 404; throw e; }
  const override = overrideOf(id);
  const model = override ? override.pending_file_model : '';
  if (ok && model) {
    open().prepare('INSERT INTO pixel_office_model_changes (agent_id, from_model, to_model, source, changed_at) VALUES (?,?,?,?,?)').run(id, row.model, model, 'file', now());
    open().prepare('UPDATE pixel_office_agents SET model = ? WHERE id = ?').run(model, id);
    upsertOverride(id, { model: '', pending_file_model: '' });
  } else {
    upsertOverride(id, { pending_file_model: '' });
    if (error) open().prepare('INSERT OR REPLACE INTO pixel_office_meta (key, value) VALUES (?, ?)').run(`write-error:${id}`, String(error).slice(0, 500));
  }
}

function modelHistory(id) {
  return open().prepare('SELECT from_model AS fromModel, to_model AS toModel, source, changed_at AS changedAt FROM pixel_office_model_changes WHERE agent_id = ? ORDER BY changed_at DESC LIMIT 50').all(id);
}

/** Сводка реестра для директора: имена, назначения, навыки, этажи, запуски. */
function summaryForDirector() {
  return list().filter((a) => a.id !== DIRECTOR_ID).map((a) => {
    const row = rowOf(a.id);
    const skills = json(row.skills, []).map((s) => s.name).slice(0, 12);
    return {
      id: a.id, name: a.name, floor: a.floor, floorName: floors.floorName(a.floor), state: a.state, model: a.model,
      purpose: a.purpose || a.name, description: String(row.description || '').slice(0, 300),
      skills, tools: json(row.tools, []).slice(0, 12), repo: a.repo, machine: a.machine, source: a.source,
      lastRunAt: a.lastRun ? a.lastRun.startedAt : null, lastRunStatus: a.lastRun ? a.lastRun.status : null,
    };
  });
}

function meta(key) {
  const row = open().prepare('SELECT value FROM pixel_office_meta WHERE key = ?').get(key);
  return row ? json(row.value, row.value) : null;
}

function seedFloors() {
  const db = open();
  const upsert = db.prepare('INSERT INTO pixel_office_floors (n, name, who) VALUES (?,?,?) ON CONFLICT(n) DO UPDATE SET name = excluded.name, who = excluded.who');
  for (const f of floors.floors()) upsert.run(f.n, f.name, f.who);
}

module.exports = {
  ingestSnapshot, platformAgents, syncPlatformAgents, list, get, rowOf, floorsWithAgents, search, patch, hide, unhide,
  requestFileModel, pendingFileModels, pendingDone, modelHistory, summaryForDirector, effectiveModel, meta, seedFloors, stateOf,
  DIRECTOR_ID, BUILTIN_AGENTS, builtinId, builtinAgents,
};
