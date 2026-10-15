'use strict';
/**
 * Подъезд к пятну застройки (критерий «Лучший подъезд», ТЗ, п. 44).
 *
 * Вопрос один: доедет ли пожарная машина от въезда на участок до здания.
 * Считается геометрией, без модели: от того, что остаётся на площадке после
 * мероприятий варианта, отнимаются препятствия (здания, сооружения, водные
 * объекты, ограждения), остаток сужается на половину ширины проезда — и если
 * одна связная полоса такой ширины соединяет въезд с пятном, подъезд есть.
 *
 * Ширина полосы — по СП 4.13130.2013, п. 8.6: 3,5 м для зданий высотой до 13 м,
 * 4,2 м до 46 м, 6 м выше. Высота здания платформе неизвестна, поэтому она
 * принимается по этажности; принятое допущение записывается в результат.
 *
 * Что проверка НЕ делает, и об этом сказано прямо в карточке:
 * - зоны ограничений проезду не мешают — охранная зона ЛЭП, СЗЗ и отступ от
 *   границы запрещают строить, а не ездить; проезд через них допустим;
 * - расстояние от края проезда до стены (п. 8.8) и подъезд с двух сторон для
 *   широких корпусов (п. 8.1) не проверяются — это следующий шаг;
 * - рельеф, газоны и деревья препятствиями не считаются: по топосъёмке не
 *   отличить откос от горизонтали, а газон проезду не помеха.
 *
 * Въезд ищется по дорогам и проездам чертежа: место, где дорога пересекает
 * границу участка. Если дорог на плане нет, въездом считается любая точка
 * границы, не перекрытая ограждением, — и это тоже записывается в результат,
 * чтобы человек знал, что въезд не найден, а принят.
 */
const jts = require('./jts');

const BASIS = 'СП 4.13130.2013, п. 8.6';

/** Ширина проезда пожарной техники по высоте здания; высота — по этажности. */
function laneWidthM(floors) {
  const f = Math.max(1, Math.round(Number(floors) || 1));
  if (f <= 3) return { widthM: 3.5, heightNote: 'высота здания принята до 13 м (до 3 этажей)' };
  if (f <= 11) return { widthM: 4.2, heightNote: 'высота здания принята от 13 до 46 м (4–11 этажей)' };
  return { widthM: 6, heightNote: 'высота здания принята выше 46 м (12 этажей и больше)' };
}

/** Типы объектов, через которые не проехать. */
const OBSTACLE_TYPES = new Set(['building', 'structure', 'water', 'fence']);
/** Толщина линейного препятствия (стена по линии, забор, канава) при расчёте. */
const LINEAR_OBSTACLE_HALF_M = 0.25;
/** Полоса вдоль дороги, которой она должна дотянуться до границы участка. */
const ROAD_REACH_M = 1.0;
/** Щепки такой площади полосой проезда не являются. */
const MIN_CORRIDOR_AREA_M2 = 0.5;
/** Самая узкая полоса, о которой стоит сообщать, когда нормативной нет. */
const FALLBACK_WIDTH_M = 2.5;

function decidedGone(obj) {
  const d = obj && obj.properties && obj.properties.relocation;
  return d === 'demolish' || d === 'move';
}

function objectsOf(site) {
  const out = [];
  for (const key of ['buildings', 'existingObjects', 'utilities']) {
    for (const o of site[key] || []) out.push(o);
  }
  return out;
}

function toObstacle(obj) {
  const g = jts.toJts(obj.geometry);
  if (!g) return null;
  if (obj.geometry.type === 'polygon' || obj.geometry.type === 'multipolygon') return g;
  // линия на чертеже — это стена, забор или бровка канавы: ширину ей даёт расчёт
  return g.buffer(LINEAR_OBSTACLE_HALF_M);
}

/**
 * Въезды: где дороги и проезды чертежа пересекают границу участка.
 * @returns {Array<{x:number,y:number,source:string,label:string}>}
 */
function findEntries(site, parcelJts) {
  const ring = parcelJts.getBoundary();
  const entries = [];
  for (const o of objectsOf(site)) {
    if (o.type !== 'road') continue;
    const g = jts.toJts(o.geometry);
    if (!g) continue;
    const reach = g.buffer(ROAD_REACH_M);
    if (!reach.intersects(ring)) continue;
    const hit = reach.intersection(ring);
    for (let i = 0; i < hit.getNumGeometries(); i++) {
      const part = hit.getGeometryN(i);
      if (part.isEmpty()) continue;
      const c = part.getCentroid();
      entries.push({
        x: Math.round(c.getX() * 100) / 100,
        y: Math.round(c.getY() * 100) / 100,
        source: 'road',
        objectId: o.id,
        label: `дорога «${(o.provenance && o.provenance.sourceLayer) || 'без слоя'}»`,
      });
    }
  }
  // две бровки одного проезда дают два въезда в метре друг от друга — это один въезд
  const merged = [];
  for (const e of entries) {
    if (merged.some((m) => Math.hypot(m.x - e.x, m.y - e.y) < 6)) continue;
    merged.push(e);
  }
  return merged;
}

