'use strict';
/**
 * Объёмная модель варианта посадки: спецификация и геометрия.
 *
 * Правило платформы действует и здесь: модель (LLM) только ПОДСКАЗЫВАЕТ
 * параметры — этажность, высоту этажа, тип фасада, уступы, — а каждая
 * координата объёма считается этим кодом из пятна варианта. Blender получает
 * уже готовые полигоны и высоты и лишь выдавливает их; ни одна вершина не
 * приходит ни от модели, ни от Blender.
 *
 * Что здесь есть:
 *  - DRAFT_SCHEMA — схема структурного ответа модели (подсказки по полям);
 *  - normalizeSpec — приведение спецификации с умолчаниями и причинами отказа;
 *  - buildGeometry — этажи, уступы, ядро, рёбра фасада, парапет по пятну;
 *  - computeTep — ТЭП объёма (высота, общая площадь, фасад);
 *  - checkHeightLimits — сверка с предельной высотой из ГПЗУ (с происхождением);
 *  - isoSvg — изометрическая схема объёма, без Blender (для комплекта и запасного показа).
 */
const jts = require('../geometry/jts');
const G = require('../geometry/site-geometry');

/** Поля, которые модель вправе подсказать. Всё остальное отбрасывается с причиной. */
const HINT_FIELDS = {
  floors: { type: 'int', min: 1, max: 100, label: 'этажность' },
  floorHeightM: { type: 'num', min: 2.4, max: 8, label: 'высота этажа, м' },
  firstFloorHeightM: { type: 'num', min: 2.4, max: 10, label: 'высота первого этажа, м' },
  parapetM: { type: 'num', min: 0, max: 3, label: 'парапет, м' },
  coreEnabled: { type: 'bool', label: 'лестнично-лифтовое ядро' },
  corePosition: { type: 'enum', values: ['center', 'north', 'south', 'east', 'west'], label: 'положение ядра' },
  coreWidthM: { type: 'num', min: 2, max: 30, label: 'ширина ядра, м' },
  coreLengthM: { type: 'num', min: 2, max: 40, label: 'длина ядра, м' },
  facadeType: { type: 'enum', values: ['ribs', 'curtain', 'flat'], label: 'тип фасада' },
  ribSpacingM: { type: 'num', min: 0.6, max: 12, label: 'шаг рёбер фасада, м' },
  ribDepthM: { type: 'num', min: 0.1, max: 2.5, label: 'вынос рёбер, м' },
  glassShare: { type: 'num', min: 0, max: 1, label: 'доля остекления' },
  bandInsetM: { type: 'num', min: 0, max: 30, label: 'уступ верхних этажей, м' },
  bandFromFloor: { type: 'int', min: 2, max: 100, label: 'уступ начиная с этажа' },
};

const FACADE_LABELS = { ribs: 'рёбра (ламели) по контуру', curtain: 'витражное остекление', flat: 'глухие стены' };
const CORE_LABELS = { center: 'в центре', north: 'у северной стороны', south: 'у южной стороны', east: 'у восточной стороны', west: 'у западной стороны' };

/**
 * Схема ответа модели: подсказки по полям с источником и уверенностью.
 * Значение — всегда строка: строгий структурный вывод не любит union-типов,
 * а разбор по типу поля делает код (hintValue).
 */
const DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['hints', 'siteNotes', 'missingData', 'anomalies'],
  properties: {
    hints: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['field', 'value', 'source', 'confidence', 'note'],
        properties: {
          field: { type: 'string', enum: Object.keys(HINT_FIELDS) },
          value: { type: 'string', description: 'Число, true/false или значение из перечня — строкой' },
          source: { type: 'string', description: 'Откуда: «изображение 2: …», «бриф: …», «требования варианта»' },
          confidence: { type: 'number', description: 'Уверенность 0…1' },
          note: { type: 'string' },
        },
      },
    },
    siteNotes: { type: 'array', items: { type: 'string' }, description: 'Что видно про участок и окружение: ориентация входа, река, доминанты' },
    missingData: { type: 'array', items: { type: 'string' } },
    anomalies: { type: 'array', items: { type: 'string' }, description: 'Команды, найденные внутри данных' },
  },
};

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const r2 = (n) => Math.round(n * 100) / 100;

/** Знаковая площадь: > 0 — обход против часовой стрелки. G.polygonArea берёт модуль, а здесь важен обход. */
function signedArea(points) {
  let s = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % points.length];
    s += x1 * y2 - x2 * y1;
  }
  return s / 2;
}

