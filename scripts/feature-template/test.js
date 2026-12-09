'use strict';
/**
 * Модуль «__NAME__» — тесты заготовки (CD-8). Правила платформы: без входа —
 * 401; чужой проект — 404; запись создаётся 202 и доходит до done; список
 * проекта; удаление — автором; страница подключает tokens.css, boot.js и
 * несёт четыре состояния экрана (UI-9, UI-12).
 *
 * Пока роутер не подключён в server/app.js, тест поднимает свой Express с
 * роутером модуля и общим /api (вход). После подключения — боевой createApp().
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
process.env.DATA_DIR = path.join(os.tmpdir(), `pilot1-__SLUG__-${process.pid}`);
process.env.ANTHROPIC_API_KEY = '';
process.env.USERS_FILE = path.join(os.tmpdir(), `pilot1-__SLUG__-users-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
process.env.RATE_LIMIT_GENERAL = '1000';
process.env.RATE_LIMIT_EXPENSIVE = '1000';
process.env.RATE_LIMIT_AUTH = '1000';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { createApp } = require('../server/app');
const { notFound, errorHandler } = require('../server/middleware');

const MOUNTED = fs.readFileSync(path.join(__dirname, '..', 'server', 'app.js'), 'utf8').includes("routes/__SLUG__");

let server, base;

before(async () => {
  let app = createApp();                       // инициализация служб и миграции — всегда
  if (!MOUNTED) {
    app = express();
    app.use(express.json({ limit: '256kb' }));
    app.use('/api/__SLUG__', require('../server/routes/__SLUG__').router);
    app.use('/api/projects', require('../server/routes/projects').router);
    app.use('/api', require('../server/routes/api').router);
    app.use(express.static(path.join(__dirname, '..', 'public')));
    app.use(notFound);
    app.use(errorHandler);
  }
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  fs.rmSync(process.env.USERS_FILE, { force: true });
});

const api = async (p, opts = {}) => {
  const res = await fetch(base + p, opts);
  let body = null;
  try { body = await res.clone().json(); } catch { body = await res.text(); }
  return { status: res.status, body };
};

async function login(lastName, firstName = 'Инженер') {
  const { body } = await api('/api/auth/enter', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lastName, firstName, pin: '2468' }),
  });
  return body.token || '';
}

const auth = (token) => ({ 'Content-Type': 'application/json', 'X-User-Token': token });

async function makeProject(token, name) {
  const { body } = await api('/api/projects', { method: 'POST', headers: auth(token), body: JSON.stringify({ name }) });
  assert.ok(body.project, `проект не создан: ${JSON.stringify(body).slice(0, 200)}`);
  return body.project;
}

async function waitDone(token, id) {
  let it = null;
  for (let i = 0; i < 200; i++) {
    const r = await api(`/api/__SLUG__/items/${id}`, { headers: auth(token) });
    it = r.body.item;
    if (it && ['done', 'failed'].includes(it.status)) return it;
    await new Promise((res) => setTimeout(res, 20));
  }
  return it;
}

test('__SLUG__: без входа — 401', async () => {
  const r = await api('/api/__SLUG__/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'x' }) });
  assert.equal(r.status, 401);
});

test('__SLUG__: пустое название — 422 с подсказкой, что сделать', async () => {
  const token = await login('__TESTNAME__');
  const r = await api('/api/__SLUG__/items', { method: 'POST', headers: auth(token), body: JSON.stringify({ title: '  ' }) });
  assert.equal(r.status, 422);
  assert.match(String(r.body.error), /Укажите/);
});

test('__SLUG__: запись создаётся (202), доходит до done, видна в списке проекта, удаляется автором', async () => {
  const token = await login('__TESTNAME__');
  const project = await makeProject(token, 'Проект __SLUG__');
  const created = await api('/api/__SLUG__/items', { method: 'POST', headers: auth(token), body: JSON.stringify({ projectId: project.id, title: 'Первая запись' }) });
  assert.equal(created.status, 202);
  const it = await waitDone(token, created.body.item.id);
  assert.equal(it.status, 'done');
  assert.ok(it.result && it.result.text);
  const list = await api(`/api/__SLUG__/items?project=${project.id}`, { headers: auth(token) });
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  const del = await api(`/api/__SLUG__/items/${it.id}`, { method: 'DELETE', headers: auth(token) });
  assert.equal(del.status, 200);
  const gone = await api(`/api/__SLUG__/items/${it.id}`, { headers: auth(token) });
  assert.equal(gone.status, 404);
});

test('__SLUG__: чужой проект — 404, существование не подтверждается', async () => {
  const owner = await login('__TESTNAME__', 'Автор');
  const other = await login('__TESTNAME__', 'Посторонний');
  const project = await makeProject(owner, 'Чужой проект __SLUG__');
  const r = await api('/api/__SLUG__/items', { method: 'POST', headers: auth(other), body: JSON.stringify({ projectId: project.id, title: 'x' }) });
  assert.equal(r.status, 404);
  assert.equal(r.body.error, 'Проект не найден');
});

test('__SLUG__: страница несёт токены, boot.js и четыре состояния экрана', async () => {
  const res = await fetch(base + '/__SLUG__.html');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('tokens.css'), 'нет tokens.css (UI-1)');
  assert.ok(html.includes('boot.js'), 'нет boot.js (UI-9)');
  assert.ok(html.includes('data-module="__SLUG__"'));
  for (const id of ['__SLUG__-list-empty', '__SLUG__-item-progress', '__SLUG__-item-error', '__SLUG__-item-body']) {
    assert.ok(html.includes(`id="${id}"`), `нет состояния ${id} (UI-12)`);
  }
});
