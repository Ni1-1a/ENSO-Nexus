'use strict';
/**
 * Сцена офиса на Canvas 2D (ТЗ, раздел 3): фасад здания в разрезе — пять
 * этажей, шахта лифта слева, холл с директором внизу; выбранный этаж
 * увеличивается на весь холст. Кабина лифта едет к этажу, потом камера
 * приближает этаж; при «уменьшить движение» всё происходит сразу.
 *
 * Логические пиксели умножаются на целый масштаб (image-rendering: pixelated).
 * Сцена ничего не знает о сервере: ей передают этажи с агентами, она отдаёт
 * наведение и клики через обратные вызовы. Горячие области считаются при
 * каждой отрисовке.
 */
(function () {
  const Sprites = window.PixelSprites;
  const Font = window.PixelFont;
  const PAL = Sprites.PALETTE;

  const FACADE_W = 320;
  const ROOF_H = 14;
  const FLOOR_H = 46;
  const HALL_H = 60;
  const GROUND_H = 6;
  const SHAFT_X = 4;
  const SHAFT_W = 26;
  const ROOM_X = SHAFT_X + SHAFT_W + 4;
  const FLOOR_ORDER = [5, 4, 3, 2, 1];
  const FACADE_H = ROOF_H + FLOOR_ORDER.length * FLOOR_H + HALL_H + GROUND_H;
  const MINI_SLOTS = 8;
  const FLOOR_VIEW_H = 150;
  const CELL = 40;
  const CELL_X0 = 30;
  const FRAME_MS = 80;

  const lerp = (a, b, t) => a + (b - a) * t;
  const easeOut = (t) => 1 - (1 - t) * (1 - t);
  const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2);

  /** y верхней кромки этажа на фасаде (n = 5…1, 0 — холл). */
  function floorTop(n) {
    if (n === 0) return ROOF_H + FLOOR_ORDER.length * FLOOR_H;
    const idx = FLOOR_ORDER.indexOf(n);
    return ROOF_H + (idx < 0 ? 0 : idx) * FLOOR_H;
  }
  function floorHeight(n) { return n === 0 ? HALL_H : FLOOR_H; }

  function create(canvas, { onHover = () => {}, onClick = () => {}, reducedMotion = false } = {}) {
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    const dprInt = Math.min(2, Math.max(1, Math.round(window.devicePixelRatio || 1)));
    const DEFAULT_FLOORS = [...FLOOR_ORDER, 0].map((n) => ({ n, name: n === 0 ? 'Холл' : '', who: '', agents: [] }));
    const state = {
      loaded: false, // до первого снимка данных здание — скелет: этажи без подписей «пусто» и без агентов (UI-12)
      view: 'facade', floor: null, floors: DEFAULT_FLOORS, byFloor: new Map(), looks: new Map(),
      frame: 1, lastFrameAt: 0, hits: [], hover: null, highlight: '', highlightUntil: 0,
      cabinFloor: 0, cabinY: floorTop(0) + 10, lift: null, zoom: null, doors: 0, doorsAnim: null,
      scale: 1, logicalW: FACADE_W, logicalH: FACADE_H, raf: 0, dirty: true, destroyed: false, reduced: !!reducedMotion,
    };

    function lookOf(agent) {
      if (!state.looks.has(agent.id)) state.looks.set(agent.id, Sprites.character(agent.id));
      return state.looks.get(agent.id);
    }

    /* ---------- размеры ---------- */

    function containerWidth() {
      const parent = canvas.parentElement;
      return Math.max(280, parent ? parent.clientWidth : canvas.clientWidth || 320);
    }

    function setSize(logicalW, logicalH, scale) {
      state.logicalW = logicalW;
      state.logicalH = logicalH;
      state.scale = scale;
      const u = scale * dprInt;
      canvas.width = Math.round(logicalW * u);
      canvas.height = Math.round(logicalH * u);
      canvas.style.width = `${Math.round(logicalW * scale)}px`;
      canvas.style.height = `${Math.round(logicalH * scale)}px`;
      ctx.imageSmoothingEnabled = false;
    }

    function facadeScale() { return Math.max(1, Math.min(4, Math.floor(containerWidth() / FACADE_W))); }
    function floorScale() { return Math.max(1, Math.min(3, Math.floor(containerWidth() / 360))); }

    function floorLogicalWidth(n, scale) {
      const agents = state.byFloor.get(n) || [];
      const need = CELL_X0 + Math.max(1, agents.length) * CELL + (n === 0 ? 3 * CELL + 20 : 20);
      return Math.max(Math.floor(containerWidth() / scale), need);
    }

    function applyView() {
      if (state.view === 'facade') {
        setSize(FACADE_W, FACADE_H, facadeScale());
        canvas.dataset.view = 'facade';
      } else {
        const scale = floorScale();
        setSize(floorLogicalWidth(state.floor, scale), FLOOR_VIEW_H, scale);
        canvas.dataset.view = 'floor';
      }
      state.dirty = true;
    }

    /* ---------- отрисовка фасада ---------- */

    function drawFacade(c, u, frame, hits) {
      const px = (color, x, y, w, h) => Sprites.px(c, color, x, y, w, h, u);
      px(PAL.paper, 0, 0, FACADE_W, FACADE_H);
      // небо-фон и земля
      px(PAL.wallAlt, 0, FACADE_H - GROUND_H, FACADE_W, GROUND_H);
      // корпус здания
      px(PAL.wallDark, SHAFT_X - 2, ROOF_H - 2, FACADE_W - SHAFT_X, FACADE_H - ROOF_H - GROUND_H + 4);
      // крыша
      px(PAL.slab, SHAFT_X - 4, ROOF_H - 4, FACADE_W - SHAFT_X + 2, 4);
      px(PAL.accentDark, 150, 2, 20, ROOF_H - 4);
      px(PAL.accent, 150, 2, 20, 2);
      // шахта лифта
      px(PAL.ink, SHAFT_X, ROOF_H, SHAFT_W, FACADE_H - ROOF_H - GROUND_H);
      for (let y = ROOF_H + 4; y < FACADE_H - GROUND_H; y += 8) px(PAL.gray3, SHAFT_X + 1, y, SHAFT_W - 2, 1);
      // этажи
      for (const n of [...FLOOR_ORDER, 0]) {
        const top = floorTop(n);
        const h = floorHeight(n);
        const floor = state.floors.find((f) => f.n === n);
        const agents = state.byFloor.get(n) || [];
        px(n % 2 ? PAL.wall : PAL.wallAlt, ROOM_X, top, FACADE_W - ROOM_X - 4, h - 2);
        px(PAL.slab, ROOM_X - 2, top + h - 2, FACADE_W - ROOM_X + 2, 2);
        // дверь лифта на этаже
        Sprites.drawLiftDoors(c, SHAFT_X + SHAFT_W + 1, top + h - 24, u, { open: state.cabinFloor === n && !state.lift ? 2 : 0 });
        if (n === 0) {
          drawHallFacade(c, u, top, frame, hits, floor);
        } else {
          // окна на задней стене
          for (let windowX = ROOM_X + 100; windowX < FACADE_W - 30; windowX += 44) Sprites.drawWindow(c, windowX, top + 6, 14, 10, u, { lit: agents.length > 0 });
          // табличка этажа
          Font.draw(c, String(n), (ROOM_X + 6) * u, (top + 6) * u, PAL.ink, u * 2);
          Font.draw(c, Font.fit(floor ? floor.name : `Этаж ${n}`, 56), (ROOM_X + 20) * u, (top + 8) * u, PAL.ink, u);
          if (state.loaded) Font.draw(c, agents.length ? `${agents.length} ${plural(agents.length)}` : 'пусто', (ROOM_X + 20) * u, (top + 18) * u, PAL.gray3, u);
          // мини-персонажи
          const shown = agents.slice(0, MINI_SLOTS);
          shown.forEach((a, i) => {
            const agentX = ROOM_X + 92 + i * 16;
            const agentY = top + h - 20;
            Sprites.drawMini(c, lookOf(a), agentX, agentY, u, { state: a.state, frame: frame + i * 7 });
            if (state.highlight === a.id && frame % 2 === 0) px(PAL.yellow, agentX - 1, agentY - 5, 14, 1);
            hits.push({ kind: 'agent', agent: a, x: agentX, y: agentY - 4, w: 13, h: 18 });
          });
          if (agents.length > MINI_SLOTS) Font.draw(c, `+${agents.length - MINI_SLOTS}`, (ROOM_X + 92 + MINI_SLOTS * 16 + 2) * u, (top + h - 14) * u, PAL.ink, u);
          hits.push({ kind: 'floor', floor: n, x: ROOM_X, y: top, w: FACADE_W - ROOM_X - 4, h: h - 2, below: true });
        }
      }
      // кабина лифта
      Sprites.drawCabin(c, SHAFT_X + 2, state.cabinY, u, SHAFT_W - 4, 36);
      hits.push({ kind: 'lift', x: SHAFT_X, y: ROOF_H, w: SHAFT_W, h: FACADE_H - ROOF_H - GROUND_H, below: true });
    }

    function drawHallFacade(c, u, top, frame, hits, floor) {
      const px = (color, x, y, w, h) => Sprites.px(c, color, x, y, w, h, u);
      px(PAL.wall, ROOM_X, top, FACADE_W - ROOM_X - 4, HALL_H - 2);
      px(PAL.woodLight, ROOM_X, top + HALL_H - 12, FACADE_W - ROOM_X - 4, 10);
      Font.draw(c, Font.fit(floor ? floor.name : 'Холл', 60), (ROOM_X + 6) * u, (top + 6) * u, PAL.ink, u);
      Font.draw(c, 'Директор здания', (ROOM_X + 6) * u, (top + 16) * u, PAL.gray3, u);
      Sprites.drawClock(c, ROOM_X + 70, top + 6, u, frame);
      Sprites.drawPlant(c, ROOM_X + 96, top + 32, u);
      Sprites.drawDoor(c, FACADE_W - 26, top + 26, u, { open: false });
      const dx = ROOM_X + 130;
      const dy = top + 14;
      Sprites.drawCharacter(c, Sprites.DIRECTOR_LOOK, dx, dy, u, { state: state.directorState || 'free', frame });
      Sprites.drawReception(c, dx - 6, dy + 24, u);
      hits.push({ kind: 'director', x: dx, y: dy, w: 32, h: 40 });
      // встроенные агенты Claude Code — в холле между директором и дверью
      const staff = hallStaff();
      staff.slice(0, 6).forEach((a, i) => {
        const agentX = ROOM_X + 172 + i * 14;
        const agentY = top + HALL_H - 26;
        Sprites.drawMini(c, lookOf(a), agentX, agentY, u, { state: a.state, frame: frame + i * 7 });
        if (state.highlight === a.id && frame % 2 === 0) px(PAL.yellow, agentX - 1, agentY - 5, 14, 1);
        hits.push({ kind: 'agent', agent: a, x: agentX, y: agentY - 4, w: 13, h: 18 });
      });
      hits.push({ kind: 'floor', floor: 0, x: ROOM_X, y: top, w: FACADE_W - ROOM_X - 4, h: HALL_H - 2, below: true });
    }

    /** Обитатели холла, кроме директора: встроенные агенты Claude Code. */
    function hallStaff() {
      return (state.byFloor.get(0) || []).filter((a) => a.source !== 'director');
    }

    function plural(n) {
      const r10 = n % 10;
      const r100 = n % 100;
      if (r10 === 1 && r100 !== 11) return 'агент';
      if (r10 >= 2 && r10 <= 4 && (r100 < 12 || r100 > 14)) return 'агента';
      return 'агентов';
    }

    /* ---------- отрисовка этажа крупно ---------- */

    function drawFloorView(c, u, frame, hits, n, logicalW) {
      const px = (color, x, y, w, h) => Sprites.px(c, color, x, y, w, h, u);
      const floor = state.floors.find((f) => f.n === n);
      const agents = state.byFloor.get(n) || [];
      px(n === 0 ? PAL.wall : (n % 2 ? PAL.wall : PAL.wallAlt), 0, 0, logicalW, FLOOR_VIEW_H);
      px(PAL.woodLight, 0, 104, logicalW, FLOOR_VIEW_H - 104);
      px(PAL.wood, 0, 104, logicalW, 1);
      for (let x = 0; x < logicalW; x += 24) px(PAL.wood, x, 118, 12, 1);
      // плинтус и потолочная полоса
      px(PAL.slab, 0, 0, logicalW, 2);
      // двери лифта слева
      Sprites.drawLiftDoors(c, 8, 80, u, { open: state.doors });
      Font.draw(c, 'лифт', 9 * u, 70 * u, PAL.gray3, u);
      // окна и постеры на задней стене — правее таблички этажа
      for (let windowX = 150; windowX < logicalW - 20; windowX += 72) Sprites.drawWindow(c, windowX, 20, 18, 14, u, { lit: true });
      for (let pxx = 190; pxx < logicalW - 20; pxx += 144) Sprites.drawPoster(c, pxx, 44, u, Math.floor(pxx / 144));
      Sprites.drawPlant(c, logicalW - 18, 90, u);
      // табличка этажа: номер крупно, название — под ним
      Font.draw(c, n === 0 ? 'Холл' : `Этаж ${n}`, 36 * u, 8 * u, PAL.ink, u * 2);
      if (n !== 0) Font.draw(c, Font.fit(floor ? floor.name : '', 100), 36 * u, 28 * u, PAL.gray3, u);
      if (n === 0) {
        const dx = CELL_X0 + 40;
        Sprites.drawCharacter(c, Sprites.DIRECTOR_LOOK, dx, 66, u, { state: state.directorState || 'free', frame });
        Sprites.drawReception(c, dx - 6, 92, u);
        Font.draw(c, 'Директор здания', dx * u, 112 * u, PAL.ink, u);
        hits.push({ kind: 'director', x: dx, y: 66, w: 32, h: 40 });
        // встроенные агенты Claude Code — за столами правее стойки директора
        hallStaff().forEach((a, i) => {
          const agentX = CELL_X0 + 3 * CELL + 20 + i * CELL; // правее подписи «Директор здания»
          const agentY = 70;
          if (state.highlight === a.id) { px(PAL.yellow, agentX - 2, agentY - 2, 36, 38); px(PAL.wall, agentX - 1, agentY - 1, 34, 36); }
          if (state.hover && state.hover.agent && state.hover.agent.id === a.id) px(PAL.white, agentX - 1, agentY - 1, 34, 36);
          Sprites.drawCharacter(c, lookOf(a), agentX, agentY, u, { state: a.state, frame: frame + i * 5 });
          const label = Font.fit(a.name, CELL - 4);
          Font.draw(c, label, (agentX + 16) * u - Math.round(Font.width(label) * u / 2), 107 * u, PAL.ink, u);
          hits.push({ kind: 'agent', agent: a, x: agentX, y: agentY, w: 32, h: 34 });
        });
        return;
      }
      agents.forEach((a, i) => {
        const agentX = CELL_X0 + i * CELL;
        const agentY = 70;
        const highlighted = state.highlight === a.id;
        if (highlighted) { px(PAL.yellow, agentX - 2, agentY - 2, 36, 38); px(n % 2 ? PAL.wall : PAL.wallAlt, agentX - 1, agentY - 1, 34, 36); }
        if (state.hover && state.hover.agent && state.hover.agent.id === a.id) px(PAL.white, agentX - 1, agentY - 1, 34, 36);
        Sprites.drawCharacter(c, lookOf(a), agentX, agentY, u, { state: a.state, frame: frame + i * 5 });
        const label = Font.fit(a.name, CELL - 4);
        Font.draw(c, label, (agentX + 16) * u - Math.round(Font.width(label) * u / 2), 107 * u, a.state === 'removed' || a.state === 'disabled' ? PAL.gray2 : PAL.ink, u);
        hits.push({ kind: 'agent', agent: a, x: agentX, y: agentY, w: 32, h: 34 });
      });
      if (!agents.length) {
        for (let i = 0; i < 4; i++) {
          const agentX = CELL_X0 + i * CELL;
          px(PAL.wood, agentX + 3, 93, 26, 2);
          px(PAL.wood, agentX + 4, 95, 2, 6);
          px(PAL.wood, agentX + 26, 95, 2, 6);
        }
        Font.draw(c, 'Здесь пока никто не работает', (CELL_X0 + 4) * u, 118 * u, PAL.gray3, u);
      }
    }

    /* ---------- главный цикл ---------- */

    function render(now) {
      if (state.destroyed) return;
      state.raf = requestAnimationFrame(render);
      if (!state.reduced && now - state.lastFrameAt >= FRAME_MS) { state.frame++; state.lastFrameAt = now; state.dirty = true; }
      if (state.highlight && now > state.highlightUntil) { state.highlight = ''; state.dirty = true; }
      if (state.lift) {
        const t = Math.min(1, (now - state.lift.start) / state.lift.duration);
        state.cabinY = lerp(state.lift.from, state.lift.to, easeInOut(t));
        state.dirty = true;
        if (t >= 1) { state.cabinFloor = state.lift.floor; const next = state.lift.then; state.lift = null; if (next) next(); }
      }
      if (state.doorsAnim) {
        const t = Math.min(1, (now - state.doorsAnim.start) / state.doorsAnim.duration);
        state.doors = Math.round(easeOut(t) * 6);
        state.dirty = true;
        if (t >= 1) state.doorsAnim = null;
      }
      if (state.zoom) {
        drawZoom(now);
        return;
      }
      if (!state.dirty) return;
      state.dirty = false;
      const u = state.scale * dprInt;
      const hits = [];
      if (state.view === 'facade') drawFacade(ctx, u, state.frame, hits);
      else drawFloorView(ctx, u, state.frame, hits, state.floor, state.logicalW);
      state.hits = hits;
    }

    /** Переход «камера приближает этаж»: этаж рисуется в оффскрине и растёт из своей рамки на фасаде. */
    function drawZoom(now) {
      const z = state.zoom;
      const t = Math.min(1, (now - z.start) / z.duration);
      const e = easeInOut(t);
      const u = state.scale * dprInt;
      drawFacade(ctx, u, state.frame, []);
      const from = z.from; // рамка этажа на фасаде, логические px
      const drawX = lerp(from.x, 0, e) * u;
      const drawY = lerp(from.y, 0, e) * u;
      const drawW = lerp(from.w, FACADE_W, e) * u;
      const drawH = lerp(from.h, FACADE_H, e) * u;
      ctx.globalAlpha = Math.min(1, 0.2 + e);
      ctx.drawImage(z.offscreen, drawX, drawY, drawW, drawH);
      ctx.globalAlpha = 1;
      if (t >= 1) { state.zoom = null; z.then(); }
    }

    function renderOffscreenFloor(n) {
      const off = document.createElement('canvas');
      const scale = floorScale();
      const w = floorLogicalWidth(n, scale);
      const u = scale * dprInt;
      off.width = w * u;
      off.height = FLOOR_VIEW_H * u;
      const c = off.getContext('2d');
      c.imageSmoothingEnabled = false;
      drawFloorView(c, u, state.frame, [], n, w);
      return off;
    }

    /* ---------- управление ---------- */

    function setData({ floors = [], directorState = 'free' } = {}) {
      state.loaded = floors.length > 0;
      state.floors = floors;
      state.byFloor = new Map(floors.map((f) => [f.n, f.agents || []]));
      state.directorState = directorState;
      // размер пересчитывается всегда: при создании сцены обёртка могла быть скрыта (ширина 0)
      applyView();
      state.dirty = true;
    }

    function showFacade() {
      state.zoom = null;
      state.lift = null;
      state.view = 'facade';
      state.floor = null;
      state.hover = null;
      applyView();
    }

    function goToFloor(n, { animate = true } = {}) {
      if (!state.floors.some((f) => f.n === n)) return;
      const instant = state.reduced || !animate;
      const finish = () => {
        state.view = 'floor';
        state.floor = n;
        state.hover = null;
        applyView();
        state.doors = 0;
        if (!instant) state.doorsAnim = { start: performance.now(), duration: 260 }; else state.doors = 6;
      };
      if (instant) { state.cabinFloor = n; state.cabinY = floorTop(n) + floorHeight(n) - 40; finish(); return; }
      if (state.view !== 'facade') { state.view = 'facade'; state.floor = null; applyView(); }
      const targetY = floorTop(n) + floorHeight(n) - 40;
      const distance = Math.abs(targetY - state.cabinY);
      const zoomStep = () => {
        const offscreen = renderOffscreenFloor(n);
        state.zoom = { start: performance.now(), duration: 320, offscreen, from: { x: ROOM_X, y: floorTop(n), w: FACADE_W - ROOM_X - 4, h: floorHeight(n) }, then: finish };
      };
      if (distance < 1) { zoomStep(); return; }
      state.lift = { start: performance.now(), duration: Math.max(220, Math.min(760, distance * 4)), from: state.cabinY, to: targetY, floor: n, then: zoomStep };
    }

    function highlight(agentId) {
      state.highlight = agentId;
      state.highlightUntil = performance.now() + 4000;
      state.dirty = true;
    }

    function hitAt(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      const localX = (clientX - rect.left) / state.scale;
      const localY = (clientY - rect.top) / state.scale;
      let found = null;
      for (const h of state.hits) {
        if (localX >= h.x && localX <= h.x + h.w && localY >= h.y && localY <= h.y + h.h) {
          if (!found || (found.below && !h.below)) found = h;
        }
      }
      return found;
    }

    function onMove(e) {
      const hit = hitAt(e.clientX, e.clientY);
      const key = hit ? `${hit.kind}:${hit.agent ? hit.agent.id : hit.floor ?? ''}` : '';
      const prevKey = state.hover ? `${state.hover.kind}:${state.hover.agent ? state.hover.agent.id : state.hover.floor ?? ''}` : '';
      state.hover = hit;
      if (key !== prevKey) state.dirty = true;
      canvas.style.cursor = hit && !hit.below ? 'pointer' : (hit ? 'zoom-in' : 'default');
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
    const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => applyView(), 120); };
    window.addEventListener('resize', onResize);

    applyView();
    state.raf = requestAnimationFrame(render);

    return {
      setData, showFacade, goToFloor, highlight,
      get view() { return state.view; },
      get floor() { return state.floor; },
      get floors() { return state.floors; },
      lookOf,
      resize: applyView,
      /** Один кадр без ожидания rAF — для проверок в скрытой вкладке. */
      renderNow() { state.dirty = true; render(performance.now() + FRAME_MS); },
      destroy() {
        state.destroyed = true;
        cancelAnimationFrame(state.raf);
        canvas.removeEventListener('mousemove', onMove);
        canvas.removeEventListener('mouseleave', onLeave);
        canvas.removeEventListener('click', onTap);
        window.removeEventListener('resize', onResize);
      },
    };
  }

  window.PixelScene = { create, FACADE_W, FACADE_H, FLOOR_VIEW_H, FLOOR_ORDER };
})();
