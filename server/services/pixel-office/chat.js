'use strict';
/**
 * Чат офиса (ТЗ, разделы 6 и 7): режим «Справка» — справочная нейросеть
 * отвечает по карточке и журналу агента, сам агент не запускается; директор
 * здания — маршрутизатор по сводке реестра со структурным ответом (AG-2:
 * JSON Schema, проверка кодом; имена агентов в ответе сверяются с реестром).
 *
 * Все вызовы моделей — через services/claude/adapter.js (CD-4). Учёт
 * обращений — служебная сессия «Пиксельный офис» в основной базе, как у
 * «Виртуального офиса»; хозяин сессии — владелец платформы (офис — его
 * инструмент, расход его).
 */
const crypto = require('node:crypto');
const config = require('../../config');
const { db } = require('../../db');
const registry = require('./registry');
const runs = require('./runs');
const floors = require('./floors');
const { open, now } = require('./db');

const HISTORY_MAX = 20;
const MESSAGE_MAX = 6000;

let plainFn = null;
let structuredFn = null;
let routeFn = null;
/** Для тестов: подмена вызовов модели и выбора маршрута. */
function _setCallFns({ plain = null, structured = null, route = null } = {}) { plainFn = plain; structuredFn = structured; routeFn = route; }

function ownerUser() {
  const users = require('../users');
  return users.list().find((u) => u && u.owner === true && u.approved) || null;
}

/** Служебная сессия учёта — одна на офис, хозяин — владелец платформы. */
function ensureServiceSession(host = '') {
  const meta = open().prepare('SELECT value FROM pixel_office_meta WHERE key = ?').get('service-session');
  const owner = ownerUser();
  if (meta) {
    const row = db.prepare('SELECT id, origin_host, user_id FROM sessions WHERE id = ?').get(meta.value);
    if (row) {
      if (host && row.origin_host !== host) db.prepare('UPDATE sessions SET origin_host = ? WHERE id = ?').run(host, row.id);
      if (owner && row.user_id !== owner.id) db.prepare('UPDATE sessions SET user_id = ? WHERE id = ?').run(owner.id, row.id);
      return row.id;
    }
  }
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO sessions (id, token, token_hash, status, device_id, user_id, prompt_version, origin_host, title, project_id, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, '', crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex'), 'service', '',
    (owner && owner.id) || '', config.promptVersion, host, 'Пиксельный офис', 'legacy', now(), now());
  open().prepare('INSERT OR REPLACE INTO pixel_office_meta (key, value) VALUES (?, ?)').run('service-session', id);
  return id;
}

/**
 * Маршрут: Claude с нужной моделью, если он настроен и открыт на этом адресе
 * владельцу; иначе первая доступная нейросеть адреса; иначе честный отказ.
 */
async function pickRoute(host, preferredModel = '') {
  const providers = require('../providers');
  const owner = ownerUser();
  const list = await providers.listProvidersFor(owner, host);
  const claude = list.find((p) => p.id === 'claude');
  if (claude && claude.available) return { provider: 'claude', model: preferredModel || floors.helpModel() };
  const first = list.find((p) => p.available);
  if (first) return { provider: first.id, model: undefined };
  const { AiUnavailableError } = require('../claude/adapter');
  const why = claude && claude.note ? ` ${claude.note}` : '';
  throw new AiUnavailableError(`Ни одна нейросеть сейчас недоступна на этом адресе.${why} Откройте офис на enso-nexus.com или настройте ключ на сервере.`);
}

/** Вызов модели: ошибка провайдера (баланс, ключ, 5xx) уходит человеку по-русски, как во всей платформе. */
async function modelCall(adapter, route, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof adapter.AiUnavailableError || !err || !err.status) throw err;
    const human = new adapter.AiUnavailableError(adapter.humanizeProviderError(route.provider, err.status, err.message));
    throw human;
  }
}

function cleanHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-HISTORY_MAX)
    .map((m) => ({ role: m.role, content: m.content.slice(0, MESSAGE_MAX) }));
}

function cleanMessage(message) {
  if (typeof message !== 'string') { const e = new Error('Поле message должно быть строкой'); e.status = 400; throw e; }
  const text = message.trim();
  if (!text) { const e = new Error('Напишите вопрос'); e.status = 422; throw e; }
  if (text.length > MESSAGE_MAX) { const e = new Error(`Сообщение длиннее ${MESSAGE_MAX} знаков — сократите его`); e.status = 422; throw e; }
  return text;
}

