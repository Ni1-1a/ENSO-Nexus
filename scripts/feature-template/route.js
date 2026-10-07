'use strict';
/**
 * Маршруты модуля «__NAME__» (/api/__SLUG__/*). Все — за userAuth: запись
 * живёт в проекте и видна тем, кто видит проект. Заготовка создана генератором
 * scripts/new-feature.js по эталону модуля «Вопрос по нормам» (CD-5).
 *
 * Подключение в server/app.js (руками, одна строка):
 *   app.use('/api/__SLUG__', logErrorResponses, require('./routes/__SLUG__').router);
 */
const express = require('express');
const { userAuth, logErrorResponses, rateLimit } = require('../middleware');
const config = require('../config');
const service = require('../services/__SLUG__');

const router = express.Router();
router.use(logErrorResponses);
router.use(rateLimit(config.rateLimitGeneral, '__SLUG__'));
router.use(userAuth);

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// записи, прерванные перезапуском, помечаются ошибкой при первом обращении к модулю
let recovered = false;
router.use((req, res, next) => {
  if (!recovered) { recovered = true; service.recoverInterrupted(); }
  next();
});

/** Справочное: что умеет модуль и его пределы. */
router.get('/meta', (req, res) => {
  res.json({ ok: true, maxTitle: service.MAX_TITLE });
});

/** Записи проекта: ?project=<id>; без него — записи всех видимых проектов. */
router.get('/items', (req, res, next) => {
  try {
    res.json({ ok: true, items: service.list({ projectId: req.query.project, user: req.user }) });
  } catch (err) { next(err); }
});

/*
 * Создать запись — самое дорогое действие модуля (если внутри — обращение к
 * нейросети за счёт проекта): свой ограничитель частоты; результат готовится
 * в фоне — 202 и опрос.
 */
router.post('/items', rateLimit(config.rateLimitExpensive, '__SLUG__-create'), express.json({ limit: '64kb' }), (req, res, next) => {
  try {
    const b = req.body || {};
    const item = service.create({ projectId: b.projectId, title: b.title, user: req.user });
    service.start(item.id);
    res.status(202).json({ ok: true, item });
  } catch (err) { next(err); }
});

router.get('/items/:id', wrap(async (req, res) => {
  res.json({ ok: true, item: service.get(req.params.id, req.user) });
}));

router.delete('/items/:id', (req, res, next) => {
  try {
    service.remove(req.params.id, req.user);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

module.exports = { router };
