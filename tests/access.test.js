'use strict';
/*
 * Подъезд пожарной техники к пятну (geometry/access.js, критерий «Лучший подъезд»).
 *
 * Площадки собираются DXF-ом через writeDxf — тем же путём, что и настоящий
 * чертёж: слой → тип объекта → препятствие. Координаты в метрах.
 */
process.env.DATA_DIR = require('path').join(require('os').tmpdir(), `pilot1-access-${process.pid}`);
const { test } = require('node:test');
const assert = require('node:assert');
const cadGeom = require('../server/services/geometry/cad-geometry');
const G = require('../server/services/geometry/site-geometry');
const A = require('../server/services/geometry/access');
const P = require('../server/services/geometry/placement-engine');
const V = require('../server/services/geometry/variants');
const { writeDxf } = require('../server/services/dxf');

const parcel = { layer: 'Границы ЗУ', closed: true, points: [[0, 0], [100, 0], [100, 60], [0, 60]] };
/** Дорога подходит к западной границе участка снаружи и заходит на метр внутрь. */
const road = { layer: 'Дороги и проезды', closed: false, points: [[-30, 30], [1, 30]] };
const rect = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
const siteOf = (entities, name = 'подъезд.dxf') => cadGeom.fromDxf(writeDxf(entities), { fileName: name });
const footprint = (x, y, w, h) => ({ type: 'polygon', closed: true, points: rect(x, y, w, h) });

test('подъезд: открытая площадка с дорогой у границы — подъезд есть, въезд назван', () => {
  const site = siteOf([parcel, road]);
  const prep = A.prepare(site, { floors: 2 });
  assert.strictEqual(prep.entryMode, 'road');
  assert.strictEqual(prep.entries.length, 1, 'одна дорога — один въезд');
  assert.ok(Math.abs(prep.entries[0].x - 0) < 1.5 && Math.abs(prep.entries[0].y - 30) < 1.5,
    `въезд там, где дорога пересекает границу: ${JSON.stringify(prep.entries[0])}`);
  const res = A.check(prep, footprint(60, 20, 30, 20));
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.label, 'подъезд есть');
  assert.strictEqual(res.widthM, 3.5, 'до 3 этажей — полоса 3,5 м');
  assert.match(res.basis, /СП 4\.13130/);
  assert.strictEqual(res.entry.source, 'road');
  assert.ok(res.distanceM > 50 && res.distanceM < 62, `расстояние от въезда до пятна по прямой: ${res.distanceM}`);
  assert.match(res.note, /въезд — по дороге/);
});

test('подъезд: сплошная стена строений поперёк участка отрезает пятно — подъезда нет с причиной', () => {
  // здание от края до края по x = 40…44 — объехать негде
  const wall = { layer: 'Здания и строения', closed: true, points: rect(40, -1, 4, 62) };
  const site = siteOf([parcel, road, wall]);
  const prep = A.prepare(site, { floors: 1 });
  const res = A.check(prep, footprint(60, 20, 30, 20));
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.label, 'подъезда нет');
  assert.match(res.reason, /препятств/);
  assert.strictEqual(res.entry, null);
  // а пятно по ту же сторону стены, что и въезд, доступно
  const near = A.check(prep, footprint(5, 20, 25, 20));
  assert.strictEqual(near.ok, true);
});

test('подъезд: щель уже полосы не считается проездом, но называется в причине', () => {
  // два корпуса оставляют между собой 3 м (y 29…32) — для 3,5 м мало, для 2,5 м хватает
  const south = { layer: 'Здания и строения', closed: true, points: rect(40, -1, 4, 30) };
  const north = { layer: 'Здания и строения', closed: true, points: rect(40, 32, 4, 30) };
  const site = siteOf([parcel, road, south, north]);
  const res = A.check(A.prepare(site, { floors: 1 }), footprint(60, 20, 30, 20));
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.narrowWidthM, 2.5);
  assert.match(res.reason, /до 2,5 м — для пожарной техники этого недостаточно/);
  // шестиметровый просвет (y 27…33) полосу пропускает
  const wide = siteOf([parcel, road,
    { layer: 'Здания и строения', closed: true, points: rect(40, -1, 4, 28) },
    { layer: 'Здания и строения', closed: true, points: rect(40, 33, 4, 30) }]);
  assert.strictEqual(A.check(A.prepare(wide, { floors: 1 }), footprint(60, 20, 30, 20)).ok, true);
});