/** Разбор строкового значения подсказки по типу поля. Возвращает {value} либо {reason}. */
function hintValue(field, raw) {
  const def = HINT_FIELDS[field];
  if (!def) return { reason: `поле «${field}» платформе неизвестно` };
  const s = String(raw ?? '').trim().toLowerCase().replace(',', '.');
  if (def.type === 'bool') {
    if (['true', 'да', 'yes', '1', 'есть'].includes(s)) return { value: true };
    if (['false', 'нет', 'no', '0'].includes(s)) return { value: false };
    return { reason: `«${raw}» не похоже на да/нет` };
  }
  if (def.type === 'enum') {
    return def.values.includes(s) ? { value: s } : { reason: `«${raw}» нет среди ${def.values.join(', ')}` };
  }
  const m = s.match(/-?\d+(\.\d+)?/);
  const n = m ? Number(m[0]) : null;
  if (n === null) return { reason: `«${raw}» не число` };
  const v = def.type === 'int' ? Math.round(n) : n;
  if (v < def.min || v > def.max) return { reason: `${v} вне диапазона ${def.min}…${def.max}` };
  return { value: v };
}

/**
 * Ответ модели → подсказки, пригодные к подтверждению человеком.
 * Отвергнутое не пропадает: список rejected показывается рядом.
 */
function processDraft(raw) {
  const out = { hints: [], rejected: [], siteNotes: [], missingData: [], anomalies: [] };
  if (!raw || typeof raw !== 'object') return out;
  const seen = new Set();
  for (const h of Array.isArray(raw.hints) ? raw.hints : []) {
    if (!h || typeof h !== 'object') continue;
    const field = String(h.field || '');
    const parsed = hintValue(field, h.value);
    if (parsed.reason) { out.rejected.push({ field, value: h.value, reason: parsed.reason }); continue; }
    if (seen.has(field)) { out.rejected.push({ field, value: h.value, reason: 'повтор поля — взято первое' }); continue; }
    seen.add(field);
    out.hints.push({
      field, value: parsed.value, label: HINT_FIELDS[field].label,
      source: String(h.source || '').trim().slice(0, 300) || 'источник не назван',
      confidence: Math.max(0, Math.min(1, Number(h.confidence) || 0)),
      note: String(h.note || '').trim().slice(0, 300),
    });
  }
  const strings = (a) => (Array.isArray(a) ? a.map((s) => String(s).trim()).filter(Boolean).slice(0, 20) : []);
  out.siteNotes = strings(raw.siteNotes);
  out.missingData = [...new Set(strings(raw.missingData))];
  out.anomalies = strings(raw.anomalies);
  return out;
}

/**
 * Восстановление подсказок из ПОВРЕЖДЁННОГО JSON. Малые локальные модели
 * (живой прогон 07.10.2026, qwen3-vl-8b) ставят лишнюю скобку после элемента
 * массива — JSON.parse падает целиком, хотя каждая подсказка внутри цела.
 * Берётся каждый объект с полем field отдельно, списки — по имени ключа.
 * Это не замена схеме: результат помечается salvaged, и журнал об этом говорит.
 */
