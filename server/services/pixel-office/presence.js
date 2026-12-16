'use strict';
/**
 * Общий офис: кто из людей сейчас открыл страницу офиса. Браузер раз в
 * четверть минуты присылает отметку (случайный идентификатор вкладки, имя,
 * отдел и открытая карточка); запись без отметок живёт TTL_MS и пропадает.
 * Хранится только в памяти процесса: это «кто рядом сейчас», а не журнал.
 * Входа в офисе нет, поэтому имя — то, как человек назвался сам.
 */
const TTL_MS = 45_000;
const MAX_PEOPLE = 60;
const people = new Map();

function clean(value, max) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\p{Cc}<>]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function fail(message) {
  const err = new Error(message);
  err.status = 422;
  return err;
}

function prune(now) {
  for (const [id, person] of people) if (now - person.seenAt > TTL_MS) people.delete(id);
}

/** Отметка присутствия. Возвращает запись человека. */
function touch(body, now = Date.now()) {
  const input = body || {};
  const id = String(input.id || '');
  if (!/^[\w-]{8,40}$/.test(id)) throw fail('Отметка присутствия без идентификатора: обновите страницу офиса');
  const name = clean(input.name, 24);
  if (!name) throw fail('Назовитесь: имя нужно, чтобы коллеги увидели вас в офисе');
  prune(now);
  const known = people.get(id);
  if (!known && people.size >= MAX_PEOPLE) {
    const err = new Error('В офисе слишком людно: повторите через минуту');
    err.status = 429;
    throw err;
  }
  // null и пустая строка — «этаж не выбран», а не холл: Number(null) дал бы 0
  const floor = typeof input.floor === 'number' || (typeof input.floor === 'string' && input.floor.trim()) ? Number(input.floor) : NaN;
  const person = {
    id,
    name,
    floor: Number.isInteger(floor) && floor >= 0 && floor <= 9 ? floor : null,
    agentId: clean(input.agentId, 80),
    since: known ? known.since : now,
    seenAt: now,
  };
  people.set(id, person);
  return person;
}

function leave(id) {
  return people.delete(String(id || ''));
}

/** Кто сейчас в офисе: по времени входа, без служебных полей. */
function list(now = Date.now()) {
  prune(now);
  return [...people.values()]
    .sort((p, q) => p.since - q.since)
    .map((p) => ({ id: p.id, name: p.name, floor: p.floor, agentId: p.agentId, since: new Date(p.since).toISOString() }));
}

function reset() { people.clear(); }

module.exports = { touch, leave, list, reset, TTL_MS, MAX_PEOPLE };