test('подъезд: без дорог на плане въездом принимается граница, и об этом сказано', () => {
  const site = siteOf([parcel]);
  const prep = A.prepare(site, { floors: 1 });
  assert.strictEqual(prep.entryMode, 'boundary');
  const res = A.check(prep, footprint(60, 20, 30, 20));
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.entry.source, 'boundary');
  assert.match(res.note, /дорог и проездов на плане нет/);
  // участок, обнесённый забором по всему периметру, без въезда — заехать негде
  const fenced = siteOf([parcel, { layer: 'Ограждения', closed: true, points: rect(0.5, 0.5, 99, 59) }]);
  const no = A.check(A.prepare(fenced, { floors: 1 }), footprint(60, 20, 30, 20));
  assert.strictEqual(no.ok, false);
  assert.match(no.reason, /Вдоль всей границы участка стоят препятствия/);
});

test('подъезд: ограждение вдоль границы не запирает въезд там, где дорога входит на участок', () => {
  // забор по всему периметру, дорога пересекает его на западе — ворота на плане не рисуют
  const fence = { layer: 'Ограждения', closed: true, points: rect(0.5, 0.5, 99, 59) };
  const site = siteOf([parcel, road, fence]);
  const res = A.check(A.prepare(site, { floors: 1 }), footprint(60, 20, 30, 20));
  assert.strictEqual(res.ok, true, res.reason);
  assert.strictEqual(res.entry.source, 'road');
});

test('подъезд: объект под снос препятствием не считается', () => {
  const wall = { layer: 'Здания и строения', closed: true, points: rect(40, -1, 4, 62) };
  const site = siteOf([parcel, road, wall]);
  const blocked = A.check(A.prepare(site, { floors: 1 }), footprint(60, 20, 30, 20));
  assert.strictEqual(blocked.ok, false);
  // решение человека на плане: сносится
  const demolished = siteOf([parcel, road, wall]);
  const b = demolished.buildings.find((o) => o.properties.areaM2 > 200);
  b.properties.relocation = 'demolish';
  assert.strictEqual(A.check(A.prepare(demolished, { floors: 1 }), footprint(60, 20, 30, 20)).ok, true);
  // то же через ignoreIds — так вариант передаёт объекты, которые сносит сам
  const id = site.buildings.find((o) => o.properties.areaM2 > 200).id;
  assert.strictEqual(A.check(A.prepare(site, { floors: 1, ignoreIds: new Set([id]) }), footprint(60, 20, 30, 20)).ok, true);
});

test('подъезд: ширина полосы растёт с этажностью и записывает допущение о высоте', () => {
  assert.deepStrictEqual([1, 3, 4, 11, 12].map((f) => A.laneWidthM(f).widthM), [3.5, 3.5, 4.2, 4.2, 6]);
  assert.match(A.laneWidthM(2).heightNote, /до 13 м/);
  // щель 4 м (y 29…33): одноэтажному хватает, девятиэтажному (4,2 м) — нет
  const south = { layer: 'Здания и строения', closed: true, points: rect(40, -1, 4, 30) };
  const north = { layer: 'Здания и строения', closed: true, points: rect(40, 33, 4, 30) };
  const site = siteOf([parcel, road, south, north]);
  assert.strictEqual(A.check(A.prepare(site, { floors: 1 }), footprint(60, 20, 30, 20)).ok, true);
  const tall = A.check(A.prepare(site, { floors: 9 }), footprint(60, 20, 30, 20));
  assert.strictEqual(tall.ok, false);
  assert.strictEqual(tall.widthM, 4.2);
});