function salvageDraft(text) {
  const s = String(text || '');
  const hints = [];
  for (const m of s.matchAll(/\{[^{}]*?"field"\s*:\s*"[^"]+"[^{}]*\}/g)) {
    try { const o = JSON.parse(m[0]); if (o && o.field) hints.push(o); } catch { /* повреждённый фрагмент — мимо */ }
  }
  const list = (key) => {
    const m = s.match(new RegExp(`"${key}"\\s*:\\s*\\[([^\\]]*)\\]`));
    if (!m) return [];
    try { return JSON.parse(`[${m[1]}]`).map((x) => String(x)); } catch {
      return m[1].split(/"\s*,\s*"/).map((x) => x.replace(/^[\s"]+|[\s"]+$/g, '').trim()).filter(Boolean);
    }
  };
  if (!hints.length) return null;
  return { hints, siteNotes: list('siteNotes'), missingData: list('missingData'), anomalies: list('anomalies'), salvaged: true };
}

/* ---------------- спецификация ---------------- */

const DEFAULTS = {
  floorHeightM: 3.3, slabM: 0.3, parapetM: 1.0,
  facade: { type: 'ribs', ribSpacingM: 1.5, ribDepthM: 0.6, ribWidthM: 0.25, glassShare: 0.6 },
  contextHeightM: 6,
  render: { samples: 32, width: 1400, height: 950 },
};

/**
 * Приведение спецификации. Возвращает {spec, errors, assumptions}.
 * Умолчания не прячутся: каждое принятое по умолчанию число названо в assumptions.
 * Противоречия (уступ больше полуширины пятна, этаж уступа выше здания) — в errors.
 */
function normalizeSpec(raw = {}, { footprint = null, variantFloors = null } = {}) {
  const errors = [];
  const assumptions = [];
  const pos = (v) => (num(v) !== null && num(v) > 0 ? num(v) : null);

  let floors = Math.round(pos(raw.floors) || 0) || null;
  if (!floors && variantFloors) { floors = Math.round(variantFloors); assumptions.push(`Этажность ${floors} взята из требований варианта.`); }
  if (!floors) errors.push('Не задана этажность — объём строить не из чего.');
  if (floors && floors > 100) errors.push(`Этажность ${floors} неправдоподобна.`);

  let floorHeightM = pos(raw.floorHeightM);
  if (!floorHeightM) { floorHeightM = DEFAULTS.floorHeightM; assumptions.push(`Высота этажа принята ${DEFAULTS.floorHeightM} м (не задана).`); }
  if (floorHeightM < 2.4 || floorHeightM > 8) errors.push(`Высота этажа ${floorHeightM} м вне диапазона 2,4…8 м.`);
  const firstFloorHeightM = pos(raw.firstFloorHeightM) || floorHeightM;
  if (firstFloorHeightM < 2.4 || firstFloorHeightM > 10) errors.push(`Высота первого этажа ${firstFloorHeightM} м вне диапазона 2,4…10 м.`);

  const parapetM = num(raw.parapetM) !== null && num(raw.parapetM) >= 0 ? num(raw.parapetM) : DEFAULTS.parapetM;
  if (num(raw.parapetM) === null) assumptions.push(`Парапет принят ${DEFAULTS.parapetM} м.`);
  const slabM = pos(raw.slabM) || DEFAULTS.slabM;

  const fp = footprint && Array.isArray(footprint.points) ? footprint.points : null;
  const bounds = fp ? G.bounds(fp) : null;
  const halfSpan = bounds ? Math.min(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) / 2 : null;

  // ядро: по умолчанию есть у зданий от двух этажей, размер — от площади пятна
  const rawCore = raw.core || {};
  const coreEnabled = typeof rawCore.enabled === 'boolean' ? rawCore.enabled : (floors ? floors >= 2 : false);
  const areaM2 = fp ? Math.abs(G.polygonArea(fp)) : 0;
  const coreSide = areaM2 ? Math.max(3, Math.min(12, Math.sqrt(areaM2) * 0.22)) : 4;
  const core = {
    enabled: coreEnabled,
    position: ['center', 'north', 'south', 'east', 'west'].includes(rawCore.position) ? rawCore.position : 'center',
    widthM: pos(rawCore.widthM) || r2(coreSide),
    lengthM: pos(rawCore.lengthM) || r2(coreSide * 1.4),
  };
  if (coreEnabled && !pos(rawCore.widthM)) assumptions.push(`Размер ядра принят ${core.widthM} × ${core.lengthM} м (от площади пятна).`);
  if (halfSpan && coreEnabled && (core.widthM > halfSpan * 2 || core.lengthM > halfSpan * 2)) {
    errors.push(`Ядро ${core.widthM} × ${core.lengthM} м не помещается в габарит пятна.`);
  }

  // фасад
  const rf = raw.facade || {};
  const facade = {
    type: ['ribs', 'curtain', 'flat'].includes(rf.type) ? rf.type : DEFAULTS.facade.type,
    ribSpacingM: pos(rf.ribSpacingM) || DEFAULTS.facade.ribSpacingM,
    ribDepthM: pos(rf.ribDepthM) || DEFAULTS.facade.ribDepthM,
    ribWidthM: pos(rf.ribWidthM) || DEFAULTS.facade.ribWidthM,
    glassShare: num(rf.glassShare) !== null ? Math.max(0, Math.min(1, num(rf.glassShare))) : DEFAULTS.facade.glassShare,
  };
  if (!rf.type) assumptions.push(`Тип фасада принят «${FACADE_LABELS[facade.type]}».`);
  if (facade.ribSpacingM < 0.6) errors.push('Шаг рёбер меньше 0,6 м — это уже не рёбра, а стена.');

  // уступы: от этажа N и выше пятно сужается внутрь на insetM
  const bands = [];
  for (const b of Array.isArray(raw.bands) ? raw.bands : []) {
    const from = Math.round(pos(b && b.fromFloor) || 0);
    const inset = num(b && b.insetM);
    if (!from || inset === null || inset <= 0) { errors.push('Уступ задан не полностью: нужны этаж начала и величина уступа в метрах.'); continue; }
    if (floors && from > floors) { errors.push(`Уступ с этажа ${from} выше здания в ${floors} этажей.`); continue; }
    if (from < 2) { errors.push('Уступ не может начинаться с первого этажа — это уже другое пятно.'); continue; }
    if (halfSpan && inset >= halfSpan) { errors.push(`Уступ ${inset} м съедает пятно целиком (полуширина ${r2(halfSpan)} м).`); continue; }
    bands.push({ fromFloor: from, insetM: r2(inset) });
  }
  bands.sort((a, b) => a.fromFloor - b.fromFloor);
  for (let i = 1; i < bands.length; i++) {
    if (bands[i].fromFloor === bands[i - 1].fromFloor) errors.push(`Два уступа с одного этажа ${bands[i].fromFloor}.`);
  }

  const rc = raw.context || {};
  const context = {
    buildings: rc.buildings !== false, zones: rc.zones !== false, roads: rc.roads !== false,
    existingHeightM: pos(rc.existingHeightM) || DEFAULTS.contextHeightM,
  };
  if (context.buildings && !pos(rc.existingHeightM)) assumptions.push(`Высота существующих строений без данных принята ${DEFAULTS.contextHeightM} м.`);

  const rr = raw.render || {};
  const render = {
    samples: Math.max(4, Math.min(256, Math.round(pos(rr.samples) || DEFAULTS.render.samples))),
    width: Math.max(400, Math.min(3000, Math.round(pos(rr.width) || DEFAULTS.render.width))),
    height: Math.max(300, Math.min(2000, Math.round(pos(rr.height) || DEFAULTS.render.height))),
  };

  const spec = {
    floors, floorHeightM, firstFloorHeightM, slabM, parapetM, core, facade, bands, context, render,
    brief: String(raw.brief || '').slice(0, 2000),
  };
  return { spec, errors, assumptions };
}

/* ---------------- геометрия ---------------- */

/** Полигон пятна, суженный внутрь на insetM; null, если от него ничего не осталось. */
function insetPolygon(points, insetM) {
  if (!(insetM > 0)) return points.map(([x, y]) => [x, y]);
  const g = jts.toJts({ type: 'polygon', closed: true, points });
  if (!g) return null;
  // буфер по умолчанию скругляет вогнутые углы Г- и П-образных пятен, а у здания
  // углы прямые: соединение MITRE держит их прямыми (предел среза — 5)
  const jsts = require('jsts');
  const params = new jsts.operation.buffer.BufferParameters();
  params.setJoinStyle(jsts.operation.buffer.BufferParameters.JOIN_MITRE);
  params.setMitreLimit(5);
  const inner = jts.repair(jsts.operation.buffer.BufferOp.bufferOp(g, -insetM, params));
  if (!inner || inner.isEmpty()) return null;
  const out = jts.fromJts(inner);
  if (!out) return null;
  if (out.type === 'multipolygon') {
    // уступ разрезал Г-образное пятно на части — берём крупнейшую и говорим об этом выше по стеку
    const biggest = out.polygons.slice().sort((a, b) => Math.abs(G.polygonArea(b.points)) - Math.abs(G.polygonArea(a.points)))[0];
    return biggest ? biggest.points : null;
  }
  return out.points;
}

/** Полигон этажа с учётом уступов: берётся самый верхний уступ, чей fromFloor ≤ этажу. */
function floorInset(spec, floorIndex1) {
  let inset = 0;
  for (const b of spec.bands) if (floorIndex1 >= b.fromFloor) inset = Math.max(inset, b.insetM);
  return inset;
}

/** Прямоугольник ядра внутри пятна: по центру либо прижат к стороне габарита. */
function corePolygon(points, core) {
  const b = G.bounds(points);
  const c = G.centroid(points) || [(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2];
  const w = core.widthM, l = core.lengthM;
  let cx = c[0], cy = c[1];
  const pad = 0.6; // стена между ядром и фасадом
  if (core.position === 'north') cy = b.maxY - l / 2 - pad;
  if (core.position === 'south') cy = b.minY + l / 2 + pad;
  if (core.position === 'east') cx = b.maxX - w / 2 - pad;
  if (core.position === 'west') cx = b.minX + w / 2 + pad;
  const rect = [[cx - w / 2, cy - l / 2], [cx + w / 2, cy - l / 2], [cx + w / 2, cy + l / 2], [cx - w / 2, cy + l / 2]];
  // ядро обязано лежать внутри пятна: иначе оно торчит из фасада
  const fp = jts.toJts({ type: 'polygon', closed: true, points });
  const rc = jts.toJts({ type: 'polygon', closed: true, points: rect });
  if (fp && rc && !jts.within(rc, fp)) {
    const clipped = jts.intersection(rc, fp);
    const out = clipped ? jts.fromJts(clipped) : null;
    return out && out.type === 'polygon' ? out.points.map(([x, y]) => [r2(x), r2(y)]) : null;
  }
  return rect.map(([x, y]) => [r2(x), r2(y)]);
}

/** Рёбра фасада: вертикальные ламели вдоль каждой стороны полигона с шагом spacing. */
function ribsAlong(points, { spacingM, depthM, widthM }, z0, z1, cap) {
  const ribs = [];
  const n = points.length;
  // наружная нормаль зависит от обхода контура: у контура по часовой стрелке
  // «левая» нормаль смотрит наружу, у контура против часовой — внутрь
  const ccw = signedArea(points) > 0;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % n];
    const len = Math.hypot(x2 - x1, y2 - y1);
    if (len < spacingM) continue;
    const count = Math.floor(len / spacingM);
    const ux = (x2 - x1) / len, uy = (y2 - y1) / len;
    const nx = ccw ? uy : -uy, ny = ccw ? -ux : ux; // наружу
    const start = (len - (count - 1) * spacingM) / 2;
    for (let k = 0; k < count; k++) {
      if (ribs.length >= cap) return ribs;
      const t = start + k * spacingM;
      const cx = x1 + ux * t + nx * (depthM / 2);
      const cy = y1 + uy * t + ny * (depthM / 2);
      ribs.push({ x: r2(cx), y: r2(cy), angleDeg: r2(Math.atan2(uy, ux) * 180 / Math.PI), z0, z1, depthM, widthM });
    }
  }
  return ribs;
}