/**
 * Подготовка общей части расчёта: препятствия, въезды и суженная территория.
 * Делается один раз на запуск — кандидатов сотни, а площадка одна.
 *
 * @param {object} site      SiteGeometry
 * @param {object} [opts]
 * @param {number} [opts.floors]  этажность здания — от неё ширина проезда
 * @param {number} [opts.widthM]  ширина проезда, если задана явно
 * @param {Set<string>} [opts.ignoreIds] объекты, которых на площадке не будет
 */
function prepare(site, { floors = 1, widthM = null, ignoreIds = new Set() } = {}) {
  const lane = laneWidthM(floors);
  const width = Number.isFinite(widthM) && widthM > 0 ? widthM : lane.widthM;
  const base = { widthM: width, basis: BASIS, heightNote: Number.isFinite(widthM) && widthM > 0 ? '' : lane.heightNote };

  const parcelJts = site && site.parcel ? jts.toJts(site.parcel.geometry) : null;
  if (!parcelJts || !(parcelJts.getArea() > 0)) {
    return { ...base, ok: false, parcel: null, reason: 'Границы участка не определены — въезд и проезд считать не от чего.' };
  }

  const entries = findEntries(site, parcelJts);
  const entryMode = entries.length ? 'road' : 'boundary';
  const entryGap = entries.length
    ? jts.union(entries.map((e) => parcelJts.getFactory().createPoint(new (require('jsts').geom.Coordinate)(e.x, e.y)).buffer(width)))
    : null;

  const obstacles = [];
  const obstacleLabels = [];
  for (const o of objectsOf(site)) {
    if (!OBSTACLE_TYPES.has(o.type)) continue;
    if (ignoreIds.has(o.id) || decidedGone(o)) continue;
    let g = toObstacle(o);
    if (!g || g.isEmpty()) continue;
    // ворота на плане не рисуют: там, где дорога входит на участок, ограждение проезду не мешает
    if (o.type === 'fence' && entryGap) {
      g = g.difference(entryGap);
      if (g.isEmpty()) continue;
    }
    obstacles.push(g);
    obstacleLabels.push(`${o.type}:${(o.provenance && o.provenance.sourceLayer) || ''}`);
  }

  const blocked = jts.union(obstacles);
  const free = blocked ? jts.difference(parcelJts, blocked) : parcelJts;
  const erodedByWidth = new Map();
  const eroded = (w) => {
    if (!erodedByWidth.has(w)) {
      const e = free ? jts.repair(free.buffer(-w / 2)) : null;
      erodedByWidth.set(w, e && !e.isEmpty() ? e : null);
    }
    return erodedByWidth.get(w);
  };

  return {
    ...base,
    ok: true,
    parcel: parcelJts,
    ring: parcelJts.getBoundary(),
    entries,
    entryMode,
    obstacleCount: obstacles.length,
    obstacleLabels,
    free,
    eroded,
  };
}

function entryRegion(prep, entry, width) {
  const C = require('jsts').geom.Coordinate;
  return prep.parcel.getFactory().createPoint(new C(entry.x, entry.y)).buffer(width / 2 + 0.1);
}