function fmtDate(iso) {
  const d = new Date(iso || '');
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const STATUS_RU = { running: 'выполняется', done: 'готово', failed: 'ошибка', stopped: 'прервано' };

function runsText(agentId) {
  const { runs: list } = runs.list({ agentId, limit: 20 });
  if (!list.length) return 'Запусков ещё не было.';
  return list.map((r, i) => `${i + 1}. ${fmtDate(r.startedAt)} · ${STATUS_RU[r.status] || r.status} · ${r.model || 'модель не записана'} · откуда: ${r.origin}\n   Поручение: ${r.gist || r.request.slice(0, 160)}\n   Итог: ${(r.result || r.error || '—').replace(/\s+/g, ' ').slice(0, 300)}`).join('\n');
}

function cardForModel(agent) {
  return JSON.stringify({
    имя: agent.name,
    назначение: agent.purpose,
    описание: agent.description,
    этаж: `${agent.floor} — ${floors.floorName(agent.floor)}`,
    состояние: agent.state,
    модель: agent.model,
    источник: agent.sourcePath,
    навыки: agent.skills.map((s) => `${s.name}: ${s.description}`.trim()),
    навыки_репозитория: agent.repoSkills.map((s) => s.name),
    инструменты: agent.tools,
    запрещённые_инструменты: agent.disallowedTools,
    mcp: agent.mcp,
    заметки_владельца: agent.notes,
    создан: fmtDate(agent.createdAt),
    изменён: fmtDate(agent.modifiedAt),
    системный_промт: String(agent.systemPrompt || '').slice(0, 12_000),
  }, null, 1);
}

/** Режим «Справка»: ответ по карточке и журналу, без побочных эффектов. */
async function askAgent({ agentId, message, history = [], host = '' }, { onText = null } = {}) {
  const agent = registry.get(agentId, { full: true });
  const text = cleanMessage(message);
  const prompts = require('../prompts');
  const adapter = require('../claude/adapter');
  const system = prompts.load('pixel-office-help', { card: cardForModel(agent), runs: runsText(agent.id) });
  const messages = [...cleanHistory(history), { role: 'user', content: text }];
  const route = await (routeFn || pickRoute)(host, floors.helpModel());
  const sessionId = ensureServiceSession(host);
  const call = plainFn || adapter.plainCall;
  const out = await modelCall(adapter, route, () => call({ system, messages, sessionId, route, maxTokens: 1500, onText }));
  const answer = String((out && out.text) || '').trim() || 'Нейросеть не вернула текст — повторите вопрос.';
  return { text: answer, provider: route.provider, model: adapter.resolveModel(route), truncated: !!(out && out.truncated) };
}

const DIRECTOR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['answer', 'agents', 'needNew', 'newAgentBrief'],
  properties: {
    answer: { type: 'string' },
    agents: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['id', 'why'], properties: { id: { type: 'string' }, why: { type: 'string' } } },
    },
    needNew: { type: 'boolean' },
    newAgentBrief: { type: 'string' },
  },
};

/** Директор: к кому идти. Ответ по схеме, имена агентов сверяются с реестром кодом. */
async function director({ message, history = [], host = '' }) {
  const text = cleanMessage(message);
  const prompts = require('../prompts');
  const adapter = require('../claude/adapter');
  const summary = registry.summaryForDirector();
  const floorsText = floors.floors().map((f) => `${f.n} — ${f.name}: ${f.who}`).join('\n');
  const system = prompts.load('pixel-office-director', { registry: JSON.stringify(summary, null, 1), floors: floorsText, today: fmtDate(now()) });
  const messages = [...cleanHistory(history), { role: 'user', content: text }];
  let directorModel = '';
  try { directorModel = registry.get(registry.DIRECTOR_ID, { full: false }).model; } catch { directorModel = ''; }
  const route = await (routeFn || pickRoute)(host, directorModel || floors.helpModel());
  const sessionId = ensureServiceSession(host);
  const call = structuredFn || adapter.structuredCall;
  const out = await modelCall(adapter, route, () => call({ system, messages, sessionId, route, schema: DIRECTOR_SCHEMA, schemaName: 'office_director', maxTokens: 1200 }));
  const parsed = adapter.tryParse(String((out && out.text) || ''));
  if (!parsed || typeof parsed !== 'object' || typeof parsed.answer !== 'string' || !Array.isArray(parsed.agents)) {
    const e = new Error('Директор ответил не по форме — повторите вопрос');
    e.status = 502;
    throw e;
  }
  const known = new Map(summary.map((a) => [a.id, a]));
  const agents = [];
  const unknown = [];
  for (const item of parsed.agents) {
    if (!item || typeof item.id !== 'string') continue;
    const a = known.get(item.id) || summary.find((s) => s.name === item.id);
    if (!a) { unknown.push(item.id); continue; }
    if (agents.some((x) => x.id === a.id)) continue;
    agents.push({ id: a.id, name: a.name, floor: a.floor, floorName: a.floorName, why: String(item.why || '').slice(0, 400) });
    if (agents.length >= 3) break;
  }
  return {
    answer: parsed.answer.trim(),
    agents,
    needNew: !!parsed.needNew && !agents.length,
    newAgentBrief: String(parsed.newAgentBrief || '').slice(0, 2000),
    unknown,
    provider: route.provider,
    model: adapter.resolveModel(route),
  };
}

module.exports = { askAgent, director, pickRoute, ensureServiceSession, cardForModel, runsText, cleanHistory, _setCallFns, DIRECTOR_SCHEMA };
