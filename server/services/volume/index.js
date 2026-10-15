'use strict';
/**
 * «Объём здания»: объёмная модель варианта посадки.
 *
 * Три шага, у каждого своя ответственность:
 *  1. draft  — модель (LLM) по брифу и картинкам-референсам ПОДСКАЗЫВАЕТ
 *     параметры (этажность, высота этажа, фасад, уступы) с источником и
 *     уверенностью. Ни одна подсказка не применяется без подтверждения человека.
 *  2. create — подтверждённая спецификация → геометрия, ТЭП и сверка с
 *     предельной высотой считаются кодом (spec.js); изометрия рисуется кодом;
 *     запись сохраняется, сборка в Blender ставится в очередь.
 *  3. Blender без окна (blender.js + build.py) выдавливает готовые полигоны,
 *     рендерит и выгружает glTF/OBJ/.blend. Нет Blender — запись живёт со
 *     статусом «без Blender», изометрия и ТЭП всё равно на месте.
 *
 * Правило платформы: координаты считает код, модель — только смыслы.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../../config');
const { db, now } = require('../../db');
const adapter = require('../claude/adapter');
const registry = require('../ai/registry');
const prompts = require('../prompts');
const pipeline = require('../pipeline');
const spec = require('./spec');
const blender = require('./blender');

const STATUS_LABELS = {
  queued: 'в очереди на сборку',
  building: 'собирается в Blender',
  done: 'собрана',
  failed: 'сборка не удалась',
  no_blender: 'без Blender: только схема и ТЭП',
};

const FILE_NAMES = ['iso.png', 'persp.png', 'model.glb', 'model.obj', 'model.mtl', 'model.blend', 'scheme.svg', 'build.log', 'payload.json'];

function dirOf(sessionId, modelId) {
  return path.join(config.dataDir, 'outputs', sessionId, 'volume', modelId);
}

/* ---------------- подсказки модели ---------------- */

