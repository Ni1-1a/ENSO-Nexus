'use strict';
/**
 * Этажи и правила распределения (ТЗ, раздел 4). Порядок решения:
 *  1) явная метка floor в frontmatter агента;
 *  2) правило конфигурации по источнику, пути или имени (первое совпадение);
 *  3) иначе — этаж по умолчанию с пометкой «этаж не подтверждён».
 * Ручной выбор человека сильнее правил и хранится в overrides (registry).
 *
 * Конфигурация — office-config.json рядом; другой файл — OFFICE_CONFIG_FILE.
 */
const fs = require('node:fs');
const path = require('node:path');

let cached = null;
let cachedFile = '';

function configFile() {
  return (process.env.OFFICE_CONFIG_FILE || '').trim() || path.join(__dirname, 'office-config.json');
}

/** Конфигурация офиса целиком (кэш по пути файла). */
function officeConfig() {
  const file = configFile();
  if (cached && cachedFile === file) return cached;
  const text = fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed.floors) || !parsed.floors.length) throw new Error(`В конфигурации офиса нет этажей: ${file}`);
  if (!Array.isArray(parsed.models) || !parsed.models.length) throw new Error(`В конфигурации офиса нет списка моделей: ${file}`);
  cached = parsed;
  cachedFile = file;
  return parsed;
}

function floors() {
  return officeConfig().floors.map((f) => ({ n: Number(f.n), name: String(f.name), who: String(f.who || '') }));
}

function floorNumbers() {
  return new Set(floors().map((f) => f.n));
}

function floorName(n) {
  const f = floors().find((x) => x.n === Number(n));
  return f ? f.name : `Этаж ${n}`;
}

/**
 * Этаж агента по правилам. agent — запись снимка или строка реестра
 * (нужны source, floor_hint/floorHint, machine, source_path/sourcePath, name).
 */
function assignFloor(agent) {
  const cfg = officeConfig();
  const known = floorNumbers();
  const hint = agent.floorHint !== undefined ? agent.floorHint : agent.floor_hint;
  if (Number.isInteger(hint) && known.has(hint)) return { floor: hint, confirmed: true, reason: 'метка floor в файле агента' };
  const sourcePath = `${agent.machine || ''}:${agent.sourcePath || agent.source_path || ''}`;
  const name = String(agent.name || '');
  for (const rule of cfg.floorRules || []) {
    if (!known.has(Number(rule.floor))) continue;
    if (rule.source && rule.source === agent.source) {
      const why = { builtin: 'встроенный агент Claude Code — всегда в холле', director: 'директор — всегда в холле', platform: 'агент платформы' }[rule.source] || `правило: источник ${rule.source}`;
      return { floor: Number(rule.floor), confirmed: true, reason: why };
    }
    if (rule.pathRegex && new RegExp(rule.pathRegex, 'i').test(sourcePath)) return { floor: Number(rule.floor), confirmed: true, reason: `правило по пути: ${rule.pathRegex}` };
    if (rule.nameRegex && new RegExp(rule.nameRegex, 'i').test(name)) return { floor: Number(rule.floor), confirmed: true, reason: `правило по имени: ${rule.nameRegex}` };
  }
  return { floor: Number(cfg.defaultFloor ?? 3), confirmed: false, reason: 'этаж не подтверждён: правила не сработали' };
}

/** Список мозгов и разрешение коротких имён (opus → полный идентификатор). */
function models() {
  const cfg = officeConfig();
  const pricing = require('../pricing');
  // тариф — только из общего справочника платформы (CD-4), в конфигурации офиса цен нет
  return cfg.models.map((m) => ({ id: String(m.id), label: String(m.label || m.id), hint: String(m.hint || ''), price: pricing.priceFor(String(m.id)) }));
}

function resolveModel(value) {
  const raw = String(value || '').trim();
  if (!raw || raw === 'inherit') return '';
  const cfg = officeConfig();
  if (cfg.aliases && cfg.aliases[raw]) return cfg.aliases[raw];
  return raw;
}

function knownModel(id) {
  return models().some((m) => m.id === id);
}

function defaultModel() {
  return String(officeConfig().defaultModel || models()[0].id);
}

function helpModel() {
  return String(officeConfig().helpModel || defaultModel());
}

function newAgentDays() {
  return Number(officeConfig().newAgentDays || 7);
}

function scanDefaults() {
  const s = officeConfig().scan || {};
  return { excludeDirs: Array.isArray(s.excludeDirs) ? s.excludeDirs : [], maxDepth: Number(s.maxDepth || 8) };
}

/** Для тестов: сбросить кэш конфигурации. */
function reset() { cached = null; cachedFile = ''; }

module.exports = { officeConfig, floors, floorName, floorNumbers, assignFloor, models, resolveModel, knownModel, defaultModel, helpModel, newAgentDays, scanDefaults, reset };
