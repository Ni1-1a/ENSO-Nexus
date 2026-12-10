'use strict';
/**
 * Готовность правил нормоконтроля: каталог честно делится на то, что
 * проверяется (кодом и моделью), ручное и «в разработке». PostgreSQL не нужен —
 * считается по YAML-каталогу и реестру подключённых проверок.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const rules = require('../server/services/normo/rules');
const deterministic = require('../server/services/normo/checks/deterministic');

test('нормоконтроль: у каждого правила каталога есть состояние готовности', () => {
  const { rules: list } = rules.load();
  assert.ok(list.length > 0, 'каталог правил пуст');
  for (const rule of list) {
    const state = rules.readiness(rule);
    assert.ok(['code', 'llm', 'manual', 'dev'].includes(state), `${rule.id}: «${state}»`);
    if (rule.auto === 'deterministic') {
      assert.strictEqual(state, deterministic.has(rule.id) ? 'code' : 'dev', `${rule.id}: состояние расходится с реестром проверок`);
    } else {
      assert.strictEqual(state, rule.auto);
    }
  }
  assert.strictEqual(rules.readiness(null), null);
});

test('нормоконтроль: счётчики готовности сходятся с каталогом', () => {
  const { rules: list } = rules.load();
  const sum = rules.readinessSummary(list);
  assert.strictEqual(sum.total, list.length);
  assert.strictEqual(sum.code + sum.llm + sum.manual + sum.dev, list.length);
  assert.strictEqual(sum.working, sum.code + sum.llm);
  assert.strictEqual(sum.code + sum.dev, list.filter((r) => r.auto === 'deterministic').length);
  assert.ok(sum.code >= 1, 'ни одной подключённой проверки кодом');
  // правило «в разработке» не может считаться работающим
  const dev = list.find((r) => rules.readiness(r) === 'dev');
  if (dev) assert.strictEqual(deterministic.has(dev.id), false);
});