/** Есть ли при ширине `width` полоса от какого-нибудь въезда до пятна. */
function corridorAt(prep, fpJts, width) {
  const base = prep.eroded(width);
  if (!base) return { ok: false, why: 'territory' };
  const passable = jts.difference(base, fpJts.buffer(width / 2));
  if (!passable) return { ok: false, why: 'territory' };
  const target = fpJts.buffer(width / 2 + 0.05);
  const regions = prep.entryMode === 'road'
    ? prep.entries.map((e) => ({ entry: e, region: entryRegion(prep, e, width) }))
    : [{ entry: null, region: prep.ring.buffer(width / 2 + 0.1) }];

  let touchesTarget = false;
  let touchesEntry = false;
  for (let i = 0; i < passable.getNumGeometries(); i++) {
    const comp = passable.getGeometryN(i);
    if (!(comp.getArea() >= MIN_CORRIDOR_AREA_M2)) continue;
    const toTarget = comp.intersects(target);
    const hits = regions.filter((r) => comp.intersects(r.region));
    touchesTarget = touchesTarget || toTarget;
    touchesEntry = touchesEntry || hits.length > 0;
    if (toTarget && hits.length) {
      // из нескольких въездов называется ближайший к пятну
      let best = hits[0]; let bestD = Infinity;
      for (const h of hits) {
        const d = h.entry ? entryRegion(prep, h.entry, width).distance(fpJts) : prep.ring.distance(fpJts);
        if (d < bestD) { bestD = d; best = h; }
      }
      return { ok: true, entry: best.entry, distanceM: Math.round(bestD * 10) / 10, corridorAreaM2: Math.round(comp.getArea()) };
    }
  }
  // порядок диагноза: нет полосы у въезда → нет полосы у пятна → полосы есть, но разные
  if (!touchesEntry) return { ok: false, why: 'entry' };
  if (!touchesTarget) return { ok: false, why: 'target' };
  return { ok: false, why: 'disconnected' };
}

/**
 * Подъезд к одному пятну.
 * @param {object} prep      результат prepare()
 * @param {object} footprint геометрия пятна {type:'polygon', points}
 */
function check(prep, footprint) {
  const width = prep.widthM;
  const common = { widthM: width, basis: prep.basis, method: 'computed' };
  const assumption = [prep.heightNote, 'зоны ограничений проезду не мешают'].filter(Boolean).join('; ');
  if (!prep.ok) {
    return { ...common, ok: null, label: 'подъезд не проверялся', reason: prep.reason, note: assumption, entry: null, distanceM: null };
  }
  const fpJts = jts.toJts(footprint);
  if (!fpJts || !(fpJts.getArea() > 0)) {
    return { ...common, ok: null, label: 'подъезд не проверялся', reason: 'Пятно вырождено.', note: assumption, entry: null, distanceM: null };
  }

  const entryNote = prep.entryMode === 'road'
    ? `въезд — по дороге, пересекающей границу участка (${prep.entries.length === 1 ? 'один въезд' : `въездов: ${prep.entries.length}`})`
    : 'дорог и проездов на плане нет: въездом принята любая точка границы, не перекрытая ограждением';
  const note = [entryNote, assumption].join('; ');

  const res = corridorAt(prep, fpJts, width);
  if (res.ok) {
    const entry = res.entry
      ? { x: res.entry.x, y: res.entry.y, source: 'road', label: res.entry.label }
      : { x: null, y: null, source: 'boundary', label: 'граница участка' };
    return {
      ...common,
      ok: true,
      label: 'подъезд есть',
      entry,
      entryMode: prep.entryMode,
      distanceM: res.distanceM,
      corridorAreaM2: res.corridorAreaM2,
      note,
    };
  }

  // полоса нормативной ширины не проходит — сказать, что именно мешает,
  // и есть ли хотя бы узкий проход, который человек сможет оценить сам
  let reason;
  if (res.why === 'entry') {
    reason = prep.entryMode === 'road'
      ? `От въезда не отходит полоса шириной ${fmt(width)} м: въезд зажат препятствиями.`
      : 'Вдоль всей границы участка стоят препятствия (ограждение, строения): заехать негде.';
  } else if (res.why === 'target') {
    reason = `Вокруг пятна не остаётся полосы шириной ${fmt(width)} м: пятно вплотную к препятствиям или к границе участка.`;
  } else if (res.why === 'territory') {
    reason = `После вычета препятствий на участке не остаётся полосы шириной ${fmt(width)} м.`;
  } else {
    reason = `Полоса шириной ${fmt(width)} м от въезда до пятна не проходит: между ними препятствия.`;
  }
  const narrow = width > FALLBACK_WIDTH_M ? corridorAt(prep, fpJts, FALLBACK_WIDTH_M) : { ok: false };
  const narrowNote = narrow.ok
    ? ` Есть лишь проход шириной до ${fmt(FALLBACK_WIDTH_M)} м — для пожарной техники этого недостаточно.`
    : '';
  return {
    ...common,
    ok: false,
    label: 'подъезда нет',
    entry: null,
    entryMode: prep.entryMode,
    distanceM: null,
    narrowWidthM: narrow.ok ? FALLBACK_WIDTH_M : null,
    reason: reason + narrowNote,
    note,
  };
}

function fmt(n) {
  return String(n).replace('.', ',');
}

module.exports = { prepare, check, laneWidthM, findEntries, BASIS, OBSTACLE_TYPES };