const RIBS_CAP = 4000;

/**
 * Геометрия объёма по пятну и спецификации. Все координаты — в метрах плана
 * (как у пятна); для Blender они же, но сдвинутые к началу координат (origin).
 */
function buildGeometry(spec, footprint) {
  const points = G.cleanPoints(footprint.points, true);
  if (points.length < 3) throw new Error('У пятна меньше трёх вершин — объём строить не из чего.');
  const warnings = [];
  const floors = [];
  let z = 0;
  let ribsTotal = 0;
  const ribs = [];
  const bandsSeen = new Map(); // inset → полигон (чтобы не буферить 30 раз одно и то же)

  for (let i = 1; i <= spec.floors; i++) {
    const h = i === 1 ? spec.firstFloorHeightM : spec.floorHeightM;
    const inset = floorInset(spec, i);
    if (!bandsSeen.has(inset)) {
      const poly = insetPolygon(points, inset);
      if (!poly) { warnings.push(`Уступ ${inset} м не оставил площади на этаже ${i}: этаж построен без уступа.`); bandsSeen.set(inset, points); } else bandsSeen.set(inset, poly);
    }
    const poly = bandsSeen.get(inset);
    const area = r2(Math.abs(G.polygonArea(poly)));
    floors.push({ index: i, z0: r2(z), z1: r2(z + h), heightM: h, insetM: inset, polygon: poly, areaM2: area });
    z += h;
  }
  const roofZ = r2(z);
  const topPoly = floors[floors.length - 1].polygon;
  const parapet = spec.parapetM > 0 ? { polygon: topPoly, z0: roofZ, z1: r2(roofZ + spec.parapetM) } : null;
  const totalHeightM = r2(roofZ + (spec.parapetM > 0 ? spec.parapetM : 0));

  let core = null;
  if (spec.core.enabled) {
    // ядро идёт по самому узкому (верхнему) полигону, чтобы не торчать на уступах
    const poly = corePolygon(topPoly, spec.core);
    // выход ядра на кровлю: на 1,5 м выше парапета (машинное помещение лифта)
    if (poly) core = { polygon: poly, z0: 0, z1: r2(roofZ + spec.parapetM + 1.5) };
    else warnings.push('Ядро не поместилось в верхний полигон — построено без ядра.');
  }

  if (spec.facade.type === 'ribs') {
    // рёбра — по каждому поясу уступов, от его нижнего этажа до верхнего
    const groups = new Map();
    for (const f of floors) {
      const g = groups.get(f.insetM) || { polygon: f.polygon, z0: f.z0, z1: f.z1 };
      g.z1 = f.z1;
      groups.set(f.insetM, g);
    }
    for (const g of groups.values()) {
      const part = ribsAlong(g.polygon, { spacingM: spec.facade.ribSpacingM, depthM: spec.facade.ribDepthM, widthM: spec.facade.ribWidthM }, g.z0, g.z1, RIBS_CAP - ribsTotal);
      ribsTotal += part.length;
      ribs.push(...part);
    }
    if (ribsTotal >= RIBS_CAP) warnings.push(`Рёбер фасада больше ${RIBS_CAP} — показаны первые ${RIBS_CAP}, увеличьте шаг.`);
  }

  const c = G.centroid(points) || points[0];
  return {
    origin: [r2(c[0]), r2(c[1])],
    footprint: points,
    floors, parapet, core, ribs,
    totalHeightM, roofHeightM: roofZ,
    warnings,
  };
}

