'use strict';
/**
 * Сцена офиса на Canvas 2D — вид сверху (переделка 14.12.2026 по образцу Lumio).
 *
 * Один открытый зал: у каждого агента свой стол с моноблоком, столы стоят
 * парами лицом друг к другу; справа переговорная за стеклом (в ней директор),
 * кухня и лаунж, на задней стене — окна с городом, табло дня и часы.
 * Поведение агентов читается без подписей:
 *   working  — сидит и печатает, на экране бегут строки;
 *   error    — встал у стола, над головой «!» (ждёт человека);
 *   free     — сидит; если только что закончил запуск — ушёл за кофе;
 *   new      — сидит, над головой звезда;
 *   removed / disabled — пустой стол, экран погашен.
 * Зал растёт сам: столов столько, сколько агентов в выбранном отделе.
 * Свет следует настоящему времени суток, палитра — теме платформы.
 *
 * Сцена ничего не знает о сервере: ей передают этажи с агентами и сводку дня,
 * она отдаёт наведение и клики. Имена режимов («facade» — весь офис, «floor» —
 * один отдел) сохранены ради страницы и сценариев ревизора.
 */
(function () {
  const Sprites = window.PixelSprites;
  const Font = window.PixelFont;

  const WALL_H = 36;
  const PAD = 12;
  const POD_W = 62;
  const PITCH_X = 76;
  const POD_H = 84;
  const ROW_GAP = 20;
  const RZ_W = 156;
  const FRAME_MS = 110;
  const SPEED = 36; // логических пикселей в секунду
  const BREAK_MS = 15 * 60 * 1000; // сколько после запуска агент «пьёт кофе»
  const FLOOR_ORDER = [5, 4, 3, 2, 1];

  const C = {
    floor: '#d3cdc3', floorLine: '#c3bcb1', floorSpeck: '#cac4b9',
    band: '#2b2e33', bandHi: '#3b3f45', frame: '#1c1e21',
    desk: '#8a7058', deskEdge: '#6a5442', deskHi: '#9c826a',
    mac: '#e6e7e9', macSh: '#c0c3c7', macDark: '#8e9298',
    screenOff: '#1b2024', screenIdle: '#33424d', screenCode: '#161b20',
    chair: '#24262a', chairHi: '#3b3e43',
    rug: '#e3cfa8', rugEdge: '#b8623c', rugDot: '#d6c093',
    leather: '#a3532e', leatherHi: '#bd6a41',
    counter: '#efeae0', cabinet: '#7a6250', cabinetHi: '#8c735f',
    meetRug: '#3c4046', meetRugEdge: '#4b5057', table: '#ecebe6', tableSh: '#cfcec8',
    plant: '#5d8f55', plantD: '#3e6b3b', pot: '#e9e6df', potSh: '#c9c5bc',
    rack: '#17191c', rackLed: '#58c27a',
    tagBg: '#1c1e21', tagFg: '#f1efe9', tagMute: '#9a968d',
    white: '#fdfbf4', ink: '#1c1e21', red: '#c4472f', yellow: '#e8c547', green: '#5fae6e', orange: '#d39a45',
    pants: '#3b3a48', shoe: '#1c1e21',
    code: ['#7fd1a0', '#e8c547', '#8ab4e8', '#d98a6c', '#c9c9c9'],
  };
  const SHADOW = 'rgba(20,18,14,.16)';
  const GLASS = 'rgba(255,255,255,.22)';
  const GLASS_HI = 'rgba(255,255,255,.5)';

  function create(canvas, { onHover = () => {}, onClick = () => {}, reducedMotion = false } = {}) {
    const ctx = canvas.getContext('2d');
    const DEFAULT_FLOORS = [...FLOOR_ORDER, 0].map((n) => ({ n, name: n === 0 ? 'Холл' : '', who: '', agents: [] }));
    const state = {
      loaded: false, view: 'facade', floor: null, floors: DEFAULT_FLOORS, byFloor: new Map(), looks: new Map(),
      stats: { doneToday: 0, hourly: [], hourPct: 0, weekPct: 0, working: 0 }, directorState: 'free', people: [],
      agents: [], seats: new Map(), actors: new Map(), layout: null, bg: null, bgKey: '',
      frame: 1, lastFrameAt: 0, lastTick: 0, hits: [], hover: null, highlight: '', highlightUntil: 0,
      u: 1, raf: 0, dirty: true, destroyed: false, reduced: !!reducedMotion,
    };

    function lookOf(agent) {
      if (!state.looks.has(agent.id)) state.looks.set(agent.id, Sprites.character(agent.id));
      return state.looks.get(agent.id);
    }

    /* ---------- раскладка зала ---------- */

    function visibleAgents() {
      const out = [];
      const floors = state.view === 'floor' ? [state.floor] : [...FLOOR_ORDER, 0];
      for (const n of floors) for (const a of state.byFloor.get(n) || []) if (a.source !== 'director') out.push(a);
      return out;
    }

    function computeLayout(count) {
      const pods = Math.max(4, Math.ceil(count / 2));
      const cols = Math.max(4, Math.min(9, Math.ceil(Math.sqrt(pods * 2.2))));
      const rows = Math.ceil(pods / cols);
      const deskX0 = PAD + 30;
      const deskY0 = WALL_H + 26;
      const corridorX = deskX0 + cols * PITCH_X + 2;
      const rz = corridorX + 14;
      const W = rz + RZ_W + PAD;
      const loungeY = deskY0 + rows * (POD_H + ROW_GAP) + 4;
      const meet = { x: rz, y: WALL_H + 6, w: RZ_W - 6, h: 104 };
      const kitchen = { x: rz + 8, y: Math.max(meet.y + meet.h + 44, loungeY + 6), w: 76, h: 16 };
      const rugW = Math.min(210, cols * PITCH_X - 70);
      const rug = { x: deskX0 + Math.round((cols * PITCH_X - 14 - rugW) / 2), y: loungeY, w: rugW, h: 54 };
      const H = Math.max(loungeY + 54 + 14, kitchen.y + 46);
      const dashX = Math.round(deskX0 + cols * PITCH_X * 0.56);
      return { pods, cols, rows, deskX0, deskY0, corridorX, rz, W, H, loungeY, meet, kitchen, rug, dashX };
    }

    function seatGeom(i, L) {
      const p = i >> 1;
      const back = (i & 1) === 1;
      const px = L.deskX0 + (p % L.cols) * PITCH_X;
      const py = L.deskY0 + Math.floor(p / L.cols) * (POD_H + ROW_GAP);
      const aisleY = py + POD_H + ROW_GAP - 2;
      const gapX = px + POD_W + 7;
      return back
        ? { back, px, py, desk: { x: px + 6, y: py + 52 }, mac: { x: px + 20, y: py + 37 }, head: { x: px + 26, y: py + 58 }, tag: { x: px + 42, y: py + 69 }, stand: { x: gapX, y: py + 84 }, aisleY, gapX, hit: { x: px + 3, y: py + 36, w: 58, h: 50 } }
        : { back, px, py, desk: { x: px + 6, y: py + 17 }, mac: { x: px + 20, y: py + 5 }, head: { x: px + 26, y: py - 7 }, tag: { x: px + 44, y: py + 32 }, stand: { x: gapX, y: py + 32 }, aisleY, gapX, hit: { x: px + 3, y: py - 9, w: 58, h: 44 } };
    }

    /** Места «за кофе»: табуреты кухни, потом лаунж. */
    function breakSpot(k, L) {
      const spots = [
        { x: L.kitchen.x + 16, y: L.kitchen.y + 40 }, { x: L.kitchen.x + 38, y: L.kitchen.y + 40 }, { x: L.kitchen.x + 60, y: L.kitchen.y + 40 },
        { x: L.rug.x + 34, y: L.rug.y + 50 }, { x: L.rug.x + L.rug.w - 34, y: L.rug.y + 50 }, { x: L.rug.x + Math.round(L.rug.w / 2), y: L.rug.y + 52 },
        { x: L.kitchen.x + 92, y: L.kitchen.y + 26 }, { x: L.kitchen.x + 106, y: L.kitchen.y + 44 },
      ];
      const s = spots[k % spots.length];
      const lap = Math.floor(k / spots.length);
      return { x: s.x + lap * 9, y: s.y + lap * 3 };
    }

    function modeOf(a) {
      if (a.state === 'removed' || a.state === 'disabled') return 'gone';
      if (a.state === 'error') return 'stand';
      if (a.state === 'working') return 'seat';
      const done = a.lastRun && a.lastRun.status === 'done' && a.lastRun.finishedAt ? Date.parse(a.lastRun.finishedAt) : NaN;
      if (Number.isFinite(done) && Date.now() - done < BREAK_MS) return 'away';
      return 'seat';
    }

    function routeBetween(from, to, seat, L, leaving) {
      // выход из-за стола → проход под рядом → общий коридор → цель; обратно — в обратном порядке
      const mid = [{ x: seat.gapX, y: seat.aisleY }, { x: L.corridorX, y: seat.aisleY }, { x: L.corridorX, y: to.y }];
      if (leaving) return [{ x: seat.gapX, y: seat.stand.y }, ...mid, to];
      return [{ x: L.corridorX, y: from.y }, { x: L.corridorX, y: seat.aisleY }, { x: seat.gapX, y: seat.aisleY }, { x: seat.gapX, y: seat.stand.y }];
    }

    /** Пересобрать места и актёров под текущий список агентов. */
    function rebuild({ instant = false } = {}) {
      const agents = visibleAgents();
      const L = computeLayout(agents.length);
      const sameShape = state.layout && state.layout.W === L.W && state.layout.H === L.H;
      state.layout = L;
      state.agents = agents;
      state.seats = new Map(agents.map((a, i) => [a.id, seatGeom(i, L)]));
      let breakIdx = 0;
      const next = new Map();
      for (const a of agents) {
        const seat = state.seats.get(a.id);
        const mode = modeOf(a);
        const prev = state.actors.get(a.id);
        const spot = mode === 'away' ? breakSpot(breakIdx++, L) : null;
        const actor = prev && sameShape && prev.seatIndex === seat.px * 1000 + seat.py + (seat.back ? 0.5 : 0)
          ? prev : { x: seat.stand.x, y: seat.stand.y, path: [], pose: 'seat', seatIndex: seat.px * 1000 + seat.py + (seat.back ? 0.5 : 0), mode: '' };
        if (actor.mode !== mode) {
          const jump = instant || state.reduced || actor.mode === '' || mode === 'gone' || actor.mode === 'gone';
          if (mode === 'away') {
            if (jump) { actor.x = spot.x; actor.y = spot.y; actor.path = []; } else { actor.x = seat.stand.x; actor.y = seat.stand.y; actor.path = routeBetween(actor, spot, seat, L, true); }
            actor.pose = 'walk';
          } else if (mode === 'stand') {
            if (actor.mode === 'away' && !jump) actor.path = routeBetween(actor, seat.stand, seat, L, false);
            else { actor.x = seat.stand.x; actor.y = seat.stand.y; actor.path = []; }
            actor.pose = 'walk';
          } else if (mode === 'seat') {
            if (actor.mode === 'away' && !jump) { actor.path = routeBetween(actor, seat.stand, seat, L, false); actor.pose = 'walk'; actor.sitAfter = true; } else { actor.path = []; actor.pose = 'seat'; }
          } else { actor.path = []; actor.pose = 'gone'; }
          actor.mode = mode;
        } else if (mode === 'away' && !actor.path.length && spot && (Math.abs(actor.x - spot.x) > 1 || Math.abs(actor.y - spot.y) > 1) && (instant || !sameShape)) {
          actor.x = spot.x; actor.y = spot.y;
        }
        next.set(a.id, actor);
      }
      state.actors = next;
      applySize();
      state.bgKey = '';
      state.dirty = true;
    }

    /* ---------- размеры ---------- */

    function containerWidth() {
      const parent = canvas.parentElement;
      return Math.max(280, parent ? parent.clientWidth : canvas.clientWidth || 320);
    }

    function applySize() {
      const L = state.layout || computeLayout(0);
      const cssW = containerWidth();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const u = Math.max(1, Math.min(5, Math.ceil((cssW * dpr) / L.W)));
      state.u = u;
      if (canvas.width !== L.W * u || canvas.height !== L.H * u) { canvas.width = L.W * u; canvas.height = L.H * u; state.bgKey = ''; }
      canvas.style.aspectRatio = `${L.W} / ${L.H}`;
      // целое увеличение — чёткие пиксели, дробное уменьшение — сглаживание
      canvas.style.imageRendering = L.W * u <= cssW * dpr ? 'pixelated' : 'auto';
      canvas.dataset.view = state.view;
      ctx.imageSmoothingEnabled = false;
      state.dirty = true;
    }

    /* ---------- примитивы ---------- */

    function painter(c, u) {
      const R = (color, x, y, w, h) => { c.fillStyle = color; c.fillRect(Math.round(x * u), Math.round(y * u), Math.round(w * u), Math.round(h * u)); };
      const T = (text, x, y, color, s = 1) => Font.draw(c, text, Math.round(x * u), Math.round(y * u), color, u * s);
      // мелкие подписи — системным моноширинным шрифтом в разрешении экрана: растровый 5×7 для табличек велик
      const font = (size) => { c.font = `600 ${Math.round(size * u)}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`; c.textBaseline = 'top'; };
      const S = (text, x, y, color, size = 6) => { font(size); c.fillStyle = color; c.fillText(text, Math.round(x * u), Math.round(y * u)); };
      const M = (text, size = 6) => { font(size); return c.measureText(text).width / u; };
      const cut = (text, maxW, size = 6) => { let s = String(text); if (M(s, size) <= maxW) return s; while (s.length > 1 && M(`${s}…`, size) > maxW) s = s.slice(0, -1); return `${s}…`; };
      return { R, T, S, M, cut };
    }

    function sun() {
      const d = new Date();
      const hr = d.getHours() + d.getMinutes() / 60;
      if (hr >= 7.5 && hr < 16.5) return { phase: 'day', sky: '#a9c7dc', sky2: '#c9dde8', dim: 0 };
      if (hr >= 16.5 && hr < 19.5) return { phase: 'dusk', sky: '#6f7fa6', sky2: '#e2a27a', dim: 0.1 };
      if (hr >= 5.5 && hr < 7.5) return { phase: 'dawn', sky: '#9fb0c9', sky2: '#e6c1ac', dim: 0.08 };
      return { phase: 'night', sky: '#131827', sky2: '#1d2740', dim: 0.26 };
    }
    const isDark = () => {
      const t = document.documentElement.dataset.theme;
      return t === 'dark' || (t !== 'light' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    };

    /* ---------- неподвижный слой: зал и мебель ---------- */

    function drawPlant(R, x, y) {
      R(SHADOW, x + 1, y + 21, 10, 2);
      R(C.pot, x + 2, y + 14, 8, 8); R(C.potSh, x + 2, y + 20, 8, 2);
      R(C.plantD, x + 5, y + 6, 2, 9);
      R(C.plant, x + 1, y + 2, 5, 5); R(C.plant, x + 6, y, 5, 5); R(C.plantD, x + 3, y + 6, 4, 4); R(C.plant, x + 7, y + 6, 5, 4); R(C.plantD, x, y + 8, 4, 3);
    }

    function drawDeskBase(R, d) {
      R(SHADOW, d.x + 1, d.y + 14, 50, 3);
      R(C.deskEdge, d.x + 2, d.y + 13, 2, 5); R(C.deskEdge, d.x + 46, d.y + 13, 2, 5);
      R(C.desk, d.x, d.y, 50, 12); R(C.deskHi, d.x, d.y, 50, 1); R(C.deskEdge, d.x, d.y + 12, 50, 2);
      // лампа, книги, кружка
      R(C.frame, d.x + 3, d.y - 7, 1, 8); R(C.frame, d.x + 3, d.y - 8, 6, 2);
      R('#c0563b', d.x + 2, d.y + 3, 9, 2); R('#d9b44a', d.x + 2, d.y + 5, 9, 2); R('#4f7d58', d.x + 3, d.y + 7, 8, 2);
      R(C.white, d.x + 43, d.y + 3, 4, 4); R(C.macSh, d.x + 47, d.y + 4, 1, 2);
    }

    function drawStatic(c, u, L) {
      const { R, S } = painter(c, u);
      const s = sun();
      // пол плиткой
      R(C.floor, 0, 0, L.W, L.H);
      for (let x = 0; x < L.W; x += 32) R(C.floorLine, x, WALL_H, 1, L.H);
      for (let y = WALL_H; y < L.H; y += 32) R(C.floorLine, 0, y, L.W, 1);
      for (let i = 0; i < L.W * L.H / 900; i++) { const r = Sprites.rng(7919 * (i + 1)); R(C.floorSpeck, Math.floor(r() * L.W), WALL_H + Math.floor(r() * (L.H - WALL_H)), 2, 1); }
      // боковые стены
      R(C.frame, 0, 0, 4, L.H); R(C.frame, L.W - 4, 0, 4, L.H);
      // лаунж: ковёр, диван, кресла, столик, торшеры
      const g = L.rug;
      R(C.rugEdge, g.x, g.y, g.w, g.h); R(C.rug, g.x + 2, g.y + 2, g.w - 4, g.h - 4);
      for (let x = g.x + 8; x < g.x + g.w - 6; x += 12) for (let y = g.y + 8; y < g.y + g.h - 6; y += 10) R(C.rugDot, x, y, 1, 1);
      const cx = g.x + Math.round(g.w / 2);
      R(SHADOW, cx - 25, g.y + 20, 52, 3); R(C.counter, cx - 26, g.y + 6, 52, 14); R(C.potSh, cx - 26, g.y + 18, 52, 2);
      R('#b8623c', cx - 20, g.y + 8, 8, 6); R('#5d8f55', cx - 5, g.y + 8, 8, 6); R('#3c4046', cx + 10, g.y + 8, 8, 6);
      R(C.deskEdge, cx - 12, g.y + 30, 26, 6); R(C.desk, cx - 12, g.y + 29, 26, 4);
      for (const ax of [g.x + 22, g.x + g.w - 40]) { R(SHADOW, ax + 1, g.y + 26, 18, 3); R(C.leather, ax, g.y + 10, 18, 16); R(C.leatherHi, ax + 3, g.y + 13, 12, 9); }
      for (const ax of [cx - 30, cx + 10]) { R(C.leather, ax, g.y + 40, 20, 12); R(C.leatherHi, ax + 3, g.y + 40, 14, 6); }
      for (const lx of [g.x + 6, g.x + g.w - 9]) { R(C.frame, lx + 1, g.y - 4, 1, 26); R(C.frame, lx - 2, g.y + 22, 7, 2); R('#f6e7b8', lx - 2, g.y - 9, 7, 6); }
      // кухня: стойка, кофемашина, табуреты
      const k = L.kitchen;
      R(SHADOW, k.x + 1, k.y + 26, k.w, 3);
      R(C.cabinet, k.x, k.y + 6, k.w, 20); R(C.cabinetHi, k.x, k.y + 6, k.w, 1);
      for (let x = k.x + 18; x < k.x + k.w; x += 19) R(C.deskEdge, x, k.y + 8, 1, 16);
      R(C.counter, k.x - 1, k.y, k.w + 2, 7); R(C.potSh, k.x - 1, k.y + 6, k.w + 2, 1);
      R(C.frame, k.x + 4, k.y - 9, 12, 11); R(C.rackLed, k.x + 6, k.y - 7, 2, 1); R(C.macSh, k.x + 7, k.y - 2, 6, 3);
      R(C.white, k.x + 24, k.y - 2, 4, 3); R(C.white, k.x + 31, k.y - 2, 4, 3); R('#c98b5e', k.x + 46, k.y - 4, 5, 5);
      for (const sx of [k.x + 12, k.x + 34, k.x + 56]) { R(C.frame, sx, k.y + 30, 8, 2); R(C.frame, sx + 1, k.y + 32, 1, 8); R(C.frame, sx + 6, k.y + 32, 1, 8); R(C.frame, sx + 1, k.y + 36, 6, 1); }
      // переговорная: ковёр, стол, кресла, полка
      const m = L.meet;
      R(C.meetRugEdge, m.x + 20, m.y + 26, m.w - 44, 56); R(C.meetRug, m.x + 22, m.y + 28, m.w - 48, 52);
      const tx = m.x + Math.round(m.w / 2) - 34;
      for (let i = 0; i < 3; i++) { R(C.chair, tx + 6 + i * 22, m.y + 30, 12, 10); R(C.chairHi, tx + 8 + i * 22, m.y + 32, 8, 4); }
      R(SHADOW, tx + 1, m.y + 58, 68, 3); R(C.table, tx, m.y + 42, 68, 15); R(C.tableSh, tx, m.y + 55, 68, 2); R(C.plant, tx + 31, m.y + 46, 6, 3);
      for (let i = 0; i < 3; i++) { R(C.chair, tx + 6 + i * 22, m.y + 62, 12, 11); R(C.chairHi, tx + 8 + i * 22, m.y + 66, 8, 5); }
      R(C.deskEdge, m.x + 40, m.y + 4, 66, 9); R('#4a3528', m.x + 40, m.y + 11, 66, 2);
      R('#c0563b', m.x + 44, m.y - 1, 3, 6); R('#d9b44a', m.x + 48, m.y, 3, 5); R(C.white, m.x + 62, m.y + 1, 5, 4); R(C.macSh, m.x + 72, m.y + 1, 8, 4); R(C.plant, m.x + 94, m.y - 2, 6, 6);
      // столы рабочих мест
      for (const a of state.agents) drawDeskBase(R, state.seats.get(a.id).desk);
      for (let i = state.agents.length; i < L.pods * 2 && i < L.cols * L.rows * 2; i++) drawDeskBase(R, seatGeom(i, L).desk);
      // серверная стойка и растения
      const ry = Math.min(L.H - 60, L.deskY0 + POD_H + 8);
      R(SHADOW, 9, ry + 40, 24, 3); R(C.rack, 8, ry, 24, 40); R(C.bandHi, 8, ry, 24, 1);
      for (let y = ry + 4; y < ry + 36; y += 5) { R('#24282d', 10, y, 20, 3); R(C.rackLed, 11, y + 1, 1, 1); R(C.rackLed, 14, y + 1, 1, 1); }
      drawPlant(R, 8, WALL_H + 6); drawPlant(R, 8, L.H - 30); drawPlant(R, L.W - 20, L.H - 30); drawPlant(R, m.x + 6, m.y + 2); drawPlant(R, L.W - 20, WALL_H + 6);
      // общая тень: ночь и тёмная тема
      const dim = Math.min(0.6, s.dim + (isDark() ? 0.42 : 0));
      if (dim > 0) R(`rgba(10,12,22,${dim})`, 0, 0, L.W, L.H);
      // стекло переговорной — поверх тени, блики остаются светлыми
      R(C.frame, m.x, m.y - 6, 2, m.h - 12); R(C.frame, m.x, m.y + m.h - 20, m.w, 2); R(C.frame, m.x, m.y + m.h, m.w, 2);
      R(GLASS, m.x + 16, m.y + m.h - 18, m.w - 16, 18);
      for (let x = m.x + 16; x < m.x + m.w; x += 34) { R(C.frame, x, m.y + m.h - 18, 2, 18); R(GLASS_HI, x + 8, m.y + m.h - 14, 1, 8); }
      R(C.frame, m.x + m.w - 2, m.y + m.h - 20, 2, 22);
      S('ПЕРЕГОВОРНАЯ', m.x + m.w - 56, m.y + m.h - 12, 'rgba(255,255,255,.75)', 6);
      // задняя стена: окна с городом, табло, часы, доска
      R(C.band, 0, 0, L.W, WALL_H); R(C.frame, 0, WALL_H - 3, L.W, 3); R(C.bandHi, 0, 0, L.W, 1);
      const reserved = [[L.dashX - 6, L.dashX + 84], [m.x + 50, m.x + 96]];
      for (let wx = 14; wx + 46 < L.W - 8; wx += 52) {
        if (reserved.some(([a, b]) => wx + 46 > a && wx < b)) continue;
        drawWindow(R, wx, 6, s, wx);
      }
      R(C.frame, L.dashX, 5, 50, 24); R('#0f1215', L.dashX + 1, 6, 48, 22); // табло — содержимое рисуется каждый кадр
      R(C.frame, m.x + 54, 5, 38, 22); R('#2a211c', m.x + 55, 6, 36, 20);
      R('#c9a24f', L.dashX + 70, 7, 12, 16); R('#5a4a3a', L.dashX + 72, 9, 8, 12); R('#d9a070', L.dashX + 74, 11, 4, 5);
    }

    function drawWindow(R, x, y, s, seed) {
      R(C.frame, x - 1, y - 1, 48, 26);
      R(s.sky, x, y, 46, 12); R(s.sky2, x, y + 12, 46, 12);
      const r = Sprites.rng(seed * 131 + 17);
      const night = s.phase === 'night';
      const tones = night ? ['#232a3b', '#2b2f3f', '#1e2433', '#30293a'] : s.phase === 'day' ? ['#d9d5cd', '#c58d7c', '#7f97a8', '#b9c1c5'] : ['#a9958f', '#8d6a66', '#5e6e86', '#93909a'];
      for (let bx = x; bx < x + 46;) {
        const w = 7 + Math.floor(r() * 6);
        const h = 9 + Math.floor(r() * 12);
        const bw = Math.min(w, x + 46 - bx);
        R(tones[Math.floor(r() * tones.length)], bx, y + 24 - h, bw, h);
        for (let wy = y + 26 - h; wy < y + 23; wy += 3) for (let wx = bx + 1; wx < bx + bw - 1; wx += 2) if (r() < (night ? 0.4 : 0.7)) R(night ? '#f2d27a' : 'rgba(255,255,255,.55)', wx, wy, 1, 1);
        bx += w;
      }
      R(C.frame, x + 22, y, 2, 24); R(C.frame, x, y + 11, 46, 1); R(GLASS_HI, x + 2, y + 1, 1, 8);
    }

    /* ---------- люди и техника ---------- */

    function drawHair(R, x, y, L, back) {
      const hc = L.hair;
      switch (L.hairStyle) {
        case 'long': R(hc, x + 1, y + 1, 8, 3); R(hc, x, y + 3, 2, 9); R(hc, x + 8, y + 3, 2, 9); if (back) R(hc, x + 1, y + 3, 8, 9); break;
        case 'bun': R(hc, x + 1, y + 1, 8, 3); R(hc, x + 3, y - 1, 4, 2); if (back) R(hc, x + 1, y + 3, 8, 5); break;
        case 'cap': R('#3f7f8c', x + 1, y + 1, 8, 3); if (back) { R('#3f7f8c', x + 1, y + 3, 8, 2); R(hc, x + 1, y + 5, 8, 3); } else R('#356b76', x, y + 4, 10, 1); break;
        case 'bald': R(hc, x + 1, y + 4, 1, 3); R(hc, x + 8, y + 4, 1, 3); if (back) R(hc, x + 2, y + 7, 6, 2); break;
        case 'curly': R(hc, x, y, 10, 4); R(hc, x, y + 4, 2, 3); R(hc, x + 8, y + 4, 2, 3); if (back) R(hc, x + 1, y + 3, 8, 6); break;
        default: R(hc, x + 1, y + 1, 8, 3); R(hc, x + 1, y + 4, 1, 2); R(hc, x + 8, y + 4, 1, 2); if (back) R(hc, x + 1, y + 3, 8, 6);
      }
    }

    function drawHead(R, x, y, L, { back = false, blink = false } = {}) {
      R(L.skin, x + 1, y + 2, 8, 8); R(L.skin, x, y + 5, 1, 2); R(L.skin, x + 9, y + 5, 1, 2);
      drawHair(R, x, y, L, back);
      if (back) return;
      if (blink) { R(C.ink, x + 3, y + 7, 1, 1); R(C.ink, x + 6, y + 7, 1, 1); } else { R(C.ink, x + 3, y + 6, 1, 2); R(C.ink, x + 6, y + 6, 1, 2); }
      if (L.glasses) { R(C.macDark, x + 2, y + 5, 3, 1); R(C.macDark, x + 5, y + 5, 3, 1); R(C.macDark, x + 2, y + 8, 6, 1); }
      if (L.beard) R(L.hair, x + 2, y + 9, 6, 1);
    }

    function drawStanding(R, ax, ay, L, { step = 0, back = false, blink = false } = {}) {
      const x = Math.round(ax) - 5;
      const y = Math.round(ay) - 22;
      R(SHADOW, x, y + 21, 10, 2);
      R(C.pants, x + 2, y + 16, 3, step === 1 ? 4 : 5); R(C.pants, x + 5, y + 16, 3, step === 2 ? 4 : 5);
      R(C.shoe, x + 2, y + (step === 1 ? 20 : 21), 3, 1); R(C.shoe, x + 5, y + (step === 2 ? 20 : 21), 3, 1);
      R(L.shirt, x + 1, y + 10, 8, 7); R(L.shirt, x, y + 10, 1, 5); R(L.shirt, x + 9, y + 10, 1, 5);
      R(L.skin, x, y + 15, 1, 2); R(L.skin, x + 9, y + 15, 1, 2);
      if (L.tie && !back) R('#8f3b2b', x + 4, y + 11, 2, 4);
      drawHead(R, x, y, L, { back, blink });
    }

    function drawMacBack(R, x, y) {
      R(C.mac, x, y, 22, 14); R(C.macSh, x, y + 13, 22, 2); R(C.macSh, x + 10, y + 5, 2, 3);
      R(C.macSh, x + 9, y + 15, 4, 3); R(C.mac, x + 6, y + 17, 10, 1);
    }

    function drawMacFront(R, x, y, kind, seed, frame) {
      R(C.macSh, x, y, 22, 16); R(C.mac, x + 1, y + 12, 20, 3); R(C.macSh, x + 9, y + 16, 4, 2);
      if (kind === 'off') { R(C.screenOff, x + 1, y + 1, 20, 11); return; }
      if (kind === 'idle') { R(C.screenIdle, x + 1, y + 1, 20, 11); R('#55707f', x + 3, y + 3, 9, 1); R('#465d6a', x + 3, y + 5, 6, 1); return; }
      if (kind === 'error') { R('#3a1c18', x + 1, y + 1, 20, 11); R(C.red, x + 10, y + 3, 2, 5); R(C.red, x + 10, y + 9, 2, 1); return; }
      R(C.screenCode, x + 1, y + 1, 20, 11);
      const shift = Math.floor(frame / 3);
      for (let i = 0; i < 5; i++) {
        const n = (seed + i + shift) % 11;
        R(C.code[(seed + i + shift) % C.code.length], x + 2 + (n % 3), y + 2 + i * 2, 5 + ((n * 7) % 11), 1);
      }
    }

    /** Табличка с именем: x — левый край (или центр при center), текст обрезается под ширину. */
    function drawTag(P, x, y, text, mute, maxW = 28, center = false) {
      const label = P.cut(text, maxW);
      const w = Math.ceil(P.M(label)) + 4;
      const left = center ? x - Math.round(w / 2) : x;
      P.R(C.tagBg, left, y, w, 8);
      P.S(label, left + 2, y + 1, mute ? C.tagMute : C.tagFg);
    }

    function drawSeat(P, a, seat, actor, frame, i) {
      const R = P.R;
      const L = lookOf(a);
      const seated = actor.pose === 'seat';
      const working = a.state === 'working';
      const gone = actor.pose === 'gone';
      const seedN = Sprites.seedFrom(a.id) % 97;
      const blink = (frame + i * 13) % 53 === 0;
      const screen = gone ? 'off' : working ? 'code' : a.state === 'error' ? 'error' : 'idle';
      if (seat.back) {
        drawMacFront(R, seat.mac.x, seat.mac.y, screen, seedN, working ? frame : 0);
        // клавиатура и мышь
        R(C.mac, seat.desk.x + 17, seat.desk.y + 4, 14, 4); R(C.macSh, seat.desk.x + 17, seat.desk.y + 7, 14, 1); R(C.mac, seat.desk.x + 34, seat.desk.y + 5, 3, 3);
        const hx = seat.head.x;
        const hy = seat.head.y;
        if (seated) {
          const tap = working && frame % 4 < 2 ? 1 : 0;
          R(L.shirt, hx - 2, hy + 9, 14, 8);
          R(L.skin, hx - 3 + tap, hy + 6, 2, 2); R(L.skin, hx + 11 - tap, hy + 6, 2, 2);
          drawHead(R, hx, hy, L, { back: true });
        }
        // кресло перед зрителем: спинка поверх плеч
        R(C.chair, hx - 3, hy + 13, 16, 9); R(C.chairHi, hx - 1, hy + 15, 12, 4);
        R(C.chair, hx + 4, hy + 22, 2, 4); R(C.chair, hx - 1, hy + 26, 12, 1); R(C.chair, hx - 2, hy + 27, 2, 1); R(C.chair, hx + 10, hy + 27, 2, 1);
      } else {
        const hx = seat.head.x;
        const hy = seat.head.y;
        // кресло за человеком
        R(C.chair, hx - 2, hy + 3, 14, 12); R(C.chairHi, hx, hy + 1, 10, 3);
        if (seated) {
          R(L.shirt, hx - 2, hy + 10, 14, 10);
          if (L.tie) R('#8f3b2b', hx + 4, hy + 11, 2, 5);
          drawHead(R, hx, hy, L, { blink });
        }
        drawMacBack(R, seat.mac.x, seat.mac.y);
        if (working && frame % 6 < 3) R('rgba(140,200,255,.35)', seat.mac.x + 2, seat.mac.y - 1, 18, 1);
      }
      drawTag(P, seat.tag.x, seat.tag.y, a.name, gone);
      if (seated && a.state === 'new') { R(C.yellow, seat.head.x + 12, seat.head.y - 3, 1, 5); R(C.yellow, seat.head.x + 10, seat.head.y - 1, 5, 1); R(C.yellow, seat.head.x + 11, seat.head.y - 2, 3, 3); }
    }

    function drawBubble(R, x, y, kind, frame) {
      const bob = frame % 8 < 4 ? 0 : 1;
      if (kind === 'error') { R(C.white, x - 4, y - 12 - bob, 9, 10); R(C.red, x - 3, y - 11 - bob, 7, 8); R(C.white, x, y - 10 - bob, 1, 4); R(C.white, x, y - 5 - bob, 1, 1); R(C.white, x - 1, y - 2 - bob, 2, 2); } else { R(C.white, x - 5, y - 10, 10, 8); R('#c98b5e', x - 3, y - 8, 4, 4); R(C.ink, x + 1, y - 7, 2, 2); R(C.white, x - 1, y - 2, 2, 2); }
    }

    function drawDash(R, T, L, frame) {
      const st = state.stats || {};
      const x = L.dashX;
      // галочка и число сделанного сегодня
      R(C.green, x + 3, y0(11), 1, 1); R(C.green, x + 4, y0(12), 1, 1); R(C.green, x + 5, y0(11), 1, 1); R(C.green, x + 6, y0(10), 1, 1);
      T(String(st.doneToday || 0), x + 9, 8, C.white);
      const hours = Array.isArray(st.hourly) ? st.hourly : [];
      const max = Math.max(1, ...hours);
      const from = 6;
      for (let i = 0; i < 18; i++) {
        const v = hours[from + i] || 0;
        const h = Math.round((v / max) * 8);
        R(h ? C.green : '#22302a', x + 3 + i, 26 - Math.max(1, h), 1, Math.max(1, h));
      }
      const bar = (y, pct) => { R('#2a2f35', x + 26, y, 20, 3); const w = Math.max(0, Math.min(20, Math.round(pct / 5))); R(pct >= 90 ? C.red : pct >= 70 ? C.orange : C.green, x + 26, y, w, 3); };
      bar(10, st.hourPct || 0); bar(20, st.weekPct || 0);
      // доска переговорной: кто сейчас работает
      const m = L.meet;
      const n = Math.min(4, st.working || 0);
      for (let i = 0; i < 4; i++) R(i < n ? (frame % 10 < 5 || i ? C.green : C.yellow) : '#4a3b33', m.x + 58, 9 + i * 4, i < n ? 12 + ((i * 7) % 9) : 6, 1);
      // часы с настоящим временем
      const cx = x + 59;
      const cy = 14;
      R(C.white, cx - 4, cy - 5, 9, 11); R(C.white, cx - 5, cy - 4, 11, 9); R(C.frame, cx, cy, 1, 1);
      const d = new Date();
      const hand = (angle, len, color) => { for (let k = 1; k <= len; k++) R(color, cx + Math.round(Math.sin(angle) * k), cy - Math.round(Math.cos(angle) * k), 1, 1); };
      hand(((d.getHours() % 12) + d.getMinutes() / 60) / 12 * Math.PI * 2, 2, C.frame);
      hand(d.getMinutes() / 60 * Math.PI * 2, 4, C.red);
    }
    const y0 = (v) => v;

    /* ---------- главный цикл ---------- */

    function stepActors(dt) {
      let moving = false;
      for (const actor of state.actors.values()) {
        if (!actor.path.length) { if (actor.sitAfter) { actor.sitAfter = false; actor.pose = 'seat'; state.dirty = true; } continue; }
        moving = true;
        let budget = SPEED * dt;
        while (budget > 0 && actor.path.length) {
          const p = actor.path[0];
          const dx = p.x - actor.x;
          const dy = p.y - actor.y;
          const dist = Math.hypot(dx, dy);
          if (dist <= budget) { actor.x = p.x; actor.y = p.y; actor.path.shift(); budget -= dist; } else { actor.x += (dx / dist) * budget; actor.y += (dy / dist) * budget; actor.up = dy < -0.2 && Math.abs(dy) > Math.abs(dx); budget = 0; }
        }
      }
      return moving;
    }

    function draw(now) {
      const L = state.layout;
      if (!L) return;
      const u = state.u;
      const s = sun();
      const key = `${L.W}x${L.H}x${u}|${state.agents.map((a) => a.id).join(',')}|${s.phase}|${isDark() ? 1 : 0}`;
      if (state.bgKey !== key) {
        const off = state.bg || document.createElement('canvas');
        off.width = canvas.width; off.height = canvas.height;
        const oc = off.getContext('2d');
        oc.imageSmoothingEnabled = false;
        drawStatic(oc, u, L);
        state.bg = off; state.bgKey = key;
      }
      ctx.drawImage(state.bg, 0, 0);
      const P = painter(ctx, u);
      const { R, T } = P;
      const frame = state.frame;
      const hits = [];
      drawDash(R, T, L, frame);
      // директор — во главе стола переговорной
      const m = L.meet;
      const dx = m.x + Math.round(m.w / 2) - 5;
      R(Sprites.DIRECTOR_LOOK.shirt, dx - 2, m.y + 32, 14, 9);
      drawHead(R, dx, m.y + 22, Sprites.DIRECTOR_LOOK, { blink: frame % 61 === 0 });
      R(C.mac, dx - 3, m.y + 43, 16, 5); R(C.macSh, dx - 3, m.y + 47, 16, 1);
      if (state.loaded) drawTag(P, dx + 14, m.y + 24, 'директор', false, 40);
      hits.push({ kind: 'director', x: dx - 8, y: m.y + 18, w: 26, h: 34 });
      // рабочие места
      state.agents.forEach((a, i) => {
        const seat = state.seats.get(a.id);
        const actor = state.actors.get(a.id);
        const hot = state.hover && state.hover.agent && state.hover.agent.id === a.id;
        const lit = state.highlight === a.id && frame % 6 < 4;
        if (hot || lit) { const h = seat.hit; const col = lit ? C.yellow : 'rgba(255,255,255,.75)'; R(col, h.x, h.y, h.w, 1); R(col, h.x, h.y + h.h - 1, h.w, 1); R(col, h.x, h.y, 1, h.h); R(col, h.x + h.w - 1, h.y, 1, h.h); }
        drawSeat(P, a, seat, actor, frame, i);
        hits.push({ kind: 'agent', agent: a, ...seat.hit });
      });
      // те, кто на ногах: дальние рисуются раньше
      const walkers = state.agents.map((a) => ({ a, actor: state.actors.get(a.id) })).filter((w) => w.actor.pose === 'walk').sort((p, q) => p.actor.y - q.actor.y);
      for (const { a, actor } of walkers) {
        const moving = actor.path.length > 0;
        drawStanding(R, actor.x, actor.y, lookOf(a), { step: moving ? 1 + (Math.floor(now / 160) % 2) : 0, back: moving && actor.up, blink: frame % 47 === 0 });
        if (!moving) drawBubble(R, Math.round(actor.x), Math.round(actor.y) - 22, a.state === 'error' ? 'error' : 'coffee', frame);
        if (actor.mode === 'away') drawTag(P, Math.round(actor.x), Math.round(actor.y) + 2, a.name, false, 40, true);
        hits.push({ kind: 'agent', agent: a, x: actor.x - 7, y: actor.y - 24, w: 14, h: 28 });
      }
      // общий офис: люди, открывшие страницу, стоят у лаунжа — правее ковра, в два ряда
      if (state.people.length) {
        const g = L.rug;
        const x0 = g.x + g.w + 18;
        const perRow = Math.max(1, Math.floor((L.kitchen.x - 10 - x0) / 30) + 1);
        const room = perRow * 2;
        const shown = state.people.slice(0, state.people.length > room ? room - 1 : room);
        shown.forEach((p, i) => {
          const x = x0 + (i % perRow) * 30;
          const y = g.y + 22 + Math.floor(i / perRow) * 28;
          drawStanding(R, x, y, lookOf({ id: `person:${p.id}` }), { blink: (frame + i * 7) % 53 === 0 });
          drawTag(P, x, y + 2, p.me ? 'вы' : p.name, false, 28, true);
          hits.push({ kind: 'person', person: p, x: x - 7, y: y - 24, w: 14, h: 28 });
        });
        if (state.people.length > shown.length) drawTag(P, x0 + ((room - 1) % perRow) * 30, g.y + 22 + 28 - 8, `+${state.people.length - shown.length}`, true, 28, true);
      }
      if (!state.agents.length && state.loaded) P.S('Здесь пока никто не работает', L.deskX0 + 4, L.deskY0 - 16, '#5c574f', 7);
      state.hits = hits;
    }

    function render(now) {
      if (state.destroyed) return;
      state.raf = requestAnimationFrame(render);
      const dt = Math.min(0.1, Math.max(0, (now - (state.lastTick || now)) / 1000));
      state.lastTick = now;
      if (!state.reduced && now - state.lastFrameAt >= FRAME_MS) { state.frame++; state.lastFrameAt = now; state.dirty = true; }
      if (state.highlight && now > state.highlightUntil) { state.highlight = ''; state.dirty = true; }
      if (stepActors(dt)) state.dirty = true;
      if (!state.dirty) return;
      state.dirty = false;
      draw(now);
    }

    /* ---------- управление ---------- */

    function setData({ floors = [], directorState = 'free', stats = null } = {}) {
      const first = !state.loaded;
      state.loaded = floors.length > 0;
      state.floors = floors.length ? floors : DEFAULT_FLOORS;
      state.byFloor = new Map(state.floors.map((f) => [f.n, f.agents || []]));
      state.directorState = directorState;
      if (stats) state.stats = stats;
      // размер пересчитывается всегда: при создании сцены обёртка могла быть скрыта (ширина 0)
      rebuild({ instant: first });
    }

    function setStats(stats) { state.stats = stats || state.stats; state.dirty = true; }

    /** Люди общего офиса: [{ id, name, me }]. Рисуются поверх зала, раскладку не меняют. */
    function setPeople(people) { state.people = Array.isArray(people) ? people : []; state.dirty = true; }

    function showFacade() {
      state.view = 'facade';
      state.floor = null;
      state.hover = null;
      rebuild({ instant: true });
    }

    function goToFloor(n) {
      if (!state.floors.some((f) => f.n === n)) return;
      state.view = 'floor';
      state.floor = n;
      state.hover = null;
      rebuild({ instant: true });
    }

    function highlight(agentId) {
      state.highlight = agentId;
      state.highlightUntil = performance.now() + 4000;
      state.dirty = true;
    }

    function hitAt(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      const L = state.layout;
      if (!L || !rect.width) return null;
      const localX = (clientX - rect.left) * L.W / rect.width;
      const localY = (clientY - rect.top) * L.H / rect.height;
      let found = null;
      for (const h of state.hits) if (localX >= h.x && localX <= h.x + h.w && localY >= h.y && localY <= h.y + h.h) found = h;
      return found;
    }

    const keyOf = (hit) => (hit ? `${hit.kind}:${hit.agent ? hit.agent.id : ''}` : '');
    function onMove(e) {
      const hit = hitAt(e.clientX, e.clientY);
      if (keyOf(hit) !== keyOf(state.hover)) state.dirty = true;
      state.hover = hit;
      canvas.style.cursor = hit ? 'pointer' : 'default';
      onHover(hit, e);
    }
    function onLeave() { state.hover = null; state.dirty = true; onHover(null, null); }
    function onTap(e) {
      const hit = hitAt(e.clientX, e.clientY);
      if (hit) onClick(hit, e);
    }
    canvas.addEventListener('mousemove', onMove);
    canvas.addEventListener('mouseleave', onLeave);
    canvas.addEventListener('click', onTap);

    let resizeTimer = 0;
    const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(applySize, 120); };
    window.addEventListener('resize', onResize);
    // смена темы платформы и времени суток — перерисовать неподвижный слой
    const themeWatch = new MutationObserver(() => { state.bgKey = ''; state.dirty = true; });
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const sunTimer = setInterval(() => { state.dirty = true; }, 30000);

    rebuild({ instant: true });
    state.raf = requestAnimationFrame(render);

    return {
      setData, setStats, setPeople, showFacade, goToFloor, highlight,
      get view() { return state.view; },
      get floor() { return state.floor; },
      get floors() { return state.floors; },
      get layout() { return state.layout; },
      get actors() { return state.actors; },
      lookOf,
      resize: applySize,
      /** Один кадр без ожидания rAF — для проверок в скрытой вкладке. */
      renderNow() { state.frame++; stepActors(0.1); state.dirty = false; draw(performance.now()); },
      destroy() {
        state.destroyed = true;
        cancelAnimationFrame(state.raf);
        clearInterval(sunTimer);
        themeWatch.disconnect();
        canvas.removeEventListener('mousemove', onMove);
        canvas.removeEventListener('mouseleave', onLeave);
        canvas.removeEventListener('click', onTap);
        window.removeEventListener('resize', onResize);
      },
    };
  }

  window.PixelScene = { create, FLOOR_ORDER };
})();