test('подъезд: без границ участка проверка честно не выполняется', () => {
  const site = siteOf([road]);
  assert.strictEqual(site.parcel, null);
  const res = A.check(A.prepare(site, { floors: 1 }), footprint(60, 20, 30, 20));
  assert.strictEqual(res.ok, null);
  assert.strictEqual(res.label, 'подъезд не проверялся');
  assert.match(res.reason, /Границы участка не определены/);
});

test('варианты: каждый несёт проверку подъезда в метриках, критерий «Лучший подъезд» включён', () => {
  assert.ok(V.CRITERIA.find((c) => c.id === 'bestAccess').enabled, 'критерий включён');
  const site = siteOf([parcel, road]);
  const gen = P.generate(site, null, { areaM2: 400, floors: 1 }, { limit: 60 });
  assert.ok(gen.candidates.length > 0);
  const { variants } = V.build(site, gen.candidates, { criterion: 'maxArea' });
  assert.ok(variants.length >= 2);
  for (const v of variants) {
    const a = v.metrics.access;
    assert.ok(a && typeof a.ok === 'boolean', `у варианта ${v.number} есть проверка подъезда`);
    assert.ok(a.label && a.widthM && a.basis && a.note, 'подпись, ширина, основание и допущения на месте');
    assert.strictEqual(a.method, 'computed');
  }
});

test('варианты: критерий «Лучший подъезд» ставит первым вариант, к которому доезжает техника', () => {
  // стена делит участок: западная половина с въездом, восточная — отрезана
  const wall = { layer: 'Здания и строения', closed: true, points: rect(48, -1, 4, 62) };
  const site = siteOf([parcel, road, wall]);
  const gen = P.generate(site, null, { areaM2: 300, floors: 1, allowReshape: false }, { limit: 120 });
  // кандидаты, не задевающие стену: у них подъезд либо есть, либо нет
  const clean = gen.candidates.filter((c) => !c.affected.length);
  assert.ok(clean.length > 4, `кандидатов без воздействия: ${clean.length}`);
  const byAccess = V.build(site, clean, { criterion: 'bestAccess' }).variants;
  const byArea = V.build(site, clean, { criterion: 'maxArea' }).variants;
  assert.strictEqual(byAccess[0].metrics.access.ok, true, 'первый по критерию — с подъездом');
  const cx = byAccess[0].metrics.center[0];
  assert.ok(cx < 48, `первый вариант — на стороне въезда (центр x=${cx})`);
  // в отсечённой половине подъезда нет, и вариант об этом предупреждает
  const cut = [...byAccess, ...byArea].find((v) => v.metrics.center[0] > 52);
  if (cut) {
    assert.strictEqual(cut.metrics.access.ok, false);
    assert.ok(cut.warnings.some((w) => /Подъезд пожарной техники к пятну не обеспечен/.test(w)));
  }
  // ранжирование: сначала доступные, среди них — ближние к въезду
  const ranked = V.rank(clean.map((c) => ({ ...c, access: V.accessChecker(site, 1)(c) })), 'bestAccess');
  const firstBad = ranked.findIndex((c) => c.access.ok === false);
  const lastGood = ranked.map((c) => c.access.ok).lastIndexOf(true);
  assert.ok(firstBad === -1 || lastGood < firstBad, 'все доступные раньше недоступных');
  for (let i = 1; i < ranked.length && ranked[i].access.ok; i++) {
    assert.ok(ranked[i - 1].access.distanceM <= ranked[i].access.distanceM + 1e-9, 'ближние к въезду раньше');
  }
});

test('подъезд: объекты других типов (сети, рельеф, газоны) проезду не мешают', () => {
  const site = siteOf([parcel, road,
    { layer: 'Сети ЛЭП 10кВ', closed: false, points: [[45, -5], [45, 65]] },
    { layer: 'Рельеф', closed: false, points: [[50, -5], [50, 65]] },
    { layer: 'Благоустройство и озеленение', closed: true, points: rect(40, -1, 10, 62) }]);
  const prep = A.prepare(site, { floors: 1 });
  assert.strictEqual(prep.obstacleCount, 0);
  assert.strictEqual(A.check(prep, footprint(60, 20, 30, 20)).ok, true);
  assert.ok(G.allObjects(site).length >= 4);
});
