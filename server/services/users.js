'use strict';
/**
 * Люди платформы: файл `users.json` в папке проекта.
 *
 * Почему файл, а не таблица. Владелец должен уметь открыть список, увидеть,
 * кто просится, поставить `"approved": true` и переключить режим регистрации
 * со свободной на «по одобрению» — без интерфейса и без SQL. Если правдой
 * сделать SQLite, а файл — выгрузкой, ручная правка теряется при первой же
 * записи. Поэтому правда о ЛЮДЯХ живёт в файле, а правда о ПРОЕКТАХ остаётся
 * в SQLite; связывает их одна колонка `sessions.user_id`.
 *
 * Файл лежит в корне проекта, а НЕ в `public/`: эта папка раздаётся статикой,
 * и список с фамилиями и адресами уехал бы в интернет одним GET.
 *
 * Вход по «Фамилия Имя» и ПИН-коду (решение владельца 09.12.2026: одного
 * имени мало — им можно было занять чужую запись, включая запись владельца).
 * ПИН-код человек придумывает сам при первом входе; запись без ПИН-кода
 * (заведённая раньше) получает его при ближайшем входе. Сброс — руками
 * владельца: стереть значение `pinHash` у человека в этом файле.
 * Компенсации, которые держит этот модуль:
 *  - ПИН-код в файле хранится только хэшем (scrypt с солью);
 *  - пять неверных попыток подряд закрывают вход в запись на 15 минут;
 *  - без ПИН-кода ответ одинаков для нового и существующего имени;
 *  - токен в файле хранится только хэшем: утечка файла не даёт войти;
 *  - у человека хранятся ПОСЛЕДНИЕ адреса, а не вся история посещений;
 *  - число записей ограничено, иначе свободная регистрация раздувает файл.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const config = require('../config');

const MAX_USERS = 500;
const MAX_IPS_PER_USER = 3;
const NAME_MAX = 60;
/**
 * Разрешены только кириллица и латиница, пробел, дефис и апостроф.
 * `\p{L}` намеренно НЕ используется: под него подходят и переключатели
 * направления письма, и невидимые знаки — такое имя видно в списке иначе,
 * чем оно записано в файле, и владелец одобрит не того человека.
 */
const NAME_RE = /^[A-Za-zА-Яа-яЁё][A-Za-zА-Яа-яЁё \-']{0,59}$/;

let cache = null;      // разобранное содержимое файла
let cacheMtimeMs = 0;  // отпечаток файла на момент чтения

const emptyStore = () => ({
  registration: 'free',
  comment: 'registration: free — вход сразу после регистрации; approval — сначала поставьте approved: true нужному человеку. '
    + 'cloudAi: true — разрешить человеку облачные модели (Claude, ChatGPT, Kimi, Gemini); без него доступны только локальные. '
    + 'dataset: true — доступ к модулю «Датасет»; пока модуль открыт всем (DATASET_OPEN=0 на сервере включает проверку этого флага)',
  updatedAt: new Date().toISOString(),
  users: [],
});

function filePath() { return config.usersFile; }

/* ---------------- чтение и запись ---------------- */

function readFileIfChanged() {
  const file = filePath();
  let stat = null;
  try { stat = fs.statSync(file); } catch { /* файла нет — создадим при первой записи */ }
  if (!stat) {
    if (!cache) cache = emptyStore();
    return cache;
  }
  if (cache && stat.mtimeMs === cacheMtimeMs) return cache;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    cache = normalizeStore(parsed);
    cacheMtimeMs = stat.mtimeMs;
  } catch (err) {
    // Битый файл НЕ перезаписывается: это единственная копия списка людей.
    // Работаем на прежнем разобранном состоянии и говорим об этом в лог.
    console.error('[users] файл не разобран, правка не применена:', err.message);
    if (!cache) cache = emptyStore();
  }
  return cache;
}