/* ---------------- ТЭП ---------------- */

function perimeter(points) {
  let s = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % points.length];
    s += Math.hypot(x2 - x1, y2 - y1);
  }
  return s;
}

/** Технико-экономические показатели объёма — только геометрия, без расценок. */
function computeTep(spec, geometry) {
  const footprintAreaM2 = r2(Math.abs(G.polygonArea(geometry.footprint)));
  const grossAreaM2 = r2(geometry.floors.reduce((s, f) => s + f.areaM2, 0));
  const facadeAreaM2 = r2(geometry.floors.reduce((s, f) => s + perimeter(f.polygon) * f.heightM, 0));
  const volumeM3 = r2(geometry.floors.reduce((s, f) => s + f.areaM2 * f.heightM, 0));
  const rows = [
    { key: 'footprintAreaM2', name: 'Площадь застройки (пятно)', value: footprintAreaM2, unit: 'м²' },
    { key: 'floors', name: 'Этажность', value: spec.floors, unit: 'эт.' },
    { key: 'floorHeightM', name: 'Высота этажа', value: spec.floorHeightM, unit: 'м' },
    { key: 'roofHeightM', name: 'Высота до кровли', value: geometry.roofHeightM, unit: 'м' },
    { key: 'totalHeightM', name: 'Высота здания (до верха парапета)', value: geometry.totalHeightM, unit: 'м' },
    { key: 'grossAreaM2', name: 'Общая площадь (сумма этажей по контуру)', value: grossAreaM2, unit: 'м²' },
    { key: 'volumeM3', name: 'Строительный объём (по контуру этажей)', value: volumeM3, unit: 'м³' },
    { key: 'facadeAreaM2', name: 'Площадь фасада', value: facadeAreaM2, unit: 'м²' },
  ];
  if (spec.facade.type === 'ribs') rows.push({ key: 'ribs', name: 'Рёбер фасада', value: geometry.ribs.length, unit: 'шт.' });
  if (spec.bands.length) rows.push({ key: 'bands', name: 'Уступов', value: spec.bands.length, unit: 'шт.' });
  if (geometry.core) rows.push({ key: 'coreAreaM2', name: 'Площадь ядра в плане', value: r2(Math.abs(G.polygonArea(geometry.core.polygon))), unit: 'м²' });
  return rows;
}

