'use strict';
/**
 * Пиксельная графика офиса (ТЗ, раздел 3): палитра до 32 цветов, персонажи
 * 32×32, детерминированный облик из идентификатора агента, предметы
 * интерьера. Всё оригинальное и процедурное — ни одного чужого спрайта.
 * Рисование прямоугольниками через ctx.fillRect с целым масштабом u.
 *
 * Состояния персонажа: free (сидит, моргает), working (печатает, над
 * головой индикатор), error (красный значок), new (жёлтая звезда), removed
 * и disabled (серый). Все значки дублируют смысл формой, а не только цветом.
 */
(function () {
  /* ---------- палитра: 32 цвета ---------- */
  const P = {
    ink: '#26211b', paper: '#f3efe6', white: '#fdfbf4',
    wall: '#e6dac4', wallAlt: '#d8c8ad', wallDark: '#b5a58c', slab: '#7d6b55',
    accent: '#b95740', accentDark: '#8f3b2b',
    wood: '#8b5a2b', woodLight: '#c08a4e',
    glass: '#9ec3d6', screenOn: '#d2ecf4', screenOff: '#3b4a55', screenWork: '#bfe3c7',
    skin1: '#f1c9a5', skin2: '#d9a070', skin3: '#9a6540',
    hair1: '#2b1d14', hair2: '#7a4b2a', hair3: '#c9a24f', hair4: '#8c8c8c',
    shirt1: '#4a6b8a', shirt2: '#4f7d58', shirt3: '#b95740', shirt4: '#b07e36', shirt5: '#6d5a9e', shirt6: '#3f7f8c',
    pants: '#3b3a48', red: '#a93e2c', yellow: '#e8c547',
    gray1: '#bdb5a8', gray2: '#8c8578', gray3: '#5c574f',
    plant: '#5c8a4a', plantDark: '#3d6b33', metal: '#a9a39a',
  };
  const SKINS = [P.skin1, P.skin2, P.skin3];
  const HAIRS = [P.hair1, P.hair2, P.hair3, P.hair4];
  const SHIRTS = [P.shirt1, P.shirt2, P.shirt3, P.shirt4, P.shirt5, P.shirt6];
  const HAIR_STYLES = ['short', 'long', 'bun', 'cap', 'bald', 'curly'];
  const DIRECTOR_LOOK = { skin: P.skin2, hair: P.hair4, hairStyle: 'short', shirt: P.ink, pants: P.pants, glasses: true, tie: true, beard: false };

  /* ---------- детерминированный облик ---------- */

  function seedFrom(id) {
    let h = 2166136261;
    for (const ch of String(id || '')) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
    return h || 1;
  }

  function rng(seed) {
    let s = seed >>> 0;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  }

  function character(id) {
    if (id === 'director') return DIRECTOR_LOOK;
    const r = rng(seedFrom(id));
    const pick = (list) => list[Math.floor(r() * list.length)];
    return {
      skin: pick(SKINS), hair: pick(HAIRS), hairStyle: pick(HAIR_STYLES), shirt: pick(SHIRTS), pants: P.pants,
      glasses: r() < 0.3, tie: r() < 0.15, beard: r() < 0.2,
    };
  }

  /* ---------- примитивы ---------- */

  /** Прямоугольник в логических пикселях. */
  function px(ctx, color, x, y, w, h, u) {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x * u), Math.round(y * u), Math.round(w * u), Math.round(h * u));
  }

  function gray(color) {
    // серый эквивалент по яркости — для удалённых и отключённых
    const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
    if (!m) return P.gray2;
    const l = (parseInt(m[1], 16) * 0.3 + parseInt(m[2], 16) * 0.59 + parseInt(m[3], 16) * 0.11);
    return l > 170 ? P.gray1 : l > 90 ? P.gray2 : P.gray3;
  }

  /* ---------- персонаж 32×32 за столом ---------- */

  /**
   * ctx — контекст, look — облик, x,y — левый верхний угол клетки 32×32 в
   * логических пикселях, u — размер пикселя, opts: state, frame, label.
   */
  function drawCharacter(ctx, look, x, y, u, { state = 'free', frame = 0 } = {}) {
    const mute = state === 'removed' || state === 'disabled';
    const c = (color) => (mute ? gray(color) : color);
    const working = state === 'working';
    const blink = !working && frame % 48 === 0;
    // стол
    px(ctx, c(P.wood), x + 3, y + 23, 26, 2, u);
    px(ctx, c(P.woodLight), x + 3, y + 22, 26, 1, u);
    px(ctx, c(P.wood), x + 4, y + 25, 2, 6, u);
    px(ctx, c(P.wood), x + 26, y + 25, 2, 6, u);
    // кресло (спинка видна за плечами)
    px(ctx, c(P.gray3), x + 6, y + 12, 14, 2, u);
    px(ctx, c(P.gray3), x + 6, y + 14, 2, 8, u);
    px(ctx, c(P.gray3), x + 18, y + 14, 2, 8, u);
    // туловище
    px(ctx, c(look.shirt), x + 8, y + 14, 10, 9, u);
    px(ctx, c(look.skin), x + 12, y + 13, 2, 1, u); // шея
    if (look.tie) px(ctx, c(P.accentDark), x + 12, y + 15, 2, 5, u);
    // голова 8×8
    px(ctx, c(look.skin), x + 9, y + 5, 8, 8, u);
    // причёска
    const hair = c(look.hair);
    switch (look.hairStyle) {
      case 'long': px(ctx, hair, x + 8, y + 4, 10, 3, u); px(ctx, hair, x + 8, y + 7, 1, 7, u); px(ctx, hair, x + 17, y + 7, 1, 7, u); break;
      case 'bun': px(ctx, hair, x + 9, y + 4, 8, 2, u); px(ctx, hair, x + 11, y + 2, 4, 2, u); break;
      case 'cap': px(ctx, c(P.shirt6), x + 8, y + 4, 10, 2, u); px(ctx, c(P.shirt6), x + 9, y + 3, 8, 1, u); px(ctx, c(P.shirt6), x + 16, y + 6, 3, 1, u); break;
      case 'bald': px(ctx, hair, x + 9, y + 5, 1, 2, u); px(ctx, hair, x + 16, y + 5, 1, 2, u); break;
      case 'curly': px(ctx, hair, x + 8, y + 3, 10, 3, u); px(ctx, hair, x + 8, y + 6, 1, 2, u); px(ctx, hair, x + 17, y + 6, 1, 2, u); px(ctx, hair, x + 10, y + 2, 6, 1, u); break;
      default: px(ctx, hair, x + 9, y + 4, 8, 2, u); px(ctx, hair, x + 8, y + 5, 1, 2, u); px(ctx, hair, x + 17, y + 5, 1, 2, u);
    }
    // глаза и очки
    if (blink) { px(ctx, c(P.ink), x + 10, y + 9, 2, 1, u); px(ctx, c(P.ink), x + 14, y + 9, 2, 1, u); } else { px(ctx, c(P.ink), x + 11, y + 8, 1, 2, u); px(ctx, c(P.ink), x + 14, y + 8, 1, 2, u); }
    if (look.glasses) { px(ctx, c(P.gray3), x + 10, y + 8, 3, 1, u); px(ctx, c(P.gray3), x + 13, y + 8, 3, 1, u); px(ctx, c(P.gray3), x + 10, y + 10, 3, 1, u); px(ctx, c(P.gray3), x + 13, y + 10, 3, 1, u); }
    if (look.beard) px(ctx, hair, x + 10, y + 12, 6, 1, u);
    // рот
    px(ctx, c(P.accentDark), x + 12, y + 11, 2, 1, u);
    // руки: печатает — лежат на столе и шевелятся, иначе на коленях
    const hand = c(look.skin);
    if (working) {
      const shift = frame % 8 < 4 ? 0 : 1;
      px(ctx, hand, x + 7 + shift, y + 21, 2, 1, u);
      px(ctx, hand, x + 17 - shift, y + 21, 2, 1, u);
    } else {
      px(ctx, hand, x + 7, y + 20, 2, 2, u);
      px(ctx, hand, x + 17, y + 20, 2, 2, u);
    }
    // монитор справа на столе
    px(ctx, c(P.gray3), x + 20, y + 14, 8, 7, u);
    const screen = working ? (frame % 16 < 8 ? P.screenWork : P.screenOn) : (state === 'free' || state === 'new' || state === 'error' ? P.screenOn : P.screenOff);
    px(ctx, mute ? P.gray1 : screen, x + 21, y + 15, 6, 5, u);
    px(ctx, c(P.gray3), x + 23, y + 21, 2, 1, u);
    // значки состояния
    if (state === 'working') {
      const dots = Math.floor(frame / 10) % 4;
      px(ctx, P.white, x + 19, y + 1, 11, 5, u);
      px(ctx, P.ink, x + 19, y + 6, 2, 1, u);
      for (let i = 0; i < dots; i++) px(ctx, P.ink, x + 21 + i * 3, y + 3, 1, 1, u);
    } else if (state === 'error') {
      px(ctx, P.red, x + 20, y + 0, 5, 7, u);
      px(ctx, P.white, x + 22, y + 1, 1, 3, u);
      px(ctx, P.white, x + 22, y + 5, 1, 1, u);
    } else if (state === 'new') {
      drawStar(ctx, x + 2, y + 1, u, P.yellow);
    }
  }

  function drawStar(ctx, x, y, u, color) {
    px(ctx, color, x + 2, y + 0, 1, 5, u);
    px(ctx, color, x + 0, y + 2, 5, 1, u);
    px(ctx, color, x + 1, y + 1, 3, 3, u);
  }

  /** Маленький силуэт для фасада (12×16): голова, тело, монитор. */
  function drawMini(ctx, look, x, y, u, { state = 'free', frame = 0 } = {}) {
    const mute = state === 'removed' || state === 'disabled';
    const c = (color) => (mute ? gray(color) : color);
    px(ctx, c(P.wood), x, y + 11, 12, 1, u);
    px(ctx, c(look.shirt), x + 3, y + 6, 5, 5, u);
    px(ctx, c(look.skin), x + 3, y + 2, 5, 4, u);
    px(ctx, c(look.hair), x + 3, y + 1, 5, 1, u);
    px(ctx, c(P.gray3), x + 8, y + 7, 4, 4, u);
    px(ctx, mute ? P.gray1 : (state === 'working' && frame % 16 < 8 ? P.screenWork : P.screenOn), x + 9, y + 8, 2, 2, u);
    if (state === 'error') px(ctx, P.red, x + 9, y + 1, 2, 4, u);
    if (state === 'new') px(ctx, P.yellow, x + 0, y + 1, 2, 2, u);
    if (state === 'working') { px(ctx, P.white, x + 8, y - 3, 5, 3, u); if (frame % 20 < 10) px(ctx, P.ink, x + 9, y - 2, 1, 1, u); }
  }

  /** Портрет 64×64 для карточки: тот же облик, увеличенный, на бумаге. */
  function drawPortrait(canvas, look, { state = 'free' } = {}) {
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    px(ctx, P.paper, 0, 0, 32, 32, 2);
    px(ctx, P.wall, 0, 0, 32, 20, 2);
    px(ctx, P.wallAlt, 0, 20, 32, 12, 2);
    drawCharacter(ctx, look, 0, 0, 2, { state, frame: 1 });
  }

  /* ---------- интерьер ---------- */

  function drawWindow(ctx, x, y, w, h, u, { lit = true } = {}) {
    px(ctx, P.wallDark, x - 1, y - 1, w + 2, h + 2, u);
    px(ctx, lit ? P.glass : P.screenOff, x, y, w, h, u);
    px(ctx, P.wallDark, x + Math.floor(w / 2), y, 1, h, u);
    px(ctx, P.wallDark, x, y + Math.floor(h / 2), w, 1, u);
    px(ctx, P.white, x + 1, y + 1, 1, Math.max(1, h - 3), u);
  }

  function drawPlant(ctx, x, y, u) {
    px(ctx, P.accentDark, x + 2, y + 10, 6, 5, u);
    px(ctx, P.accent, x + 1, y + 9, 8, 1, u);
    px(ctx, P.plant, x + 1, y + 3, 8, 6, u);
    px(ctx, P.plantDark, x + 3, y + 1, 4, 3, u);
    px(ctx, P.plant, x + 4, y + 0, 2, 1, u);
    px(ctx, P.plantDark, x + 0, y + 5, 2, 2, u);
    px(ctx, P.plantDark, x + 8, y + 5, 2, 2, u);
  }

  function drawPoster(ctx, x, y, u, variant) {
    px(ctx, P.white, x, y, 10, 12, u);
    px(ctx, P.ink, x, y, 10, 1, u);
    if (variant % 2) { px(ctx, P.accent, x + 2, y + 3, 6, 6, u); px(ctx, P.yellow, x + 4, y + 5, 2, 2, u); } else { px(ctx, P.shirt1, x + 2, y + 2, 6, 3, u); px(ctx, P.plant, x + 2, y + 6, 6, 4, u); }
  }

  function drawDoor(ctx, x, y, u, { open = false } = {}) {
    px(ctx, P.wallDark, x - 1, y - 1, 14, 21, u);
    px(ctx, open ? P.ink : P.woodLight, x, y, 12, 20, u);
    if (!open) px(ctx, P.yellow, x + 9, y + 10, 1, 1, u);
  }

  function drawLiftDoors(ctx, x, y, u, { open = 0 } = {}) {
    // open: 0..6 — ширина проёма
    px(ctx, P.metal, x - 1, y - 1, 16, 22, u);
    px(ctx, P.ink, x, y, 14, 20, u);
    px(ctx, P.gray1, x, y, 7 - open, 20, u);
    px(ctx, P.gray1, x + 7 + open, y, 7 - open, 20, u);
    px(ctx, P.gray2, x + 6 - open, y, 1, 20, u);
    px(ctx, P.gray2, x + 7 + open, y, 1, 20, u);
  }

  function drawCabin(ctx, x, y, u, w, h) {
    px(ctx, P.metal, x, y, w, h, u);
    px(ctx, P.gray1, x + 1, y + 1, w - 2, h - 2, u);
    px(ctx, P.yellow, x + 2, y + 2, w - 4, 1, u);
    px(ctx, P.gray2, x + Math.floor(w / 2), y + 1, 1, h - 2, u);
  }

  function drawReception(ctx, x, y, u) {
    px(ctx, P.accentDark, x, y + 6, 40, 10, u);
    px(ctx, P.accent, x, y + 5, 40, 1, u);
    px(ctx, P.white, x + 3, y + 8, 34, 2, u);
    px(ctx, P.woodLight, x + 2, y + 16, 36, 1, u);
  }

  function drawClock(ctx, x, y, u, frame) {
    px(ctx, P.white, x, y, 7, 7, u);
    px(ctx, P.ink, x + 3, y + 1, 1, 3, u);
    const m = Math.floor(frame / 30) % 4;
    const dx = [1, 0, -1, 0][m];
    const dy = [0, 1, 0, -1][m];
    px(ctx, P.accent, x + 3 + dx, y + 3 + dy, 1, 1, u);
  }

  window.PixelSprites = {
    PALETTE: P, seedFrom, rng, character, px, gray,
    drawCharacter, drawMini, drawPortrait, drawStar, drawWindow, drawPlant, drawPoster, drawDoor, drawLiftDoors, drawCabin, drawReception, drawClock,
    DIRECTOR_LOOK,
  };
})();