/** Приведение к ожидаемой форме: ручная правка не должна ронять сервер. */
function normalizeStore(raw) {
  const store = emptyStore();
  if (raw && typeof raw === 'object') {
    store.registration = raw.registration === 'approval' ? 'approval' : 'free';
    if (typeof raw.comment === 'string') store.comment = raw.comment;
    if (typeof raw.updatedAt === 'string') store.updatedAt = raw.updatedAt;
    if (Array.isArray(raw.users)) {
      store.users = raw.users.filter((u) => u && typeof u === 'object').map((u) => ({
        lastName: String(u.lastName || '').slice(0, NAME_MAX),
        firstName: String(u.firstName || '').slice(0, NAME_MAX),
        approved: u.approved === true,
        // Облачные модели (Claude, ChatGPT, Kimi, Gemini) — только по явному
        // разрешению владельца: их условия запрещают открывать доступ к сервису
        // другим людям. Умолчание — false, и оно обязано быть именно таким:
        // забытое поле не имеет права означать «можно». См. ai/cloud-access.js.
        cloudAi: u.cloudAi === true,
        // Владелец платформы: видит расход всех людей, деньги на счетах
        // провайдеров и вносит пополнения. Умолчание false по той же причине,
        // что и у cloudAi: забытое поле не имеет права означать «можно».
        owner: u.owner === true,
        // Допуск к чужой статистике без прочих прав владельца. Право отдельное:
        // разрешение тратить деньги и разрешение видеть, кто их тратит, —
        // разные вещи.
        statsAll: u.statsAll === true,
        // Модуль «Датасет» (сбор обучающих пар). Пока модуль открыт всем
        // вошедшим (DATASET_OPEN), флаг ни на что не влияет; при закрытии
        // модуля доступ остаётся у владельца и людей с этой отметкой.
        dataset: u.dataset === true,
        note: String(u.note || '').slice(0, 200),
        id: String(u.id || `u_${crypto.randomBytes(8).toString('hex')}`),
        createdAt: String(u.createdAt || new Date().toISOString()),
        lastSeenAt: String(u.lastSeenAt || ''),
        lastIps: Array.isArray(u.lastIps) ? u.lastIps.map(String).slice(-MAX_IPS_PER_USER) : [],
        devices: Array.isArray(u.devices) ? u.devices.map(String).slice(-MAX_IPS_PER_USER) : [],
        tokenHash: String(u.tokenHash || ''),
        // пустая строка — ПИН-код ещё не задан или сброшен владельцем
        pinHash: String(u.pinHash || ''),
      })).filter((u) => u.lastName && u.firstName);
    }
  }
  return store;
}

/**
 * Запись через временный файл и переименование: обрыв на середине не оставит
 * список людей обрезанным. Отступы сохраняются — файл читают глазами.
 */
function save(store) {
  store.updatedAt = new Date().toISOString();
  const file = filePath();
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // ФИО, адреса и хеши токенов — только владельцу процесса (аудит 02.09.2026)
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  cache = store;
  try { cacheMtimeMs = fs.statSync(file).mtimeMs; } catch { cacheMtimeMs = 0; }
}

/**
 * Изменение состава людей. Перед записью файл перечитывается: владелец мог
 * править его руками прямо сейчас, и затирать эту правку нельзя.
 */
function mutate(fn) {
  const store = readFileIfChanged();
  const result = fn(store);
  save(store);
  return result;
}

/* ---------------- имена ---------------- */