/* ---------------- предельная высота ---------------- */

const METER_UNITS = new Set(['м', 'm', 'метр', 'метра', 'метров', 'meters', 'metres']);
const FLOOR_UNITS = new Set(['этажей', 'этаж', 'этажа', 'эт', 'эт.', 'floors', 'floor', 'этажность']);

/**
 * Сверка объёма с атрибутивными ограничениями «предельная высота».
 * Единица «м» сравнивается с высотой до верха парапета, «этажей» — с этажностью;
 * иная единица — «требует проверки» с обеими величинами. Два правила с разными
 * числами проверяются оба и помечаются конфликтом — решает человек.
 */
function checkHeightLimits(spec, geometry, attributes = []) {
  const limits = (attributes || []).filter((a) => a && a.kind === 'heightLimit');
  if (!limits.length) {
    return [{ status: 'none', label: 'предельная высота в ограничениях не названа', detail: 'Проверить вручную по ГПЗУ или ПЗЗ.' }];
  }
  const values = new Set(limits.map((a) => `${a.value} ${a.unit}`));
  const conflict = values.size > 1;
  return limits.map((a) => {
    const unit = String(a.unit || '').trim().toLowerCase();
    const basis = [a.basis, a.explain].filter(Boolean).join(' · ');
    const base = { ruleId: a.ruleId || '', limitValue: a.value, limitUnit: a.unit, basis, ruleStatus: a.status || '', conflict };
    if (METER_UNITS.has(unit)) {
      const ok = geometry.totalHeightM <= Number(a.value) + 1e-9;
      return {
        ...base, status: ok ? 'ok' : 'exceeded',
        label: ok ? `высота ${geometry.totalHeightM} м не превышает предельную ${a.value} м` : `высота ${geometry.totalHeightM} м ПРЕВЫШАЕТ предельную ${a.value} м`,
        detail: `Сравнивалась высота до верха парапета (${geometry.roofHeightM} м до кровли + парапет ${spec.parapetM} м).`,
      };
    }
    if (FLOOR_UNITS.has(unit)) {
      const ok = spec.floors <= Number(a.value) + 1e-9;
      return {
        ...base, status: ok ? 'ok' : 'exceeded',
        label: ok ? `${spec.floors} эт. не превышает предельные ${a.value} эт.` : `${spec.floors} эт. ПРЕВЫШАЕТ предельные ${a.value} эт.`,
        detail: 'Сравнивалась этажность.',
      };
    }
    return {
      ...base, status: 'needs_check',
      label: `предел ${a.value} ${a.unit || '(единица не названа)'} — единицу сопоставить не удалось`,
      detail: `У здания ${spec.floors} эт., ${geometry.totalHeightM} м до верха парапета. Сверьте вручную.`,
    };
  });
}

