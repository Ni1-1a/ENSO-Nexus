'use strict';
/**
 * Маршруты «Объёма здания»: /api/sessions/:id/volume/*
 *
 * Живут под сессией посадки (тот же токен сессии и тот же круг прав, что у
 * вариантов): чтение — по токену сессии, подсказки модели и сборка — хозяину.
 * Файлы отдаются только из папки модели и только по белому списку имён.
 */
const express = require('express');
const multer = require('multer');
const config = require('../config');
const { rateLimit, sessionAuth, sessionOwner, requestSizeLimit } = require('../middleware');
const volume = require('../services/volume');

const router = express.Router({ mergeParams: true });
const expensiveLimit = rateLimit(config.rateLimitExpensive, 'expensive');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024 + 1024, files: volume.MAX_IMAGES } });

const MIME = { 'iso.png': 'image/png', 'persp.png': 'image/png', 'model.glb': 'model/gltf-binary', 'model.obj': 'text/plain; charset=utf-8', 'model.mtl': 'text/plain; charset=utf-8', 'model.blend': 'application/octet-stream', 'scheme.svg': 'image/svg+xml', 'build.log': 'text/plain; charset=utf-8', 'payload.json': 'application/json' };

/** Вариант и план сессии — общий вход сборки и подсказок. */
async function loadContext(req, variantId) {
  const runs = require('../services/geometry/placement-runs');
  const planSvc = require('../services/geometry/plan');
  const zones = require('../services/geometry/zones');
  if (!/^[0-9a-f-]{36}$/.test(String(variantId || ''))) return { error: 'Укажите вариант посадки (variantId)' };
  const variant = runs.getVariant(req.session.id, variantId);
  if (!variant) return { error: 'Вариант не найден в этой сессии' };
  const { site } = await planSvc.ensurePlan(req.session.id);
  const rec = zones.latest(req.session.id);
  const attributes = (rec && rec.zones && rec.zones.attributes) || [];
  return { variant, site, attributes };
}

router.get('/status', sessionAuth, async (req, res, next) => {
  try {
    const blender = await require('../services/volume/blender').status();
    res.json({ blender, models: volume.list(req.session.id).length, maxImages: volume.MAX_IMAGES });
  } catch (err) { next(err); }
});

/** Подсказки модели по брифу и картинкам: multipart (brief, variantId, images[]). */
router.post('/draft', sessionAuth, sessionOwner, expensiveLimit, requestSizeLimit(30 * 1024 * 1024), upload.array('images', volume.MAX_IMAGES), async (req, res, next) => {
  try {
    const body = req.body || {};
    const brief = typeof body.brief === 'string' ? body.brief.slice(0, 4000) : '';
    const ctx = await loadContext(req, body.variantId);
    if (ctx.error) return res.status(400).json({ error: ctx.error });
    const { images, errors } = volume.checkImages(req.files || []);
    if (errors.length && !images.length && (req.files || []).length) return res.status(422).json({ error: errors.join(' ') });
    const draft = await volume.draft(req.session.id, {
      session: req.session, variant: ctx.variant, site: ctx.site, attributes: ctx.attributes, brief, images,
    });
    res.json({ ...draft, imageErrors: errors });
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/** Собрать модель по подтверждённой спецификации. */
router.post('/models', sessionAuth, sessionOwner, expensiveLimit, express.json(), async (req, res, next) => {
  try {
    const body = req.body || {};
    const ctx = await loadContext(req, body.variantId);
    if (ctx.error) return res.status(400).json({ error: ctx.error });
    const rawSpec = body.spec && typeof body.spec === 'object' && !Array.isArray(body.spec) ? body.spec : {};
    const out = await volume.create(req.session.id, {
      variant: ctx.variant, site: ctx.site, attributes: ctx.attributes, rawSpec, user: req.user || null,
      title: req.session.title ? `${req.session.title} — вариант ${ctx.variant.number}` : '',
    });
    if (out.errors) return res.status(422).json({ error: out.errors.join(' '), errors: out.errors });
    res.status(201).json({ model: out.model });
  } catch (err) { next(err); }
});

router.get('/models', sessionAuth, (req, res) => {
  res.json({ models: volume.list(req.session.id) });
});

router.get('/models/:mid', sessionAuth, (req, res) => {
  const model = volume.get(req.session.id, req.params.mid);
  if (!model) return res.status(404).json({ error: 'Модель не найдена' });
  res.json({ model });
});

router.get('/models/:mid/files/:name', sessionAuth, (req, res) => {
  const model = volume.get(req.session.id, req.params.mid);
  if (!model) return res.status(404).json({ error: 'Модель не найдена' });
  const p = volume.filePath(req.session.id, model.id, req.params.name);
  if (!p) return res.status(404).json({ error: 'Файл не найден' });
  res.setHeader('Content-Type', MIME[req.params.name] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
  if (req.query.download === '1') res.setHeader('Content-Disposition', `attachment; filename="volume-${model.variantNumber}-${req.params.name}"`);
  res.sendFile(p);
});

router.delete('/models/:mid', sessionAuth, sessionOwner, (req, res) => {
  if (!volume.remove(req.session.id, req.params.mid)) return res.status(404).json({ error: 'Модель не найдена' });
  res.json({ ok: true });
});

module.exports = { router };