const IMAGE_MAGIC = [
  { type: 'image/png', test: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { type: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: 'image/webp', test: (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
];
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

/** Картинки-референсы: только PNG/JPEG/WebP по сигнатуре, не больше четырёх, до 6 МБ каждая. */
function checkImages(files) {
  const errors = [];
  const images = [];
  for (const f of files || []) {
    const name = String(f.originalname || 'изображение');
    if (images.length >= MAX_IMAGES) { errors.push(`${name}: больше ${MAX_IMAGES} картинок не принимается`); continue; }
    if (!f.buffer || f.buffer.length > MAX_IMAGE_BYTES) { errors.push(`${name}: больше 6 МБ`); continue; }
    const kind = IMAGE_MAGIC.find((m) => m.test(f.buffer));
    if (!kind) { errors.push(`${name}: не PNG, JPEG или WebP (по содержимому)`); continue; }
    images.push({ name, media: kind.type, buffer: f.buffer });
  }
  return { images, errors };
}

function variantFacts(variant, site) {
  const m = (variant && variant.metrics) || {};
  const lines = [
    `Вариант № ${variant.number}: форма «${m.shapeLabel || 'прямоугольник'}», площадь пятна ${m.areaM2} м², габарит ${m.width} × ${m.length} м, поворот ${m.rotationDeg}°.`,
    m.floors ? `Этажность из требований: ${m.floors}.` : 'Этажность в требованиях не задана.',
    Number.isFinite(m.corners) ? `Углов в контуре: ${m.corners}${m.orthogonal === false ? ', есть непрямые' : ''}.` : '',
    site && site.parcel && site.parcel.properties && site.parcel.properties.areaM2 ? `Площадь участка: ${site.parcel.properties.areaM2} м².` : '',
    m.access && m.access.label ? `Подъезд пожарной техники: ${m.access.label}.` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

function attributesBlock(attributes) {
  const list = (attributes || []).filter((a) => a && a.kind);
  if (!list.length) return '';
  return list.map((a) => `- ${a.explain || `${a.kind}: ${a.value} ${a.unit || ''}`} (основание: ${a.basis || 'не названо'}; статус: ${a.status || '—'})`).join('\n');
}

/**
 * Подсказки параметров по брифу и картинкам. Картинки идут только модели со зрением —
 * иначе честный отказ: подсказать «по картинке», не видя её, нельзя.
 */
async function draft(sessionId, { session, variant, site, attributes = [], brief = '', images = [], signal = null }) {
  const route = adapter.effectiveProvider(session);
  adapter.checkBudget(session);
  const vision = registry.supports(route, 'vision');
  if (images.length && !vision) {
    const err = new Error(`Выбранная модель (${adapter.resolveModel(route)}) не работает с изображениями: уберите картинки или выберите модель со зрением в настройках.`);
    err.status = 422;
    throw err;
  }
  if (!String(brief || '').trim() && !images.length) {
    const err = new Error('Нужен бриф или хотя бы одна картинка-референс.');
    err.status = 422;
    throw err;
  }
  const messages = [{ role: 'user', content: `<variant_facts>\n${variantFacts(variant, site)}\n</variant_facts>` }];
  const attrs = attributesBlock(attributes);
  if (attrs) messages.push({ role: 'user', content: `<restriction_attributes>\n${attrs}\n</restriction_attributes>` });
  images.forEach((img, i) => {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: `<reference_image ${i + 1}>Картинка-референс ${i + 1}: «${img.name}».</reference_image ${i + 1}>` },
        { type: 'image', source: { type: 'base64', media_type: img.media, data: img.buffer.toString('base64') } },
      ],
    });
  });
  messages.push({ role: 'user', content: `<brief>\n${String(brief || '').trim() || 'Бриф не написан — подсказывай по картинкам и фактам варианта.'}\n</brief>` });

  pipeline.logEvent(sessionId, 'Объём: подсказки модели',
    `вариант ${variant.number}, картинок ${images.length}, модель ${adapter.resolveModel(route)}`);
  let out = await adapter.structuredCall({
    system: prompts.load('volume-spec'), messages, sessionId, route, signal,
    schema: spec.DRAFT_SCHEMA, schemaName: 'volume_spec_hints', maxTokens: 2500,
  });
  let parsed = adapter.tryParse(out.text || '');
  if (!parsed) {
    // Структурный вывод не дал JSON (локальная vision-модель с грамматикой
    // отвечает прозой или пустотой — живой прогон 07.10.2026 на qwen3-vl-8b).
    // Один повтор «просто JSON» без схемы — как у извлечения ограничений; то,
    // что вернула модель, уходит в журнал: молчаливого «не разобрано» не бывает.
    const head = String(out.text || '').trim().slice(0, 400) || '(пусто)';
    pipeline.logEvent(sessionId, 'Объём: ответ модели не разобран', `повтор без схемы; модель вернула: ${head}`, 'warn');
    out = await adapter.plainCall({
      system: `${prompts.load('volume-spec')}\n\n${prompts.load('tasks/json-only')}`, messages, sessionId, route, signal,
      maxTokens: 2500, internal: true,
    });
    parsed = adapter.tryParse(out.text || '');
  }
  let salvaged = false;
  if (!parsed) {
    // JSON пришёл, но повреждён (лишняя скобка после элемента массива):
    // подсказки вынимаются по одной, и об этом сказано в журнале и в ответе
    parsed = spec.salvageDraft(out.text || '');
    if (parsed) {
      salvaged = true;
      pipeline.logEvent(sessionId, 'Объём: ответ восстановлен из повреждённого JSON', `подсказок вынуто: ${parsed.hints.length}`, 'warn');
    }
  }
  if (!parsed) {
    const head = String(out.text || '').trim().slice(0, 200) || '(пусто)';
    const err = new Error(`Модель не вернула структурированный ответ и после повтора — повторите или смените модель. Начало ответа: ${head}`);
    err.status = 502;
    throw err;
  }
  const result = spec.processDraft(parsed);
  result.salvaged = salvaged;
  result.route = { provider: route.provider, model: adapter.resolveModel(route) };
  result.imagesSeen = images.length;
  result.truncated = !!out.truncated;
  if (result.anomalies.length) pipeline.logEvent(sessionId, 'Объём: аномалии во входе', result.anomalies.join('; '), 'warn');
  return result;
}

/* ---------------- модели ---------------- */

function rowToModel(row) {
  const j = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
  const files = j(row.files, {});
  return {
    id: row.id, sessionId: row.session_id, variantId: row.variant_id, variantNumber: row.variant_number,
    spec: j(row.spec, {}), tep: j(row.tep, []), checks: j(row.checks, []),
    assumptions: j(row.assumptions, []), warnings: j(row.warnings, []),
    status: row.status, statusLabel: STATUS_LABELS[row.status] || row.status,
    engine: row.engine || '', files, stats: j(row.stats, {}),
    note: row.note || '', createdBy: row.created_by || '', createdAt: row.created_at, finishedAt: row.finished_at || '',
    hasRender: !!files['iso.png'], hasGlb: !!files['model.glb'],
  };
}

function list(sessionId) {
  return db.prepare('SELECT * FROM volume_models WHERE session_id = ? ORDER BY created_at DESC').all(sessionId).map(rowToModel);
}

function get(sessionId, modelId) {
  const row = db.prepare('SELECT * FROM volume_models WHERE id = ? AND session_id = ?').get(modelId, sessionId);
  return row ? rowToModel(row) : null;
}

/** Последняя собранная модель варианта — для комплекта PDF. */
function latestForVariant(sessionId, variantId) {
  const row = db.prepare("SELECT * FROM volume_models WHERE session_id = ? AND variant_id = ? AND status IN ('done','no_blender','failed') ORDER BY created_at DESC LIMIT 1")
    .get(sessionId, variantId);
  return row ? rowToModel(row) : null;
}

function filePath(sessionId, modelId, name) {
  if (!FILE_NAMES.includes(name)) return null;
  const dir = dirOf(sessionId, modelId);
  const p = path.join(dir, name);
  if (!path.resolve(p).startsWith(path.resolve(dir) + path.sep)) return null;
  return fs.existsSync(p) ? p : null;
}

function remove(sessionId, modelId) {
  const row = db.prepare('SELECT id FROM volume_models WHERE id = ? AND session_id = ?').get(modelId, sessionId);
  if (!row) return false;
  db.prepare('DELETE FROM volume_models WHERE id = ?').run(modelId);
  try { fs.rmSync(dirOf(sessionId, modelId), { recursive: true, force: true }); } catch { /* файлов могло не быть */ }
  return true;
}

/**
 * Создать модель: спецификация → геометрия, ТЭП, сверка, схема; запись; очередь Blender.
 * Возвращает {model} либо {errors} — противоречия спецификации не «поправляются».
 */
async function create(sessionId, { variant, site, rawSpec = {}, attributes = [], user = null, title = '' }) {
  const norm = spec.normalizeSpec(rawSpec, { footprint: variant.footprint, variantFloors: variant.metrics && variant.metrics.floors });
  if (norm.errors.length) return { errors: norm.errors };
  const s = norm.spec;
  s.render.samples = s.render.samples || config.volumeRenderSamples;
  let geometry;
  try { geometry = spec.buildGeometry(s, variant.footprint); } catch (err) { return { errors: [err.message] }; }
  const tep = spec.computeTep(s, geometry);
  const checks = spec.checkHeightLimits(s, geometry, attributes);
  const payload = spec.buildPayload(s, geometry, site);
  const id = crypto.randomUUID();
  const dir = dirOf(sessionId, id);
  fs.mkdirSync(dir, { recursive: true });
  const svg = spec.isoSvg(geometry, { site, title: title || `Вариант ${variant.number}` });
  fs.writeFileSync(path.join(dir, 'scheme.svg'), svg);
  fs.writeFileSync(path.join(dir, 'payload.json'), JSON.stringify(payload));
  const files = { 'scheme.svg': Buffer.byteLength(svg), 'payload.json': fs.statSync(path.join(dir, 'payload.json')).size };

  const st = await blender.status();
  const status = st.available ? 'queued' : 'no_blender';
  db.prepare(`INSERT INTO volume_models (id, session_id, variant_id, variant_number, spec, tep, checks, assumptions, warnings, status, engine, files, stats, note, created_by, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, sessionId, variant.id, variant.number, JSON.stringify(s), JSON.stringify(tep), JSON.stringify(checks),
      JSON.stringify(norm.assumptions), JSON.stringify(geometry.warnings), status, st.available ? `Blender ${st.version}` : 'схема кодом',
      JSON.stringify(files), '{}', st.available ? '' : st.reason, (user && user.name) || '', now());
  const exceeded = checks.filter((c) => c.status === 'exceeded');
  pipeline.logEvent(sessionId, 'Объём: модель посчитана',
    `вариант ${variant.number}: ${s.floors} эт., ${geometry.totalHeightM} м, ${status === 'queued' ? 'сборка в Blender поставлена в очередь' : 'Blender недоступен — только схема и ТЭП'}`,
    exceeded.length ? 'warn' : 'info');
  for (const c of exceeded) pipeline.logEvent(sessionId, 'Объём: предельная высота', c.label, 'warn');

  if (status === 'queued') enqueue(sessionId, id);
  return { model: get(sessionId, id) };
}

/* ---------------- очередь Blender: один процесс за раз ---------------- */

let chain = Promise.resolve();
const pending = new Set();

function enqueue(sessionId, modelId) {
  pending.add(modelId);
  chain = chain.then(() => runBuild(sessionId, modelId)).catch((err) => console.error('[volume] очередь:', err.message)).finally(() => pending.delete(modelId));
  return chain;
}

/** Дождаться сборок — для тестов и аккуратного завершения. */
function idle() { return chain; }

async function runBuild(sessionId, modelId) {
  const row = db.prepare('SELECT * FROM volume_models WHERE id = ? AND session_id = ?').get(modelId, sessionId);
  if (!row || row.status !== 'queued') return;
  const dir = dirOf(sessionId, modelId);
  let payload;
  try { payload = JSON.parse(fs.readFileSync(path.join(dir, 'payload.json'), 'utf8')); } catch (err) {
    db.prepare("UPDATE volume_models SET status = 'failed', note = ?, finished_at = ? WHERE id = ?").run(`payload не прочитан: ${err.message}`, now(), modelId);
    return;
  }
  db.prepare("UPDATE volume_models SET status = 'building' WHERE id = ?").run(modelId);
  const started = Date.now();
  try {
    const out = await blender.build({ payload, outDir: dir });
    const files = { ...JSON.parse(row.files || '{}'), ...out.files, 'build.log': fs.existsSync(path.join(dir, 'build.log')) ? fs.statSync(path.join(dir, 'build.log')).size : 0 };
    db.prepare("UPDATE volume_models SET status = 'done', files = ?, stats = ?, engine = ?, finished_at = ? WHERE id = ?")
      .run(JSON.stringify(files), JSON.stringify(out.stats), `Blender ${out.stats.blender || ''}`.trim(), now(), modelId);
    // 3D-файлы и рендер — в результаты сессии, как чертёж и комплект
    try {
      const exportSvc = require('../geometry/export');
      const n = row.variant_number;
      exportSvc.saveResult(sessionId, `ОБЪЁМ-вариант-${n}.glb`, `Объёмная модель варианта ${n} (glTF, Blender)`, 'glb', fs.readFileSync(path.join(dir, 'model.glb')));
      if (out.files['iso.png']) exportSvc.saveResult(sessionId, `ОБЪЁМ-вариант-${n}-изометрия.png`, `Изометрия объёма варианта ${n} (рендер Blender)`, 'png', fs.readFileSync(path.join(dir, 'iso.png')));
      if (out.files['model.blend']) exportSvc.saveResult(sessionId, `ОБЪЁМ-вариант-${n}.blend`, `Сцена Blender варианта ${n}`, 'blend', fs.readFileSync(path.join(dir, 'model.blend')));
    } catch (err) { console.warn('[volume] результаты не зарегистрированы:', err.message); }
    pipeline.logEvent(sessionId, 'Объём: модель собрана в Blender',
      `вариант ${row.variant_number}: ${Math.round((Date.now() - started) / 1000)} с, объектов ${out.stats.objects}, рёбер ${out.stats.ribs}`);
  } catch (err) {
    db.prepare("UPDATE volume_models SET status = 'failed', note = ?, finished_at = ? WHERE id = ?").run(String(err.message).slice(0, 1000), now(), modelId);
    pipeline.logEvent(sessionId, 'Объём: сборка в Blender не удалась', err.message, 'error');
  }
}

/** После перезапуска «в очереди» и «собирается» — прерванные: Blender с процессом умер. */
function recoverInterrupted() {
  const rows = db.prepare("SELECT id, session_id FROM volume_models WHERE status IN ('queued','building')").all();
  for (const r of rows) {
    db.prepare("UPDATE volume_models SET status = 'failed', note = ?, finished_at = ? WHERE id = ?")
      .run('Сборка прервана перезапуском сервера — запустите её заново.', now(), r.id);
  }
  if (rows.length) console.log(`[volume] прерванных сборок: ${rows.length}`);
  return rows.length;
}

module.exports = {
  draft, create, list, get, latestForVariant, filePath, remove, checkImages, idle, recoverInterrupted,
  STATUS_LABELS, FILE_NAMES, MAX_IMAGES, dirOf,
};