/** Сравнение имён: регистр и лишние пробелы значения не имеют, «ё» = «е». */
function normName(s) {
  // NFC обязателен: «Иванов» в составном и разложенном виде — разные строки,
  // и один и тот же человек завёлся бы дважды
  return String(s || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase().replace(/ё/g, 'е');
}

function cleanName(s) {
  return String(s || '').normalize('NFC').trim().replace(/\s+/g, ' ').slice(0, NAME_MAX);
}

function validNames(lastName, firstName) {
  // длина проверяется ДО обрезки: 61-й символ иначе молча отрезался, и человек
  // входил под именем, которого не писал
  const tooLong = (s) => String(s || '').normalize('NFC').trim().replace(/\s+/g, ' ').length > NAME_MAX;
  if (tooLong(lastName) || tooLong(firstName)) return null;
  const last = cleanName(lastName);
  const first = cleanName(firstName);
  if (!NAME_RE.test(last) || !NAME_RE.test(first)) return null;
  return { lastName: last, firstName: first };
}

/**
 * Адрес пишем, только если это действительно адрес: за прокси значение
 * приходит из заголовка и управляется клиентом, а журнал посещений владелец
 * читает как факт.
 */
function cleanIp(ip) {
  const s = String(ip || '').replace(/^::ffff:/, '');
  return net.isIP(s) ? s : '';
}

/* ---------------- поиск и вход ---------------- */

function state() {
  const store = readFileIfChanged();
  return {
    registration: store.registration,
    total: store.users.length,
    pending: store.users.filter((u) => !u.approved).length,
  };
}

function find(lastName, firstName) {
  const store = readFileIfChanged();
  const ln = normName(lastName);
  const fn = normName(firstName);
  return store.users.find((u) => normName(u.lastName) === ln && normName(u.firstName) === fn) || null;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/** Человек по токену. Токен в файле лежит хэшем — сравнение по нему же. */
function byToken(token) {
  if (!token || String(token).length < 32) return null;
  const store = readFileIfChanged();
  const hash = hashToken(token);
  const user = store.users.find((u) => u.tokenHash && u.tokenHash === hash) || null;
  if (!user) return null;
  // срок без активности вышел — токен гаснет, человек входит заново по ФИО
  if (tokenExpired(user)) {
    mutate((st) => { const u = st.users.find((x) => x.id === user.id); if (u) u.tokenHash = ''; return u; });
    return null;
  }
  return user;
}

const DAY_MS = 24 * 3600 * 1000;
const TOUCH_EVERY_MS = 3600 * 1000;

/** Истёк ли токен: с последней активности прошло больше USER_TOKEN_DAYS. */
function tokenExpired(user) {
  const days = Number(config.userTokenDays) || 0;
  if (!days) return false;
  const seen = Date.parse(user.lastSeenAt || user.createdAt || '');
  if (!Number.isFinite(seen)) return false;
  return Date.now() - seen > days * DAY_MS;
}

/**
 * Продление срока по активности: отметка lastSeenAt обновляется не чаще раза
 * в час — иначе каждый запрос переписывал бы users.json.
 */
function touchIfStale(userId, opts = {}) {
  const store = readFileIfChanged();
  const u = store.users.find((x) => x.id === userId);
  if (!u) return;
  const seen = Date.parse(u.lastSeenAt || '');
  if (Number.isFinite(seen) && Date.now() - seen < TOUCH_EVERY_MS) return;
  touch(userId, opts);
}

/**
 * Человек по идентификатору. Нужен там, где токена на руках нет: у проекта
 * хранится `user_id`, и по нему решается доступ к облачным моделям.
 */
function byId(id) {
  if (!id) return null;
  const store = readFileIfChanged();
  return store.users.find((u) => u.id === String(id)) || null;
}

function publicUser(u) {
  return u && {
    id: u.id,
    lastName: u.lastName,
    firstName: u.firstName,
    approved: u.approved,
    // интерфейсу нужно знать, показывать ли облачные модели вообще
    cloudAi: u.cloudAi === true,
    // владелец платформы: видит расход всех и деньги на счетах провайдеров
    owner: u.owner === true,
    // допущен к чужой статистике без прочих прав владельца
    statsAll: u.statsAll === true,
    // допуск к модулю «Датасет» (личный флаг; открыт ли модуль всем — знает сервер)
    dataset: u.dataset === true,
  };
}

/** Все записи — для переключателя людей на вкладке «Статистика». */
function list() {
  return readFileIfChanged().users.slice();
}

/**
 * Может ли человек смотреть чужую статистику.
 *
 * Право отдельное от cloudAi: разрешение тратить деньги и разрешение видеть,
 * кто их тратит, — разные вещи, и связывать их значит выдать первое вместе
 * со вторым по недосмотру.
 */
function canSeeAllStats(u) {
  return !!(u && u.approved && (u.owner === true || u.statsAll === true));
}

/** Последние адреса и устройства — без истории: хранится ровно то, что нужно. */
function touch(userId, { ip = '', deviceId = '' } = {}) {
  mutate((store) => {
    const u = store.users.find((x) => x.id === userId);
    if (!u) return null;
    u.lastSeenAt = new Date().toISOString();
    const addr = cleanIp(ip);
    if (addr) u.lastIps = [...u.lastIps.filter((x) => x !== addr), addr].slice(-MAX_IPS_PER_USER);
    if (deviceId) {
      u.devices = [...u.devices.filter((x) => x !== deviceId), deviceId].slice(-MAX_IPS_PER_USER);
    }
    return u;
  });
}

/* ---------------- ПИН-код ---------------- */

const PIN_RE = /^\d{4,8}$/;
const PIN_MAX_FAILS = 5;
const PIN_LOCK_MS = 15 * 60 * 1000;
/** Неверные попытки по записям: в памяти, перезапуск сервера их обнуляет. */
const pinFails = new Map();

function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  return `scrypt$${salt}$${crypto.scryptSync(String(pin), salt, 32).toString('hex')}`;
}

function pinMatches(stored, pin) {
  const [kind, salt, hash] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !/^[0-9a-f]{64}$/.test(hash || '')) return false;
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), crypto.scryptSync(String(pin), salt, 32));
}