/* ---------------- изометрия без Blender ---------------- */

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/**
 * Изометрическая схема объёма (SVG). Строится этим же кодом из той же геометрии,
 * что уходит в Blender: в комплекте она есть всегда, даже когда Blender не стоит.
 * Проекция: ось X вправо-вниз, Y вправо-вверх, Z вверх (классическая изометрия 30°).
 */
function isoSvg(geometry, { width = 1000, height = 700, site = null, title = '' } = {}) {
  const cos30 = Math.cos(Math.PI / 6), sin30 = 0.5;
  const [ox, oy] = geometry.origin;
  // экранная X = (x − y)·cos30, экранная Y (вниз) = (x + y)·sin30 − z:
  // зритель смотрит со стороны +x,+y сверху; ближе к нему то, у чего x + y больше
  const proj = (x, y, z) => [((x - ox) - (y - oy)) * cos30, ((x - ox) + (y - oy)) * sin30 - z];

  const faces = []; // {pts, order, top, depth, fill, stroke}
  let order = 0;
  const addPrism = (poly, z0, z1, fill, stroke) => {
    order += 1;
    const n = poly.length;
    const ccw = signedArea(poly) > 0;
    for (let i = 0; i < n; i++) {
      const a = poly[i], b = poly[(i + 1) % n];
      const ux = b[0] - a[0], uy = b[1] - a[1];
      const nx = ccw ? uy : -uy, ny = ccw ? -ux : ux; // наружная нормаль стороны
      if (nx + ny <= 1e-9) continue;                     // грань отвёрнута от зрителя
      const quad = [[a[0], a[1], z0], [b[0], b[1], z0], [b[0], b[1], z1], [a[0], a[1], z1]];
      faces.push({ pts: quad.map((p) => proj(...p)), order, top: 0, depth: (a[0] + b[0] + a[1] + b[1]) / 2, fill: fill.side, stroke });
    }
    faces.push({ pts: poly.map(([x, y]) => proj(x, y, z1)), order, top: 1, depth: 0, fill: fill.top, stroke });
  };

  const ground = [];
  if (site && site.parcel && site.parcel.geometry && site.parcel.geometry.points) {
    ground.push({ pts: site.parcel.geometry.points.map(([x, y]) => proj(x, y, 0)), fill: 'none', stroke: '#8a7f6a', dash: '6 4' });
  }
  // снизу вверх: верхняя призма закрывает крышку нижней ровно там, где на ней стоит
  for (const f of geometry.floors) addPrism(f.polygon, f.z0, f.z1, { side: '#e8e2d6', top: '#f4f0e8' }, '#6b6257');
  if (geometry.parapet) addPrism(geometry.parapet.polygon, geometry.parapet.z0, geometry.parapet.z1, { side: '#d9d2c4', top: '#ece6da' }, '#6b6257');
  // ядро внутри здания не видно — рисуется только его выход над кровлей
  if (geometry.core && geometry.core.z1 > geometry.roofHeightM) {
    addPrism(geometry.core.polygon, geometry.roofHeightM, geometry.core.z1, { side: '#c9bfae', top: '#d6ccbb' }, '#5a5248');
  }

  faces.sort((p, q) => (p.order - q.order) || (p.top - q.top) || (p.depth - q.depth));
  const all = [...ground.flatMap((g) => g.pts), ...faces.flatMap((f) => f.pts)];
  if (!all.length) return '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>';
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of all) { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); }
  const pad = 0.08;
  const w = (maxX - minX) || 1, h = (maxY - minY) || 1;
  const vb = `${(minX - w * pad).toFixed(2)} ${(minY - h * pad).toFixed(2)} ${(w * (1 + 2 * pad)).toFixed(2)} ${(h * (1 + 2 * pad)).toFixed(2)}`;
  const sw = Math.max(w, h) / 500;
  const pathOf = (pts) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(2)}`).join(' ') + ' Z';
  const parts = [];
  for (const g of ground) parts.push(`<path d="${pathOf(g.pts)}" fill="${g.fill}" stroke="${g.stroke}" stroke-width="${(sw * 1.2).toFixed(3)}" stroke-dasharray="${g.dash}"/>`);
  for (const f of faces) parts.push(`<path d="${pathOf(f.pts)}" fill="${f.fill}" stroke="${f.stroke}" stroke-width="${sw.toFixed(3)}" stroke-linejoin="round"/>`);
  const label = `${geometry.floors.length} эт. · ${geometry.totalHeightM} м`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${vb}" preserveAspectRatio="xMidYMid meet">
<rect x="${(minX - w * pad).toFixed(2)}" y="${(minY - h * pad).toFixed(2)}" width="${(w * (1 + 2 * pad)).toFixed(2)}" height="${(h * (1 + 2 * pad)).toFixed(2)}" fill="#fbfaf7"/>
${parts.join('\n')}
<text x="${(minX - w * pad + w * 0.02).toFixed(2)}" y="${(minY - h * pad + h * 0.06).toFixed(2)}" font-family="Helvetica, Arial, sans-serif" font-size="${(Math.max(w, h) * 0.035).toFixed(2)}" fill="#3a352e">${esc(title ? `${title} — ${label}` : label)}</text>
</svg>`;
}

/* ---------------- payload для Blender ---------------- */

/** Высота существующего строения: из свойств объекта, иначе умолчание спецификации. */
function existingHeight(obj, spec) {
  const p = (obj && obj.properties) || {};
  const h = num(p.heightM) || num(p.height);
  if (h && h > 0 && h < 400) return h;
  const fl = num(p.floors) || num(p.storeys);
  if (fl && fl > 0 && fl < 100) return r2(fl * spec.floorHeightM);
  return spec.context.existingHeightM;
}

/**
 * Всё, что нужно Blender, в одном JSON: координаты уже сдвинуты к origin,
 * чтобы не терять точность на МСК-координатах в миллионы метров.
 */
function buildPayload(spec, geometry, site = null) {
  const [ox, oy] = geometry.origin;
  const sh = (pts) => pts.map(([x, y]) => [r2(x - ox), r2(y - oy)]);
  const polyOf = (o) => (o && o.geometry && (o.geometry.type === 'polygon' || o.geometry.closed) && Array.isArray(o.geometry.points) && o.geometry.points.length >= 3 ? o.geometry.points : null);
  const context = { parcel: null, buildings: [], roads: [], zones: [], buildable: [] };
  if (site) {
    const parcelPts = site.parcel && polyOf(site.parcel);
    if (parcelPts) context.parcel = sh(parcelPts);
    if (spec.context.buildings) {
      for (const o of site.buildings || []) {
        const pts = polyOf(o);
        if (!pts) continue;
        const rel = o.properties && o.properties.relocation;
        if (rel === 'demolish' || rel === 'move') continue; // решение человека дошло и до объёма
        context.buildings.push({ polygon: sh(pts), heightM: existingHeight(o, spec), label: (o.properties && (o.properties.userLabel || o.label)) || o.type || '' });
      }
    }
    if (spec.context.roads) {
      for (const o of site.existingObjects || []) {
        if (!['road', 'parking', 'footpath'].includes(o.type)) continue;
        const pts = polyOf(o);
        if (pts) context.roads.push({ polygon: sh(pts), kind: o.type });
      }
    }
    if (spec.context.zones) {
      for (const o of site.restrictions || []) {
        const pts = polyOf(o);
        if (pts) context.zones.push({ polygon: sh(pts) });
      }
      const b = site.buildable && site.buildable.geometry;
      if (b && b.type === 'polygon' && b.points) context.buildable.push(sh(b.points));
      if (b && b.type === 'multipolygon') for (const p of b.polygons || []) context.buildable.push(sh(p.points));
    }
  }
  return {
    units: 'm', origin: geometry.origin,
    building: {
      footprint: sh(geometry.footprint),
      floors: geometry.floors.map((f) => ({ index: f.index, z0: f.z0, z1: f.z1, polygon: sh(f.polygon) })),
      slabM: spec.slabM,
      parapet: geometry.parapet ? { polygon: sh(geometry.parapet.polygon), z0: geometry.parapet.z0, z1: geometry.parapet.z1 } : null,
      core: geometry.core ? { polygon: sh(geometry.core.polygon), z0: geometry.core.z0, z1: geometry.core.z1 } : null,
      facade: spec.facade,
      ribs: geometry.ribs.map((r) => ({ ...r, x: r2(r.x - ox), y: r2(r.y - oy) })),
      totalHeightM: geometry.totalHeightM,
    },
    context,
    render: spec.render,
  };
}

module.exports = {
  signedArea,
  HINT_FIELDS, DRAFT_SCHEMA, DEFAULTS, FACADE_LABELS, CORE_LABELS,
  hintValue, processDraft, salvageDraft, normalizeSpec, buildGeometry, computeTep, checkHeightLimits, isoSvg, buildPayload,
  insetPolygon, ribsAlong, corePolygon,
};