/**
 * Вход или регистрация — одной дверью.
 *
 * Ответ намеренно НЕ различает «такого человека нет» и «он есть, но не
 * одобрен»: иначе форма входа превращается в проверялку, кто зарегистрирован
 * на платформе. Наружу уходит либо токен, либо «ждите одобрения».
 *
 * С ПИН-кодом (config.loginPin): без него или с негодным — `pin-required` ещё
 * до поиска имени; у записи с ПИН-кодом неверный — `pin-wrong`, после пяти
 * подряд — `locked`. Новая запись и запись без ПИН-кода запоминают присланный.
 *
 * @returns {{status:'active'|'pending'|'invalid'|'pin-required'|'pin-wrong'|'locked', token?:string, user?:object}}
 */
function enter({ lastName, firstName, pin = '', ip = '', deviceId = '' }) {
  const names = validNames(lastName, firstName);
  if (!names) return { status: 'invalid' };
  const withPin = config.loginPin;
  if (withPin && (typeof pin !== 'string' || !PIN_RE.test(pin))) return { status: 'pin-required' };

  if (withPin) {
    // проверка ДО записи в файл: неверная попытка не должна трогать список людей
    const known = find(names.lastName, names.firstName);
    if (known && known.pinHash) {
      const fails = pinFails.get(known.id) || { count: 0, until: 0 };
      if (fails.until > Date.now()) return { status: 'locked' };
      if (!pinMatches(known.pinHash, pin)) {
        fails.count += 1;
        if (fails.count >= PIN_MAX_FAILS) { fails.until = Date.now() + PIN_LOCK_MS; fails.count = 0; }
        pinFails.set(known.id, fails);
        return { status: fails.until > Date.now() ? 'locked' : 'pin-wrong' };
      }
      pinFails.delete(known.id);
    }
  }

  return mutate((store) => {
    let user = store.users.find(
      (u) => normName(u.lastName) === normName(names.lastName)
        && normName(u.firstName) === normName(names.firstName),
    );

    if (!user) {
      if (store.users.length >= MAX_USERS) return { status: 'pending' }; // тихий предел: список не раздуваем
      user = {
        lastName: names.lastName,
        firstName: names.firstName,
        // свободная регистрация — сразу впускаем; «по одобрению» — ждём владельца
        approved: store.registration === 'free',
        // облако новому человеку не открывается никогда: только руками владельца
        cloudAi: false,
        note: '',
        id: `u_${crypto.randomBytes(8).toString('hex')}`,
        createdAt: new Date().toISOString(),
        lastSeenAt: '',
        lastIps: [],
        devices: [],
        tokenHash: '',
        pinHash: '',
      };
      store.users.push(user);
    }
    // первый вход с ПИН-кодом (новая запись, прежняя без него или сброшенная владельцем)
    if (withPin && !user.pinHash) user.pinHash = hashPin(pin);

    user.lastSeenAt = new Date().toISOString();
    const addr = cleanIp(ip);
    if (addr) user.lastIps = [...user.lastIps.filter((x) => x !== addr), addr].slice(-MAX_IPS_PER_USER);
    if (deviceId) user.devices = [...user.devices.filter((x) => x !== deviceId), deviceId].slice(-MAX_IPS_PER_USER);

    if (!user.approved) return { status: 'pending', user: publicUser(user) };

    // токен выдаётся новый на каждый вход: старый перестаёт работать
    const token = crypto.randomBytes(32).toString('hex');
    user.tokenHash = hashToken(token);
    return { status: 'active', token, user: publicUser(user) };
  });
}

/* ---------------- тестовый вход ---------------- */

const TEST_LAST_NAME = 'Тестовый';
const TEST_LETTERS = 'абвгдежзиклмнопрстуфхцчшэюя';

/**
 * Вход без ФИО и ПИН-кода (TEST_LOGIN=1, только на время испытаний).
 *
 * Гость заводится на устройство, а не один на всех: токен у записи один, и
 * общий гость выбрасывал бы предыдущего испытателя при каждом новом входе.
 * Имя выводится из ID устройства, поэтому повторный вход с того же браузера
 * возвращает того же гостя с его проектами. Гость одобрен сразу, без прав
 * владельца; облачные модели — только при TEST_LOGIN_CLOUD=1. В списке людей
 * виден по фамилии и отметке.
 *
 * @returns {{status:'active'|'full', token?:string, user?:object}}
 */
function enterTest({ ip = '', deviceId = '' } = {}) {
  const seed = deviceId || crypto.randomBytes(16).toString('hex');
  const digest = crypto.createHash('sha256').update(`test-login:${seed}`).digest();
  let code = '';
  for (let i = 0; i < 6; i++) code += TEST_LETTERS[digest[i] % TEST_LETTERS.length];
  const firstName = `Гость ${code}`;

  return mutate((store) => {
    let user = store.users.find(
      (u) => normName(u.lastName) === normName(TEST_LAST_NAME) && normName(u.firstName) === normName(firstName),
    );
    if (!user) {
      if (store.users.length >= MAX_USERS) return { status: 'full' };
      user = {
        lastName: TEST_LAST_NAME,
        firstName,
        approved: true,
        // облако гостю — только при TEST_LOGIN_CLOUD=1; дальше флаг правит владелец
        cloudAi: config.testLoginCloud === true,
        note: 'тестовый вход без авторизации (TEST_LOGIN)',
        id: `u_${crypto.randomBytes(8).toString('hex')}`,
        createdAt: new Date().toISOString(),
        lastSeenAt: '',
        lastIps: [],
        devices: [],
        tokenHash: '',
        pinHash: '',
      };
      store.users.push(user);
    }
    // владелец мог снять одобрение с гостя руками: его решение сильнее кнопки
    if (!user.approved) return { status: 'full' };

    user.lastSeenAt = new Date().toISOString();
    const addr = cleanIp(ip);
    if (addr) user.lastIps = [...user.lastIps.filter((x) => x !== addr), addr].slice(-MAX_IPS_PER_USER);
    if (deviceId) user.devices = [...user.devices.filter((x) => x !== deviceId), deviceId].slice(-MAX_IPS_PER_USER);

    const token = crypto.randomBytes(32).toString('hex');
    user.tokenHash = hashToken(token);
    return { status: 'active', token, user: publicUser(user) };
  });
}

/** Выход: токен обнуляется, файл остаётся. */
function logout(token) {
  const u = byToken(token);
  if (!u) return false;
  mutate((store) => {
    const found = store.users.find((x) => x.id === u.id);
    if (found) found.tokenHash = '';
  });
  return true;
}

/** Создание файла при первом старте — чтобы владелец сразу его увидел. */
function init() {
  try { fs.chmodSync(filePath(), 0o600); } catch { /* файла ещё нет или чужая ФС */ }
  const file = filePath();
  if (!fs.existsSync(file)) {
    save(emptyStore());
    console.log(`[users] создан файл пользователей: ${file}`);
  } else {
    readFileIfChanged();
  }
  const s = state();
  console.log(`[users] регистрация: ${s.registration === 'free' ? 'свободная' : 'по одобрению'} · людей: ${s.total}` +
    (s.pending ? ` · ждут одобрения: ${s.pending}` : ''));
}

module.exports = {
  init, state, enter, enterTest, logout, byToken, byId, find, touch, touchIfStale, tokenExpired, publicUser, list, canSeeAllStats,
  normName, cleanName, validNames, hashToken,
  MAX_USERS, NAME_MAX,
  _readFileIfChanged: readFileIfChanged,
};
