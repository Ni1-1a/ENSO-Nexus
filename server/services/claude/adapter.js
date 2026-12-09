'use strict';
const fs = require('fs');
const path = require('path');
const config = require('../../config');
const { db, now } = require('../../db');
const { RESPONSE_SCHEMA, validateResponse } = require('./schema');
const { buildContext } = require('./memory');
const mock = require('./mock');
const modelManager = require('../model-manager');
const progress = require('../progress');
const registry = require('../ai/registry');
const cloudAccess = require('../ai/cloud-access');
const { patientFetch } = require('../ai/patient-fetch');
const prompts = require('../prompts');

/** Каждая ошибка AI-сервера пишется с полной причиной: в консоль и в журнал (config.aiErrorLog, по умолчанию logs/ai-errors.log). */
function logAiError(info) {
  console.error('[local-ai]', info.status || '', String(info.detail || info.message || '').slice(0, 500));
  try {
    // на чистой установке папки logs/ нет — запись молча терялась
    fs.mkdirSync(path.dirname(config.aiErrorLog), { recursive: true });
    fs.appendFileSync(config.aiErrorLog, JSON.stringify({ at: new Date().toISOString(), ...info }) + '\n');
  } catch { /* журнал не должен ронять обработку */ }
}

/**
 * Настоящая причина сетевого сбоя. У undici `err.message` ВСЕГДА «fetch failed»
 * — код (ECONNRESET, ENOTFOUND, UND_ERR_SOCKET, ошибка сертификата) лежит глубже,
 * в цепочке `err.cause`. Без разворачивания сообщение на экране не говорит
 * ничего: 21.08.2026 разбор на Kimi упал с «fetch failed», и по нему нельзя было
 * отличить обрыв сокета от подменённого сертификата.
 */
function networkReason(err) {
  const seen = [];
  for (let e = err, depth = 0; e && typeof e === 'object' && depth < 5; e = e.cause, depth++) {
    const piece = [e.code, e.message].filter(Boolean).join(': ');
    if (piece && !seen.includes(piece)) seen.push(piece);
  }
  // само по себе «fetch failed» бесполезно — держим его только если больше нечего сказать
  const meaningful = seen.filter((piece) => piece !== 'fetch failed');
  return (meaningful.length ? meaningful : seen).join(' ← ') || 'сеть недоступна';
}

/** Провайдеры, которые крутятся на машине владельца, а не в облаке. */
const LOCAL_PROVIDERS = new Set(['lmstudio', 'ollama', 'openai-compat']);
/** Маршруты, которые адаптер умеет исполнять. Всё остальное — явная ошибка, а не подмена. */
const ROUTABLE_PROVIDERS = new Set(['claude', 'claude-sub', 'chatgpt', 'kimi', 'gemini', 'gigachat', 'yandexgpt', 'lmstudio', 'ollama', 'openai-compat', 'demo']);

/** Человеческое имя провайдера для сообщений (берётся из реестра, а не зашито). */
function providerLabel(providerId) {
  const meta = registry.providerMeta(providerId);
  return (meta && meta.label) || `провайдер «${providerId || 'не выбран'}»`;
}

/** Переменная .env с ключом провайдера — чтобы совет при 401 указывал на нужную строку. */
function providerKeyEnv(providerId) {
  const meta = registry.providerMeta(providerId);
  return (meta && meta.keyEnv) || '';
}

/**
 * Переменная .env, задающая бюджет ВЫХОДНЫХ токенов маршрута. Совет «увеличьте
 * LOCAL_AI_MAX_TOKENS» на облачной модели не меняет ничего: у каждого провайдера
 * своя переменная (config.js).
 */
function maxTokensEnv(providerId) {
  if (providerId === 'claude') return 'ANTHROPIC_MAX_TOKENS';
  if (providerId === 'chatgpt') return 'OPENAI_MAX_TOKENS';
  if (providerId === 'kimi') return 'KIMI_MAX_TOKENS';
  if (providerId === 'claude-sub') return 'CLAUDE_SUB_MAX_TOKENS';
  if (providerId === 'gemini') return 'GEMINI_MAX_TOKENS';
  if (providerId === 'gigachat') return 'GIGACHAT_MAX_TOKENS';
  if (providerId === 'yandexgpt') return 'YANDEX_MAX_TOKENS';
  if (LOCAL_PROVIDERS.has(providerId)) return 'LOCAL_AI_MAX_TOKENS';
  return '';
}

/**
 * Секреты из ответа стороннего сервера не должны попасть ни человеку в ленту,
 * ни в журнал: сервер, отдающий эхом заголовки запроса, иначе вернул бы наш
 * же ключ прямо в текст ошибки.
 */
function redactSecrets(text) {
  return String(text || '')
    .replace(/\b(?:sk|rk|pk|ak|sess)-[A-Za-z0-9_*-]{4,}/g, '«ключ скрыт»')
    .replace(/\bAIza[0-9A-Za-z_-]{10,}/g, '«ключ скрыт»')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer «ключ скрыт»')
    .replace(/("?(?:api[_-]?key|authorization|x-api-key)"?\s*[:=]\s*)"?[^"\s,}]{6,}/gi, '$1«ключ скрыт»');
}

/**
 * Человеческое объяснение ошибки провайдера по коду и телу ответа.
 * Подпись — по ФАКТИЧЕСКОМУ провайдеру маршрута (раньше всем, включая ChatGPT и
 * Kimi, отвечал «Локальный AI-сервер»), а совет — разный: 401 повтором не
 * лечится, 429 лечится паузой, 5xx — вообще не на нашей стороне.
 */
function humanizeProviderError(providerId, status, detail) {
  const label = providerLabel(providerId);
  const local = LOCAL_PROVIDERS.has(providerId);
  const msg = providerErrorMessage(detail);
  const tail = providerErrorTail(msg);

  // локальный сервер моделей падает почти всегда из-за памяти и загрузки модели
  if (local) {
    if (/unload/i.test(msg)) {
      return 'Локальная модель была выгружена из памяти (нехватка RAM или конкурирующая задача). Повторите попытку — модель будет загружена заново.';
    }
    if (/failed to load|startup was aborted|insufficient|out of memory/i.test(msg)) {
      return 'Не удалось загрузить выбранную модель — вероятно, ей не хватает памяти. Выберите модель поменьше или повторите позже.';
    }
  }
  if (status === 401 || status === 403) {
    const env = providerKeyEnv(providerId);
    return `${label} не принял ключ доступа (${status}). Повтор не поможет: проверьте ${env ? `${env} в .env` : 'ключ провайдера'} на сервере` +
      `${status === 403 ? ' и права доступа к выбранной модели' : ''}.${tail}`;
  }
  if (status === 402 || (status < 500 && isQuotaMessage(msg))) {
    return `${label}: закончились средства или исчерпана квота аккаунта (${status}). Пополните баланс или дождитесь сброса лимита — до этого запросы проходить не будут.${tail}`;
  }
  if (status === 429) {
    return `${label} ограничил частоту запросов (429). Подождите минуту и повторите; если повторяется постоянно — упёрлись в лимит тарифа.${tail}`;
  }
  if (status === 404) {
    return `${label}: выбранная модель недоступна (404). Выберите другую модель в «Настройках».${tail}`;
  }
  if (status === 400 || status === 422) {
    return `${label} отклонил запрос (${status}).${tail}`;
  }
  if (status >= 500) {
    return `Сервер провайдера — ${label} — вернул ошибку ${status}. Это сбой на его стороне, повторите попытку позже.${tail}`;
  }
  return `${label} вернул ошибку ${status}.${tail} Повторите попытку.`;
}

/** Текст ошибки из тела ответа провайдера (JSON или как есть), без секретов. */
function providerErrorMessage(detail) {
  let msg = '';
  try {
    const j = JSON.parse(detail);
    msg = j.error?.message || (typeof j.error === 'string' ? j.error : '') || j.message || '';
  } catch { /* тело не JSON — берём как есть */ }
  return redactSecrets(String(msg || detail || '')).replace(/\s+/g, ' ').trim();
}

function providerErrorTail(msg) {
  return msg ? ` Ответ сервера: ${msg.slice(0, 200)}` : '';
}

/** Провайдер говорит о деньгах или квоте аккаунта — паузой и повтором не лечится. */
function isQuotaMessage(text) {
  return /insufficient (balance|credit|funds|quota)|billing|exceeded your (current )?quota|out of credit|payment required/i.test(String(text || ''));
}

/**
 * За этими статусами у облака стоит перегрузка провайдера или сбой на его
 * стороне, а не наша ошибка: их лечит пауза и повтор. Kimi отдаёт 429 не только
 * за частоту, но и за «The engine is currently overloaded» (engine_overloaded_error),
 * 529 — «overloaded» у Anthropic-совместимых шлюзов.
 */
const OVERLOAD_STATUSES = new Set([429, 500, 502, 503, 504, 529]);
function retryableProviderStatus(providerId, status, detail) {
  if (!cloudAccess.isCloud(providerId) || !OVERLOAD_STATUSES.has(status)) return false;
  if (isQuotaMessage(providerErrorMessage(detail))) return false;
  // конфигурация шлюза (нет ключа, не тот ключ) повтором тоже не лечится
  if (/no_key|authentication_error|invalid_request_error/i.test(String(detail || ''))) return false;
  return true;
}

/** Потолок одной паузы перед повтором: дольше человек ждать не станет. */
const RETRY_DELAY_CAP_MS = 120000;
/**
 * Пауза перед повтором: Retry-After провайдера (секунды или дата), иначе базовая
 * пауза, удвоенная столько раз, сколько повторов уже было.
 */
function retryDelayMs(retryAfter, netRetry) {
  const base = config.aiCloudRetryDelayMs * 2 ** netRetry;
  let hinted = 0;
  if (retryAfter) {
    const secs = Number(retryAfter);
    hinted = Number.isFinite(secs) ? secs * 1000 : Date.parse(retryAfter) - Date.now();
  }
  return Math.min(hinted > 0 ? Math.max(hinted, 1000) : base, RETRY_DELAY_CAP_MS);
}

function abortedError() {
  return Object.assign(new Error('Обработка прервана'), { name: 'AbortError' });
}

/** «3 раза», «5 раз» — для сообщений о повторах. */
function timesRu(n) {
  const d = n % 10, dd = n % 100;
  if (dd >= 11 && dd <= 14) return `${n} раз`;
  return d >= 2 && d <= 4 ? `${n} раза` : `${n} раз`;
}

/**
 * Пауза перед повтором облачного вызова. Видна в карточке прогресса и в журнале
 * этапов и прерывается вместе с обработкой: молчаливая минута ожидания выглядит
 * как зависший этап, и человек останавливает его и запускает заново руками.
 */
async function waitBeforeRetry({ sessionId, providerId, modelId, signal, progressStep, delay, netRetry, why }) {
  const label = `${why} — повтор ${netRetry + 1} из ${config.aiCloudRetries} через ${humanDuration(delay)}…`;
  console.warn(`[${providerId}] ${label}`);
  progress.set(sessionId, {
    phase: progressStep ? progressStep.phase : 'waiting_model',
    model: modelId, provider: providerId, label,
  });
  logRow(sessionId, 'Повтор запроса к модели', label, 'warn');
  await new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortedError());
    const onAbort = () => { clearTimeout(timer); reject(abortedError()); };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Длительность по-русски: минуты при больших значениях, секунды при малых. */
function humanDuration(ms) {
  return ms >= 60000 ? `${Math.round(ms / 60000)} мин` : `${Math.round(ms / 1000)} с`;
}

/** Явная ошибка вместо тихого ухода на другую (платную!) модель. */
function unknownProviderError(providerId) {
  return new AiUnavailableError(
    `Неизвестный AI-провайдер «${providerId || 'не выбран'}»: запрос никуда не отправлен. ` +
    'Подменять его другой моделью нельзя — выберите провайдера в «Настройках». ' +
    `Известные: ${[...ROUTABLE_PROVIDERS].join(', ')}.`,
  );
}

/** Модель, которая фактически будет использована для маршрута (для шапки и журнала). */
function resolveModel(route) {
  if (!route || !route.provider) return 'не выбрана';
  if (route.provider === 'claude') return route.model || config.anthropicModel;
  if (route.provider === 'chatgpt') return route.model || config.openaiModel;
  if (route.provider === 'kimi') return route.model || config.kimiModel;
  if (route.provider === 'claude-sub') return route.model || config.claudeSubModel;
  if (route.provider === 'gemini') return route.model || config.geminiModel || 'gemini';
  if (route.provider === 'gigachat') return route.model || config.gigachatModel;
  if (route.provider === 'yandexgpt') return route.model || config.yandexModel;
  if (route.provider === 'lmstudio') return route.model || config.localAiModel;
  if (route.provider === 'ollama') return route.model || '';
  if (route.provider === 'demo') return 'demo';
  return route.model || route.provider;
}

let _client = null;
function client() {
  if (!_client) {
    const Anthropic = require('@anthropic-ai/sdk');
    _client = new Anthropic({
      apiKey: config.anthropicApiKey,
      // пусто — SDK сам подставит api.anthropic.com; задано — идём через шлюз
      ...(config.anthropicBaseUrl ? { baseURL: config.anthropicBaseUrl } : {}),
      timeout: config.anthropicRequestTimeoutMs,
      maxRetries: config.anthropicMaxRetries, // SDK retries 429/5xx/network with exponential backoff
    });
  }
  return _client;
}

class BudgetExceededError extends Error {}
class AiUnavailableError extends Error {}

/**
 * Облако — только тем, кому владелец его разрешил (см. ai/cloud-access.js).
 *
 * Проверка стоит на ДНЕ адаптера, у самого вызова модели, а не только в
 * интерфейсе и не только при выборе провайдера в «Настройках»: выбор хранится
 * в сессии и переживает смену правил, а `provider` подставляется в тело
 * запроса клиентом. Гейт, стоящий выше, обходится одной строкой.
 */
function assertCloudAllowed(providerId, sessionId) {
  // выключенный владельцем провайдер (AI_DISABLED_PROVIDERS) — отказ и сохранённому выбору
  if (config.aiDisabledProviders.has(providerId)) {
    throw new AiUnavailableError(`Провайдер «${providerId}» отключён владельцем платформы — выберите другую модель в настройках.`);
  }
  if (!cloudAccess.isCloud(providerId)) return;
  // Провайдер передаётся в проверку: доступ теперь бывает разным у разных
  // сервисов (владелец открыл Kimi всем, остальное оставил себе).
  if (cloudAccess.allowedForSession(sessionId, providerId)) return;
  // Причина отказа называется честно. Адрес старше прав: владельцу на .ru
  // «доступно только владельцу» читалось бы как поломка, а дело в имени.
  if (!cloudAccess.hostAllowed(cloudAccess.hostOf(sessionId), providerId)) {
    throw new AiUnavailableError(cloudAccess.hostDenyMessage());
  }
  throw new AiUnavailableError(cloudAccess.denyMessage(providerId));
}

/**
 * Токен GigaChat к моменту вызова: постоянный ключ авторизации меняется на
 * access_token (30 минут, кэшируется в services/ai/gigachat.js). Сбой обмена —
 * это недоступность сервиса, а не внутренняя ошибка платформы.
 */
async function gigachatToken() {
  try {
    return await require('../ai/gigachat').accessToken();
  } catch (err) {
    throw new AiUnavailableError(`GigaChat: ${err.message}`);
  }
}

/**
 * Потолок обращений к модели на ОДИН анализ (основной вызов + дозапросы
 * продолжения + повторы по схеме).
 *
 * Прежние четыре выбирались за один прогон и превращались в тупик: локальная
 * 8B-модель на семнадцатистраничном ГПЗУ упирается в лимит выходных токенов,
 * два дозапроса продолжения и один повтор по схеме съедают потолок — и человек
 * читает «Потрачено обращений к модели: 4 из 4», не получив ничего. Так закончились
 * пять прогонов из десяти в проверке «Интерфейс. Вариант 2».
 *
 * Теперь потолок настраивается и по умолчанию заметно выше, а склейка обрезанного
 * ответа больше не считается «попыткой»: продолжение — это дочитывание одного
 * ответа, а не новая попытка его получить. Деньги держат два настоящих
 * предохранителя — лимит токенов проекта и лимит запросов человека.
 */
const MAX_ANALYSIS_CALLS = config.maxAnalysisCalls;
/** Сколько раз дозапрашивать продолжение обрезанного ответа. */
const MAX_CONTINUATIONS = config.maxContinuations;

/**
 * Предохранитель проекта. Считаются ЗАПРОСЫ ЧЕЛОВЕКА (анализ, реплика в чате,
 * прогон этапа): лимит заводился против бесконечного цикла. Служебные обращения —
 * распознавание страницы, конспект документа — живут в ai_subrequests и лимит не
 * расходуют: их число задано самими документами, а деньги держит лимит токенов.
 * Сообщение называет числа: «достигнут лимит» без них не подсказывает, что делать.
 */
function checkBudget(session) {
  if (session.ai_requests >= config.maxAiRequestsPerSession) {
    throw new BudgetExceededError(
      `Достигнут лимит запросов к модели для этого проекта: ${session.ai_requests} из ${config.maxAiRequestsPerSession}. ` +
      'Продолжить можно в новом проекте или увеличив MAX_AI_REQUESTS_PER_SESSION на сервере.');
  }
  if (session.input_tokens + session.output_tokens >= config.maxTokensPerSession) {
    const used = session.input_tokens + session.output_tokens;
    throw new BudgetExceededError(
      `Достигнут лимит токенов для этого проекта: ${used.toLocaleString('ru-RU')} из ${config.maxTokensPerSession.toLocaleString('ru-RU')}. ` +
      'Продолжить можно в новом проекте или увеличив MAX_TOKENS_PER_SESSION на сервере.');
  }
}

function recordUsage(sessionId, usage, route = {}, { internal = false } = {}) {
  // Кэш-токены Anthropic ОПЛАЧИВАЮТСЯ (запись 1.25×, чтение 0.1× от входной цены)
  // и в usage.input_tokens не входят. Раньше они не попадали в input_tokens
  // сессии, и лимит maxTokensPerSession был мягче заявленного, а «входные
  // токены» в карточке «Статус» расходились со строкой стоимости рядом.
  const input = (usage?.input_tokens || 0)
    + (usage?.cache_creation_input_tokens || 0)
    + (usage?.cache_read_input_tokens || 0);
  const output = usage?.output_tokens || 0;
  // стоимость облачных запросов (включая кэш-токены Anthropic); локальные — 0
  const cost = require('../pricing').costUsd(route.provider, route.model, usage || {});
  // токены и деньги считаются одинаково; врозь идёт только счётчик запросов —
  // предохранитель проекта не должен выбираться распознаванием чужого скана
  const counter = internal ? 'ai_subrequests' : 'ai_requests';
  db.prepare(
    `UPDATE sessions SET ${counter} = ${counter} + 1, input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, cost_usd = cost_usd + ?, updated_at = ? WHERE id = ?`,
  ).run(input, output, cost, now(), sessionId);
  const cached = (usage?.cache_creation_input_tokens || 0) + (usage?.cache_read_input_tokens || 0);

  /*
   * Тот же расход — строкой события, для вкладки «Статистика».
   *
   * Итог в сессии отвечает «сколько всего» и держит предохранители проекта;
   * из него нельзя достать ни график по дням, ни разбивку по моделям, ни
   * расход конкретного человека. Пишем рядом, а не вместо: ломать
   * предохранители ради отчётности нельзя.
   *
   * Провайдер и модель берутся ФАКТИЧЕСКИЕ (resolveModel), а не как записаны в
   * проекте: у сессии там может стоять пустая строка «по умолчанию», и весь
   * расход свалился бы в модель без имени.
   *
   * Сбой записи не имеет права уронить сам запрос к модели: ответ уже получен
   * и оплачен, терять его из-за отчётности — худшее, что можно сделать.
   */
  try {
    const owner = db.prepare('SELECT user_id FROM sessions WHERE id = ?').get(sessionId);
    db.prepare(`INSERT INTO usage_events
      (session_id, user_id, provider, model, internal, input_tokens, output_tokens,
       cache_write_tokens, cache_read_tokens, cost_usd, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      sessionId,
      (owner && owner.user_id) || '',
      route.provider || '',
      resolveModel(route) || route.model || '',
      internal ? 1 : 0,
      input, output,
      usage?.cache_creation_input_tokens || 0,
      usage?.cache_read_input_tokens || 0,
      cost, now(),
    );
  } catch (err) {
    console.warn('[usage] событие расхода не записано:', err.message);
  }

  console.log(`[tokens] session=${sessionId}${internal ? ' (служебный)' : ''} in=${input}${cached ? ` (из них кэш ${cached})` : ''} out=${output}${cost ? ` cost=$${cost.toFixed(4)}` : ''}`);
}

/** Действующий провайдер сессии: выбор пользователя, иначе глобальный режим сервера. */
function effectiveProvider(session) {
  if (session && session.ai_provider) return { provider: session.ai_provider, model: session.ai_model || '' };
  const fallback = config.aiMode === 'live' ? 'claude' : config.aiMode === 'local' ? 'lmstudio' : 'demo';
  // Умолчание не имеет права быть облачным для того, кому облако закрыто.
  // Тихой подмены ВЫБОРА здесь нет: выбора не было — сессия его не хранит,
  // и человек увидит в шапке ровно ту модель, которая будет работать.
  if (cloudAccess.isCloud(fallback) && !cloudAccess.allowedForSession(session && session.id, fallback)) {
    return { provider: 'lmstudio', model: '' };
  }
  return { provider: fallback, model: '' };
}

/** Returns { text, truncated } — truncated means the output hit the token cap (JSON likely incomplete). */
async function callModel({ system, messages, sessionId, route, signal }) {
  if (route.provider === 'lmstudio') {
    return callOpenAiCompat({ system, messages, sessionId, baseUrl: config.localAiBaseUrl, model: route.model || config.localAiModel, provider: 'lmstudio', signal });
  }
  if (route.provider === 'ollama') {
    return callOpenAiCompat({ system, messages, sessionId, baseUrl: config.ollamaBaseUrl, model: route.model, provider: 'ollama', signal });
  }
  if (route.provider === 'chatgpt') {
    if (!config.openaiApiKey) throw new AiUnavailableError('ChatGPT не настроен: нужен OPENAI_API_KEY на сервере.');
    return callOpenAiCompat({ system, messages, sessionId, baseUrl: config.openaiBaseUrl, apiKey: config.openaiApiKey, model: route.model || config.openaiModel, provider: 'chatgpt', signal });
  }
  if (route.provider === 'claude-sub') {
    if (!config.claudeSubBaseUrl || !config.claudeSubApiKey) throw new AiUnavailableError('Claude по подписке не настроен: нужны CLAUDE_SUB_BASE_URL и CLAUDE_SUB_API_KEY на сервере.');
    return callOpenAiCompat({ system, messages, sessionId, baseUrl: config.claudeSubBaseUrl, apiKey: config.claudeSubApiKey, model: route.model || config.claudeSubModel, provider: 'claude-sub', signal });
  }
  if (route.provider === 'kimi') {
    if (!config.kimiApiKey) throw new AiUnavailableError('Kimi не настроен: нужен KIMI_API_KEY на сервере.');
    return callOpenAiCompat({ system, messages, sessionId, baseUrl: config.kimiBaseUrl, apiKey: config.kimiApiKey, model: route.model || config.kimiModel, provider: 'kimi', signal });
  }
  if (route.provider === 'gemini') {
    return callGemini({ system, messages, sessionId, route, signal, jsonSchema: RESPONSE_SCHEMA });
  }
  if (route.provider === 'gigachat') {
    if (!config.gigachatAuthKey) throw new AiUnavailableError('GigaChat не настроен: нужен GIGACHAT_AUTH_KEY на сервере.');
    assertCloudAllowed('gigachat', sessionId); // до обмена ключа на токен: гейт раньше любого выхода наружу
    return callOpenAiCompat({ system, messages, sessionId, baseUrl: config.gigachatBaseUrl, apiKey: await gigachatToken(), model: route.model || config.gigachatModel, provider: 'gigachat', signal });
  }
  if (route.provider === 'yandexgpt') {
    if (!config.yandexApiKey || !config.yandexFolderId) throw new AiUnavailableError('YandexGPT не настроен: нужны YANDEX_API_KEY и YANDEX_FOLDER_ID на сервере.');
    return callOpenAiCompat({ system, messages, sessionId, baseUrl: config.yandexBaseUrl, apiKey: config.yandexApiKey, model: route.model || config.yandexModel, provider: 'yandexgpt', signal });
  }
  if (route.provider === 'openai-compat') {
    return callOpenAiCompat({ system, messages, sessionId, baseUrl: config.localAiBaseUrl, model: route.model, provider: 'openai-compat', signal });
  }
  if (route.provider === 'demo') {
    throw new AiUnavailableError('Демо-режим: обращение к модели недоступно. Выберите модель в «Настройках».');
  }
  // Тихой подмены провайдера нет: неизвестный маршрут раньше молча уходил в Claude
  // (то есть тратил чужие деньги), а в чате и структурных вызовах — в LM Studio.
  if (route.provider !== 'claude') throw unknownProviderError(route.provider);
  if (!config.anthropicApiKey) throw new AiUnavailableError('Claude не настроен: нужен ANTHROPIC_API_KEY на сервере.');
  const claudeModel = route.model || config.anthropicModel; // выбранная в сессии модель Anthropic
  progress.set(sessionId, {
    phase: 'generating', model: claudeModel, provider: 'claude', role: 'analysis',
    label: `Claude (${claudeModel}) анализирует материалы…`,
  });
  // Стриминг: обязателен для больших max_tokens (иначе HTTP-таймаут) и даёт живой прогресс
  const response = await streamClaude({
    sessionId, signal,
    label: `Claude (${claudeModel}) анализирует материалы…`,
    params: {
      model: claudeModel,
      max_tokens: claudeMaxTokens(claudeModel),
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      output_config: { format: { type: 'json_schema', schema: RESPONSE_SCHEMA } },
      messages: sanitizeMessages(messages),
    },
  });
  recordUsage(sessionId, response.usage, { provider: 'claude', model: claudeModel });
  if (response.stop_reason === 'refusal') {
    throw new AiUnavailableError('Модель отклонила запрос по соображениям безопасности.');
  }
  const text = response.content.find((b) => b.type === 'text')?.text || '';
  return { text, truncated: response.stop_reason === 'max_tokens' };
}

/**
 * Gemini через собственный адаптер (services/ai/gemini.js). Наружу — тот же
 * контракт { text, truncated, reasoning }, что и у остальных провайдеров:
 * специфика формата, ошибок и размышлений заперта внутри адаптера (ТЗ, п. 55–58).
 */
async function callGemini({ system, messages, sessionId, route, signal, jsonSchema, maxTokens, internal = false }) {
  const gemini = require('../ai/gemini');
  const modelId = route.model || config.geminiModel || '';
  assertCloudAllowed('gemini', sessionId);
  progress.set(sessionId, {
    phase: 'generating', model: resolveModel(route), provider: 'gemini', role: 'analysis',
    label: `Gemini (${resolveModel(route)}) анализирует материалы…`, tokensOut: 0,
  });
  try {
    return await gemini.generate({
      system,
      messages: sanitizeMessages(messages),
      model: modelId,
      jsonSchema,
      maxTokens: maxTokens || registry.maxOutputTokens({ provider: 'gemini', model: modelId }),
      signal,
      onProgress: (tokens, thinking) => progress.set(sessionId, {
        phase: 'generating', model: resolveModel(route), provider: 'gemini',
        label: thinking ? 'Gemini размышляет…' : 'Gemini генерирует ответ…', tokensOut: tokens,
      }),
      onUsage: (usage) => recordUsage(sessionId, usage, { provider: 'gemini', model: resolveModel(route) }, { internal }),
    });
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    logAiError({ where: 'gemini', status: err.status, kind: err.geminiKind, detail: String(err.message || '').slice(0, 1000) });
    throw new AiUnavailableError(err.message);
  }
}

/** Потолок выходных токенов модели Anthropic (исключения — в реестре возможностей). */
function claudeMaxTokens(model) {
  return registry.maxOutputTokens({ provider: 'claude', model });
}

/**
 * Стриминговый запрос к Claude с живым прогрессом (оценка ~3,5 симв/токен для
 * русского текста; точный расход берётся из usage финального сообщения).
 */
async function streamClaude({ params, sessionId, label, signal, onText = null }) {
  assertCloudAllowed('claude', sessionId);
  // Anthropic просит помечать запросы обезличенным идентификатором конечного
  // пользователя — тогда срабатывание политики привязывается к нему, а не ко
  // всей организации. ФИО сюда не уходит: metadata.user_id — хэш.
  const endUser = cloudAccess.safetyIdentifier(sessionId);
  if (endUser && !params.metadata) params.metadata = { user_id: endUser };
  const stream = client().messages.stream(params, signal ? { signal } : undefined);
  let chars = 0;
  stream.on('text', (delta) => {
    chars += delta.length;
    if (onText) onText(delta);
    progress.set(sessionId, {
      phase: 'generating', model: params.model, provider: 'claude',
      label, tokensOut: Math.round(chars / 3.5),
    });
  });
  return stream.finalMessage();
}

/** Правило компактности для локальных моделей — от фактического бюджета ответа. */
function compactRule(maxTokens) {
  return `\n\nЖёсткий бюджет ответа — ${Math.max(1000, maxTokens - 2000)} токенов, обрезанный JSON недопустим. Пиши компактно: ` +
    'report_markdown — не длиннее ~1200 слов (только существенное по шагам), message — 3–6 предложений, ' +
    'facts — не более 20, без повторов.';
}

/**
 * Блоки сообщения → content для OpenAI-совместимого API.
 *
 * Решает не бренд, а возможность зрения из реестра (registry.capabilities):
 * ChatGPT, Kimi и vision-модели LM Studio получают НАСТОЯЩУЮ картинку частью
 * `image_url` с data:URL — ровно так, как её шлёт services/doc-vision.js мимо
 * адаптера. Раньше плоский текст с пометкой «в локальном режиме не
 * анализируется» уходил ВСЕМ, и «вопрос по выделенной области» (ТЗ, п. 34)
 * молча превращался в вопрос без картинки, хотя интерфейс обещал обратное.
 *
 * Текстовая модель получает честную пометку — придумывать за неё нельзя.
 */
/**
 * Локальные движки (LM Studio, Ollama) строят из схемы формальную грамматику
 * и требуют, чтобы `type` был строкой: `{"type":["integer","null"]}` они
 * отвергают целиком — «ValueError: 'type' must be a string», а человек видит
 * «Модель вернула некорректный ответ». Облачные провайдеры такой союз
 * принимают, поэтому схему переписываем ТОЛЬКО для локальных.
 */
function isLocalGrammarEngine(providerId) {
  return providerId === 'lmstudio' || providerId === 'ollama' || providerId === 'local';
}

/** `type: ['integer','null']` → `anyOf: [{type:'integer'},{type:'null'}]` по всей схеме. */
function unionTypesToAnyOf(node) {
  if (Array.isArray(node)) return node.map(unionTypesToAnyOf);
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' && Array.isArray(value)) continue;
    out[key] = unionTypesToAnyOf(value);
  }
  if (Array.isArray(node.type)) out.anyOf = node.type.map((t) => ({ type: t }));
  return out;
}

function toOpenAiContent(content, vision) {
  if (typeof content === 'string') return content;
  const blocks = content || [];
  const asText = (b) => {
    if (b.type === 'text') return b.text;
    if (b.type === 'document') return `[PDF-документ «${b.title || 'без имени'}» — передан отдельно текстом]`;
    if (b.type === 'image' || b.type === 'image_url') return '[изображение не передано: выбранная модель не умеет работать с изображениями]';
    return '';
  };
  if (!vision) return blocks.map(asText).filter((t) => t && t.trim()).join('\n\n');

  const parts = [];
  for (const b of blocks) {
    if (b.type === 'image' && b.source && b.source.data) {
      const media = b.source.media_type || 'image/png';
      parts.push({ type: 'image_url', image_url: { url: `data:${media};base64,${b.source.data}` } });
    } else if (b.type === 'image_url' && b.image_url) {
      parts.push(b);
    } else {
      const text = asText(b);
      if (text && text.trim()) parts.push({ type: 'text', text });
    }
  }
  // картинок в сообщении не оказалось — не усложняем запрос массивом частей
  if (!parts.some((p) => p.type === 'image_url')) {
    return parts.map((p) => p.text).join('\n\n');
  }
  return parts;
}

const EMPTY_ASSISTANT_TEXT = '(модель не вернула текст)';

/**
 * Пустые сообщения строгие API отклоняют с 400 («the message at position N with
 * role 'assistant' must not be empty» у Moonshot, «text content blocks must be
 * non-empty» у Anthropic). Пустое сообщение пользователя ничего не несёт — его
 * выбрасываем; пустой ответ модели заменяем явной заглушкой, чтобы не сбить
 * чередование ролей. Источники пустоты: ответ рассуждающей модели, целиком
 * ушедший в размышления; сообщение из истории БД; блок-картинка, у которой в
 * локальном режиме нет текстового представления.
 */
function sanitizeMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (typeof m.content === 'string') {
      if (m.content.trim()) out.push(m);
      else if (m.role === 'assistant') out.push({ ...m, content: EMPTY_ASSISTANT_TEXT });
      continue;
    }
    const blocks = (m.content || []).filter((b) => b.type !== 'text' || (b.text && b.text.trim()));
    if (blocks.length) out.push({ ...m, content: blocks });
    else if (m.role === 'assistant') out.push({ ...m, content: EMPTY_ASSISTANT_TEXT });
  }
  return out;
}

/* ---------- бюджет контекста: промпт + ответ должны помещаться в окно модели ---------- */
/**
 * Замер 2026-08-05: чистый русский текст в токенизаторе Qwen ≈ 2,5 симв/токен,
 * но реальный промпт (system + JSON + markdown + числа) показал 2,04 — берём 2,0
 * с запасом. Фактическое соотношение печатается в лог после каждого ответа.
 */
const CHARS_PER_TOKEN = 2.0;

/**
 * Длина содержимого в символах. У сообщения с картинкой content — массив частей;
 * картинка считается по грубой оценке 1500 токенов (иначе бюджет контекста
 * локальной модели врёт ровно на неё).
 */
const IMAGE_CHARS_EST = 3000;
function contentChars(content) {
  if (typeof content === 'string') return content.length;
  return (content || []).reduce(
    (s, b) => s + (b.type === 'text' ? String(b.text || '').length : IMAGE_CHARS_EST), 0,
  );
}

function messagesChars(messages) {
  return messages.reduce((s, m) => s + contentChars(m.content), 0);
}

/**
 * Справедливый делёж бюджета между документами: маленькие идут целиком,
 * большие делят остаток поровну. Раньше усечение резало ХВОСТ общего текста —
 * последние загруженные документы теряли конец (а то и исчезали целиком),
 * тогда как первый, самый объёмный скан, уходил модели без потерь.
 */
function fairLimits(sizes, budget) {
  const limits = sizes.slice();
  const total = sizes.reduce((s, x) => s + x, 0);
  if (!sizes.length || total <= budget) return limits;
  const order = sizes.map((s, i) => [s, i]).sort((a, b) => a[0] - b[0]);
  let remaining = Math.max(0, budget);
  let left = order.length;
  for (const [size, i] of order) {
    const share = Math.floor(remaining / left);
    const take = Math.min(size, share);
    limits[i] = take;
    remaining -= take;
    left--;
  }
  return limits;
}

/** Ни один документ не должен исчезнуть из контекста совсем: минимум на документ. */
const DOC_MIN_CHARS = 2500;

/** Честное усечение текста одного документа с пометкой и закрывающим тегом. */
function cutDocText(text, limit, floor = DOC_MIN_CHARS) {
  const s = String(text || '');
  if (s.length <= limit) return s;
  const closing = /<\/uploaded_document>\s*$/.test(s) ? '\n</uploaded_document>\n\n' : '';
  const keep = Math.max(floor, limit - 220);
  return s.slice(0, keep) +
    `\n…[⚠ Текст документа ОБРЕЗАН по лимиту контекста модели: показано ${keep} из ${s.length} символов ` +
    `(${Math.round((keep / s.length) * 100)} %). Конец документа модели не передан.]` + closing;
}

/** Пол на документ: обычно DOC_MIN_CHARS, но при десятке документов и тесном бюджете — доля бюджета. */
function docFloor(count, budgetChars) {
  return Math.max(300, Math.min(DOC_MIN_CHARS, Math.floor(Math.max(0, budgetChars) / Math.max(1, count))));
}

/**
 * Укладывает строку с документами (<uploaded_document>…</uploaded_document>
 * подряд) в бюджет символов: делит его между документами по справедливости.
 */
function fitDocumentsText(content, budgetChars) {
  const parts = String(content || '').split(/(?=<uploaded_document\b)/);
  const sizes = parts.map((p) => p.length);
  const limits = fairLimits(sizes, budgetChars);
  const floor = docFloor(parts.length, budgetChars);
  return parts.map((p, i) => (limits[i] < p.length ? cutDocText(p, limits[i], floor) : p)).join('');
}

/** То же для массива блоков документов (до склейки в строку). */
function fitDocumentBlocks(blocks, budgetChars) {
  const list = Array.isArray(blocks) ? blocks : [];
  const sizes = list.map((b) => (b.type === 'text' ? String(b.text || '').length : IMAGE_CHARS_EST));
  const limits = fairLimits(sizes, budgetChars);
  const floor = docFloor(list.length, budgetChars);
  return list.map((b, i) => (b.type === 'text' && limits[i] < sizes[i] ? { ...b, text: cutDocText(b.text, limits[i], floor) } : b));
}

/**
 * Одно и то же предупреждение о сокращении не пишется в журнал десять раз
 * подряд: на боевом прогоне 09.09.2026 карточка «Материалы сокращены под
 * контекст модели» появлялась после каждого повтора запроса — тринадцать
 * одинаковых строк за полтора часа, и человек прочитал это как ошибку.
 */
const trimEventSeen = new Map();
const TRIM_EVENT_REPEAT_MS = 30 * 60 * 1000;
function recordTrimEvent(sessionId, detail) {
  if (!sessionId) return;
  const key = `${sessionId}|${detail}`;
  const last = trimEventSeen.get(key) || 0;
  if (Date.now() - last < TRIM_EVENT_REPEAT_MS) return;
  trimEventSeen.set(key, Date.now());
  if (trimEventSeen.size > 500) trimEventSeen.delete(trimEventSeen.keys().next().value);
  try {
    db.prepare('INSERT INTO events (session_id, stage, detail, level, created_at) VALUES (?,?,?,?,?)')
      .run(sessionId, 'Материалы сокращены под контекст модели', detail, 'warn', now());
  } catch { /* журнал не должен ронять обработку */ }
}

/**
 * Усекает промпт до budgetChars, жертвуя в порядке важности:
 * старая история диалога → выдержки базы знаний → тексты документов → состояние сессии.
 * System (первое) и текущая инструкция (последнее сообщение) не трогаются.
 * Возвращает человекочитаемый список того, что было сокращено.
 */
function trimToBudget(messages, budgetChars) {
  const notes = [];
  const kindOf = (m) => {
    // у сообщения с картинкой content — массив частей: смотрим первую текстовую
    const head = typeof m.content === 'string'
      ? m.content.slice(0, 30)
      : String(((m.content || []).find((b) => b.type === 'text') || {}).text || '').slice(0, 30);
    if (head.startsWith('<session_state>')) return 'state';
    if (head.startsWith('<knowledge_base>')) return 'kb';
    if (head.startsWith('<uploaded_document')) return 'docs';
    return 'history';
  };
  const over = () => messagesChars(messages) - budgetChars;

  // 1) старые сообщения истории; system, финальная инструкция и последние 4 реплики сохраняются
  let removed = 0;
  while (over() > 0) {
    const history = messages
      .map((m, i) => ({ m, i }))
      .filter(({ m, i }) => i > 0 && i < messages.length - 1 && kindOf(m) === 'history');
    if (history.length <= 4) break;
    messages.splice(history[0].i, 1);
    removed++;
  }
  if (removed) notes.push(`убрано ${removed} старых сообщений истории`);

  // 2) выдержки базы знаний
  if (over() > 0) {
    const kb = messages.find((m) => kindOf(m) === 'kb' && typeof m.content === 'string');
    if (kb && kb.content.length > 8000) {
      kb.content = kb.content.slice(0, 8000) + '\n…[выдержки сокращены по лимиту контекста]\n</knowledge_base>';
      notes.push('сокращены выдержки базы знаний');
    }
  }

  // 3) тексты документов — бюджет делится между документами по справедливости:
  //    маленькие целиком, большие поровну (fairLimits), а не хвост общего текста
  if (over() > 0) {
    const docs = messages.find((m) => kindOf(m) === 'docs' && typeof m.content === 'string');
    if (docs && docs.content.length > 8000) {
      const keep = Math.max(8000, docs.content.length - over());
      if (keep < docs.content.length) {
        const before = docs.content.length;
        docs.content = fitDocumentsText(docs.content, keep);
        notes.push(`тексты документов ужаты с ${Math.round(before / 1000)} до ${Math.round(docs.content.length / 1000)} тыс. символов`);
      }
    }
  }

  // 4) состояние сессии — крайний случай
  if (over() > 0) {
    const st = messages.find((m) => kindOf(m) === 'state' && typeof m.content === 'string');
    if (st && st.content.length > 6000) {
      st.content = st.content.slice(0, 6000) + '\n…[состояние сокращено]\n</session_state>';
      notes.push('сокращено состояние сессии');
    }
  }
  return notes;
}

/**
 * Чтение SSE-потока /chat/completions; onToken(count, thinking) — для живого прогресса.
 * Размышления рассуждающих моделей (kimi-k3 и подобные) приходят отдельным полем
 * delta.reasoning_content и в text не попадают — иначе они ломают разбор JSON,
 * но считать их надо: они расходуют тот же бюджет выходных токенов.
 */
async function readSseStream(res, onToken, onText = null) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '', text = '', reasoning = '', usage = null, finish = null, tokens = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let obj;
      try { obj = JSON.parse(payload); } catch { continue; }
      const choice = obj.choices && obj.choices[0];
      const delta = choice?.delta?.content || '';
      const think = choice?.delta?.reasoning_content || choice?.delta?.reasoning || '';
      if (think) { reasoning += think; tokens++; onToken(tokens, true); }
      if (delta) { text += delta; tokens++; onToken(tokens, false); if (onText) onText(delta); }
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (obj.usage) usage = obj.usage;
    }
  }
  return { text, reasoning, usage, truncated: finish === 'length' };
}

/** Модели OpenAI, отклонившие параметр reasoning_effort (не отправлять повторно). */
const openaiNoReasoningEffort = new Set();

/**
 * progressStep — подпись шага для индикатора, когда вызов обслуживает НЕ основную
 * генерацию: распознавание страницы у doc-vision длится минуты, и без этого
 * карточка прогресса на каждой странице перескакивала с «Изучение документации»
 * на «Обработка запроса моделью» и обратно — семнадцать раз на один скан.
 */
async function callOpenAiCompat({ system, messages, sessionId, baseUrl, apiKey = '', model, provider = '', jsonSchema = true, maxTokens, stream = true, attempt = 1, logTrimEvent = true, signal = null, progressStep = null, internal = false, netRetry = 0, noThink = false, onText = null }) {
  const modelId = model || config.localAiModel;
  const isLmStudio = baseUrl === config.localAiBaseUrl;
  const providerId = provider || (isLmStudio ? 'lmstudio' : 'openai-compat');
  assertCloudAllowed(providerId, sessionId);
  // облачным моделям даём не меньше 30 мин: генерация сотен тысяч токенов долгая
  const isCloud = cloudAccess.isCloud(providerId);
  const timeoutMs = isCloud ? Math.max(config.localAiTimeoutMs, 1800000) : config.localAiTimeoutMs;

  // Явная загрузка модели с нужным контекстом (вместо непредсказуемого JIT):
  // при нехватке памяти менеджер осознанно выгружает другие модели.
  if (isLmStudio) {
    try {
      await modelManager.ensureLoaded(modelId, {
        signal,
        onProgress: (text) => {
          console.log('[model-manager]', text);
          progress.set(sessionId, { phase: 'loading_model', label: text, model: modelId, provider: 'lmstudio' });
        },
      });
    } catch (err) {
      if (signal && signal.aborted) throw Object.assign(new Error('Обработка прервана'), { name: 'AbortError' });
      console.warn('[model-manager]', err.message); // не фатально: сервер может догрузить JIT
    }
  }

  /*
   * Бюджет окна модели. ПЕРВЫМ обслуживается ПРОМПТ, ответ берёт остаток.
   *
   * Прежний порядок был обратный, и это стоило прогона. Логика «промпту
   * гарантируется не меньше четверти окна» при LOCAL_AI_MAX_TOKENS = размеру
   * окна выдавала ровно четверть: ответ зажимался до 68 813 токенов, а промпту
   * доставалось 24 576 токенов ≈ 49 тыс. символов при комплекте в 81 тыс.
   * Техническое задание обрезалось, площадь и этажность до модели не доходили,
   * и анализ честно спрашивал «какая этажность объекта?» — данные были в файле,
   * которого он не увидел. Проверено живым прогоном 2026-08-12.
   *
   * Документы — это данные, которые нам дали; их нельзя резать ради длины
   * ответа. Ответ мы вправе просить короче. Поэтому: промпт занимает столько,
   * сколько ему нужно, ответу достаётся остаток, и лишь когда остатка меньше
   * рабочего минимума — режется промпт.
   */
  const ctxTokens = isLmStudio ? modelManager.desiredContext(modelId) : 0;
  const reserveTokens = ctxTokens ? Math.max(2048, Math.round(ctxTokens * 0.05)) : 0;
  const modelCaps = registry.capabilities(providerId, modelId);
  /**
   * Ниже этого ответа не собрать: отчёт со схемой в него не поместится.
   *
   * Думающей модели минимума в 4 тыс. мало: размышления идут в тот же лимит,
   * и при промпте в 65 тыс. токенов окна 72 тыс. ответу оставалось ~3 тыс. —
   * модель додумывала до обрыва, JSON не завершался, и платформа переспрашивала
   * «короче» двенадцать раз по шесть минут (боевой прогон 09.09.2026). Поэтому
   * думающей модели гарантируется пятая часть окна, а промпт ужимается под неё.
   */
  const MIN_OUTPUT_TOKENS = modelCaps.reasoning && !noThink
    ? Math.min(16384, Math.max(4096, Math.round(ctxTokens * 0.2)))
    : 4096;
  let effMaxTokens = maxTokens
    || registry.maxOutputTokens({ provider: providerId, model: modelId })
    || config.localAiMaxTokens;
  if (ctxTokens) {
    const promptTokens = Math.ceil(messagesChars([{ content: system }, ...messages]) / CHARS_PER_TOKEN);
    const room = ctxTokens - promptTokens - reserveTokens;
    // ответу — остаток окна, но не больше запрошенного и не меньше рабочего минимума
    effMaxTokens = Math.max(MIN_OUTPUT_TOKENS, Math.min(effMaxTokens, room));
  }

  // зрение спрашивается у реестра возможностей, а не у бренда провайдера
  const canSeeImages = !!modelCaps.vision;
  const body = {
    model: modelId,
    max_tokens: effMaxTokens,
    temperature: 0.2,
    messages: [
      { role: 'system', content: jsonSchema ? system + compactRule(effMaxTokens) : system },
      ...sanitizeMessages(messages.map((m) => ({ role: m.role, content: toOpenAiContent(m.content, canSeeImages) }))),
    ],
  };
  if (stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }
  // структурный вывод просим только у тех, кто его умеет (ТЗ, п. 57 и 72).
  // jsonSchema: true — схема анализа; {name, schema} — любая другая (правила ограничений и т.п.)
  if (jsonSchema && modelCaps.structuredOutput) {
    const spec = jsonSchema === true
      ? { name: 'genplan_analysis', schema: RESPONSE_SCHEMA }
      : jsonSchema;
    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name: spec.name || 'structured_output',
        strict: true,
        // локальные движки строят грамматику из схемы и союз типов не понимают
        schema: isLocalGrammarEngine(providerId) ? unionTypesToAnyOf(spec.schema) : spec.schema,
      },
    };
  }

  // Бюджет контекста: промпт + max_tokens не должны превышать окно модели,
  // иначе LM Studio вернёт 400 или молча отбросит середину промпта.
  if (isLmStudio) {
    // Режем промпт ТОЛЬКО до предела, за которым не соберётся даже минимальный
    // ответ. Считать порог от запрошенного бюджета ответа значило бы выбрасывать
    // документы ради длины отчёта, которую всё равно никто не заказывал.
    const budgetChars = Math.floor((ctxTokens - MIN_OUTPUT_TOKENS - reserveTokens) * CHARS_PER_TOKEN);
    const beforeChars = messagesChars(body.messages);
    if (beforeChars > budgetChars) {
      const notes = trimToBudget(body.messages, budgetChars);
      const afterChars = messagesChars(body.messages);
      const detail = `${Math.round(beforeChars / 1000)} → ${Math.round(afterChars / 1000)} тыс. символов `
        + `(окно модели ${ctxTokens.toLocaleString('ru-RU')} токенов, ответу оставлено ${MIN_OUTPUT_TOKENS.toLocaleString('ru-RU')}): `
        + `${notes.join('; ') || 'сокращать нечего'}. `
        + 'Модель видит документы не полностью — для полного разбора нужна модель с большим окном.';
      console.warn(`[local-ai] промпт превышает контекст ${ctxTokens} токенов — ${notes.length ? 'усечён' : 'усечь не удалось'} (${detail})`);
      if (logTrimEvent && notes.length) recordTrimEvent(sessionId, detail);
    }
    // финальный зажим: ответу — не больше, чем осталось в окне после промпта
    const promptTokensEst = Math.ceil(messagesChars(body.messages) / CHARS_PER_TOKEN);
    const room = ctxTokens - promptTokensEst - reserveTokens;
    if (room < body.max_tokens) {
      body.max_tokens = Math.max(1024, room);
      if (jsonSchema) body.messages[0].content = system + compactRule(body.max_tokens);
    }
  }

  // Служебным запросам (конспект документа, резюме диалога) размышления не
  // нужны: у думающей локальной модели они съедали весь бюджет ответа, и
  // конспект выходил пустым — без единой ошибки в журнале.
  if (noThink && isLmStudio && modelCaps.reasoning) body.chat_template_kwargs = { enable_thinking: false };

  // Kimi K2.6+: temperature фиксирована моделью («only 1 is allowed») — не отправляем
  if (providerId === 'kimi') delete body.temperature;

  // Яндекс принимает только полный URI модели: короткое имя из пикера
  // дополняется каталогом владельца здесь, а везде выше — в журнале, статистике
  // и шапке прогресса — модель остаётся под коротким именем, без каталога.
  if (providerId === 'yandexgpt' && !/^(gpt|ds):\/\//.test(body.model)) {
    body.model = `gpt://${config.yandexFolderId}/${body.model}`;
  }

  // OpenAI: современные модели принимают только max_completion_tokens
  // и температуру по умолчанию (нестандартная возвращает 400).
  // reasoning_effort=low экономит токены размышлений (входят в лимит ответа).
  if (providerId === 'chatgpt') {
    body.max_completion_tokens = body.max_tokens;
    delete body.max_tokens;
    delete body.temperature;
    if (config.openaiReasoningEffort && !openaiNoReasoningEffort.has(modelId)) {
      body.reasoning_effort = config.openaiReasoningEffort;
    }
    // Приложение с несколькими людьми обязано называть провайдеру конечного
    // пользователя: без этого любое срабатывание модерации у любого из них
    // ложится на организацию целиком. Уходит хэш, не ФИО.
    const endUser = cloudAccess.safetyIdentifier(sessionId);
    if (endUser) body.safety_identifier = endUser;
  } else if (providerId === 'kimi') {
    /*
     * У Moonshot своего `safety_identifier` в контракте нет, но обычное поле
     * `user` он принимает (проверено запросом 2026-08-20, HTTP 200). С тех пор
     * как Kimi открыт всем вошедшим, один ключ обслуживает пятерых, и это
     * ровно та конфигурация, за которую отключили аккаунт OpenAI. Пусть у
     * провайдера будет видно, что запросы принадлежат разным людям.
     */
    const endUser = cloudAccess.safetyIdentifier(sessionId);
    if (endUser) body.user = endUser;
  }

  progress.set(sessionId, {
    phase: progressStep ? progressStep.phase : 'waiting_model',
    model: modelId, provider: providerId,
    // Чем СЕЙЧАС занята показанная модель. Без этого распознавание сканов
    // выглядело как подмена: в журнале «анализ ведёт meta-llama-3.1-8b», а в
    // шапке прогресса — qwen3-vl-8b, потому что слепая модель не читает картинки
    // и страницы уходят локальной vision-модели. Модель не менялась — менялась
    // работа, и теперь это написано.
    role: progressStep ? (progressStep.role || 'ocr') : 'analysis',
    label: progressStep ? progressStep.label : `Запрос отправлен — модель ${modelId} обрабатывает контекст…`,
    tokensOut: 0,
  });

  // пока запрос выполняется, модель числится занятой — её нельзя вытеснять из памяти
  if (isLmStudio) modelManager.acquireUse(modelId);
  try {

  let res;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const payload = JSON.stringify(body);
  /*
   * Транспортный сбой — это не отказ сервиса: тело запроса сервер ещё не принял,
   * поэтому повтор безопасен и ничего не дублирует. Раньше повторялись только
   * ОТВЕТЫ с плохим статусом (модель выгружена, потолок токенов), а одиночный
   * обрыв сокета валил весь этап — и не оставлял следа, потому что logAiError
   * звался лишь в ветке `!res.ok`. Проверено 21.08.2026: в ai-errors.log на VPS
   * не было ни строки про упавший прогон Kimi.
   */
  const NET_ATTEMPTS = 2;
  for (let netAttempt = 1; ; netAttempt++) {
    // сигнал таймаута одноразовый — на каждую попытку нужен свой
    const fetchSignal = signal
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
      : AbortSignal.timeout(timeoutMs);
    try {
      res = await patientFetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: payload,
        signal: fetchSignal,
      });
      break;
    } catch (err) {
      if (signal && signal.aborted) {
        throw Object.assign(new Error('Обработка прервана'), { name: 'AbortError' });
      }
      const host = baseUrl.replace(/https?:\/\//, '').split('/')[0];
      // «локальность» определяет ПРОВАЙДЕР, а не адрес: облачный провайдер на
      // корпоративном прокси 127.0.0.1 — всё равно облачный
      const isLocal = LOCAL_PROVIDERS.has(providerId);
      const label = providerLabel(providerId);
      const waited = humanDuration(timeoutMs);
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        logAiError({ where: 'chat/completions', provider: providerId, model: modelId, baseUrl, attempt, netAttempt, detail: `таймаут ${waited}` });
        throw new AiUnavailableError(isLocal
          ? `Локальная нейросеть сейчас недоступна: не ответила за ${waited} — вероятно, занята другой задачей. Повторите позже.`
          : `${label} не ответил за ${waited} (${host}). Запрос прерван по таймауту — повторите позже или выберите модель побыстрее.`);
      }
      const reason = redactSecrets(networkReason(err)).slice(0, 200);
      logAiError({ where: 'chat/completions', provider: providerId, model: modelId, baseUrl, attempt, netAttempt, detail: `сеть: ${reason}` });
      if (netAttempt < NET_ATTEMPTS) {
        console.warn(`[${providerId}] обрыв связи с ${host} (${reason}) — повтор ${netAttempt + 1}/${NET_ATTEMPTS} через 2 с`);
        progress.set(sessionId, {
          phase: 'waiting_model', model: modelId, provider: providerId,
          label: `Связь с ${label} оборвалась — повторяю запрос…`,
        });
        await new Promise((r) => setTimeout(r, 2000));
        if (signal && signal.aborted) throw Object.assign(new Error('Обработка прервана'), { name: 'AbortError' });
        continue;
      }
      throw new AiUnavailableError(isLocal
        ? `Локальная нейросеть сейчас недоступна: сервер моделей (LM Studio/Ollama) не отвечает (${host}: ${reason.slice(0, 120)}). Запустите его или выберите облачную модель в «Настройках» — и повторите.`
        : `Соединение с ${label} оборвалось (${host}: ${reason.slice(0, 120)}). ` +
          'Проверьте доступ в интернет и повторите попытку.');
    }
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    logAiError({ where: 'chat/completions', provider: providerId, status: res.status, model: modelId, baseUrl, attempt, detail: redactSecrets(detail).slice(0, 2000) });
    // Перегрузка облака (429 «engine overloaded», 5xx) — переждать и повторить.
    // Проверяется РАНЬШЕ переговоров о параметрах: тело 502 от шлюза мака содержит
    // «upstream_error» и попадало бы под повтор «без стриминга» по /stream/i.
    // Раньше 429 сразу становился ошибкой этапа с советом «подождите минуту»,
    // и человек перезапускал анализ руками — притом что перегрузка Kimi проходит
    // за минуту сама (09.09.2026: 429 между двумя успешными запросами).
    if (retryableProviderStatus(providerId, res.status, detail)) {
      const label = providerLabel(providerId);
      if (netRetry < config.aiCloudRetries) {
        const delay = retryDelayMs(res.headers.get('retry-after'), netRetry);
        await waitBeforeRetry({
          sessionId, providerId, modelId, signal, progressStep, delay, netRetry,
          why: `${label} перегружен (${res.status})`,
        });
        return callOpenAiCompat({ system, messages, sessionId, baseUrl, apiKey, model, provider: providerId, jsonSchema, maxTokens, stream, attempt, logTrimEvent: false, signal, progressStep, internal, netRetry: netRetry + 1, noThink });
      }
      const tried = netRetry
        ? `не принял запрос ${timesRu(netRetry + 1)} подряд, с паузами до ${humanDuration(retryDelayMs(null, netRetry - 1))}`
        : 'не принял запрос';
      throw new AiUnavailableError(
        `${label} перегружен (${res.status}) и ${tried}. ` +
        'Это сбой на стороне провайдера: подождите несколько минут и повторите — или выберите другую модель в «Настройках».' +
        providerErrorTail(providerErrorMessage(detail)));
    }
    // Модель выгружена/не найдена — загружаем через менеджер и повторяем.
    // Только для локальных серверов: у облака «model not found» повтором не лечится,
    // а пауза 15 и 30 с превращала мгновенную ошибку в минуту ожидания.
    if (LOCAL_PROVIDERS.has(providerId)
      && /unload|not loaded|no models? loaded|model.*not found|failed to load/i.test(detail) && attempt <= 2) {
      console.warn(`[local-ai] модель недоступна, повтор ${attempt}/2 после явной загрузки`);
      if (signal && signal.aborted) throw Object.assign(new Error('Обработка прервана'), { name: 'AbortError' });
      if (isLmStudio) {
        try {
          await modelManager.ensureLoaded(modelId, {
            signal,
            onProgress: (text) => progress.set(sessionId, { phase: 'loading_model', label: text, model: modelId }),
          });
        } catch (err) {
          if (signal && signal.aborted) throw Object.assign(new Error('Обработка прервана'), { name: 'AbortError' });
          console.warn('[model-manager]', err.message);
        }
      } else {
        await new Promise((r) => setTimeout(r, attempt * 15000));
      }
      return callOpenAiCompat({ system, messages, sessionId, baseUrl, apiKey, model, provider: providerId, jsonSchema, maxTokens, stream, attempt: attempt + 1, logTrimEvent: false, signal, progressStep, internal, netRetry, noThink });
    }
    // запрошенный лимит больше потолка модели — повтор с её собственным потолком
    const capMatch = detail.match(/(?:at most|maximum(?: of)?|<=)\s*(\d{4,})/i);
    if (providerId === 'chatgpt' && /max_(completion_)?tokens/i.test(detail) && capMatch && attempt <= 2) {
      const cap = parseInt(capMatch[1], 10);
      if (cap > 0 && cap < effMaxTokens) {
        console.warn(`[openai] модель ${modelId} поддерживает максимум ${cap} выходных токенов — повтор с этим лимитом`);
        return callOpenAiCompat({ system, messages, sessionId, baseUrl, apiKey, model, provider: providerId, jsonSchema, maxTokens: cap, stream, attempt: attempt + 1, logTrimEvent: false, signal, progressStep, internal, netRetry, noThink });
      }
    }
    // модель не принимает reasoning_effort — запомнить и повторить без него
    if (providerId === 'chatgpt' && /reasoning[._]?effort/i.test(detail) && !openaiNoReasoningEffort.has(modelId)) {
      openaiNoReasoningEffort.add(modelId);
      return callOpenAiCompat({ system, messages, sessionId, baseUrl, apiKey, model, provider: providerId, jsonSchema, maxTokens, stream, attempt, logTrimEvent: false, signal, progressStep, internal, netRetry, noThink });
    }
    // сервер не понял параметры стриминга — повтор без стриминга
    if (stream && /stream/i.test(detail)) {
      return callOpenAiCompat({ system, messages, sessionId, baseUrl, apiKey, model, provider: providerId, jsonSchema, maxTokens, stream: false, attempt, logTrimEvent: false, signal, progressStep, internal, netRetry, noThink });
    }
    // некоторые модели не принимают json_schema — один повтор в режиме «просто JSON»
    if (jsonSchema && /json_schema|response_format|structured/i.test(detail)) {
      return callOpenAiCompat({
        system: system + '\n\n' + prompts.load('tasks/json-only'),
        messages, sessionId, baseUrl, apiKey, model, provider: providerId, jsonSchema: false, maxTokens, stream, logTrimEvent: false, signal, progressStep, internal, netRetry, noThink,
      });
    }
    throw new AiUnavailableError(humanizeProviderError(providerId, res.status, detail));
  }

  let text, reasoning = '', usage, truncated;
  try {
    if (stream) {
      ({ text, reasoning, usage, truncated } = await readSseStream(res, (tokens, thinking) => {
        progress.set(sessionId, {
          phase: progressStep ? progressStep.phase : 'generating',
          model: modelId, provider: providerId,
          label: progressStep ? progressStep.label
            : thinking ? `Модель ${modelId} размышляет…` : `Модель ${modelId} генерирует ответ…`,
          tokensOut: tokens,
        });
      }, onText));
    } else {
      const data = await res.json();
      const choice = data.choices && data.choices[0];
      text = choice?.message?.content || '';
      reasoning = choice?.message?.reasoning_content || '';
      truncated = choice?.finish_reason === 'length';
      usage = data.usage;
    }
  } catch (err) {
    if (signal && signal.aborted) throw abortedError();
    const label = providerLabel(providerId);
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new AiUnavailableError(`${label}: модель ${modelId} не успела завершить ответ за ${humanDuration(timeoutMs)}. Повторите или упростите задачу.`);
    }
    /*
     * Обрыв ответа на середине («terminated»): шлюз мака рвёт поток, когда
     * соединение с провайдером глохнет (в журнале шлюза — «read ETIMEDOUT»
     * посреди SSE, 09.09.2026). Тело запроса провайдер принял, ответ уже
     * не доедет — единственный выход повторить запрос целиком. Раньше обрыв
     * сразу валил этап, и логов о нём в ai-errors.log не оставалось.
     */
    const reason = redactSecrets(String(err && err.message || '')).slice(0, 120);
    logAiError({ where: 'chat/completions', provider: providerId, model: modelId, baseUrl, attempt, netRetry, detail: `обрыв ответа: ${reason}` });
    if (cloudAccess.isCloud(providerId) && netRetry < config.aiCloudRetries) {
      await waitBeforeRetry({
        sessionId, providerId, modelId, signal, progressStep, delay: retryDelayMs(null, netRetry), netRetry,
        why: `Ответ ${label} оборвался на середине (${reason})`,
      });
      return callOpenAiCompat({ system, messages, sessionId, baseUrl, apiKey, model, provider: providerId, jsonSchema, maxTokens, stream, attempt, logTrimEvent: false, signal, progressStep, internal, netRetry: netRetry + 1, noThink });
    }
    throw new AiUnavailableError(`Соединение с ${label} оборвалось на середине ответа: ${reason}.` +
      (netRetry ? ` Платформа повторила запрос ${timesRu(netRetry)} — не помогло.` : '') + ' Повторите попытку.');
  }
  recordUsage(sessionId, {
    input_tokens: usage?.prompt_tokens || 0,
    output_tokens: usage?.completion_tokens || 0,
  }, { provider: providerId, model: modelId }, { internal });
  if (isLmStudio && usage?.prompt_tokens) {
    // калибровка оценки CHARS_PER_TOKEN по фактическому расходу токенов
    const sentChars = messagesChars(body.messages);
    console.log(`[local-ai] калибровка: ${(sentChars / usage.prompt_tokens).toFixed(2)} симв/токен (промпт ${usage.prompt_tokens} ток., ${Math.round(sentChars / 1000)} тыс. симв.)`);
  }
  return { text, truncated, reasoning };

  } finally {
    if (isLmStudio) modelManager.releaseUse(modelId);
  }
}

/**
 * «Изучение документации»: сканы и графика распознаются vision-моделью ДО того,
 * как документы уйдут текстом.
 *
 * Вынесено из runAnalysis отдельной функцией потому, что распознавание нужно не
 * одному анализу. Извлечение координат границы участка (geometry/parcel-source)
 * и извлечение ограничений работают с теми же документами — а на живом прогоне
 * выяснилось, что без этого вызова модель получает ПУСТОЙ текстовый слой скана
 * и честно отвечает «таблицы координат в документе нет», хотя таблица есть на
 * первой же странице. Раньше это скрывал порядок этапов: анализ шёл первым и
 * прогревал кэш распознавания. Прямой вызов маршрута такой гарантии не даёт.
 *
 * Повторный вызов ничего не стоит: doc-vision держит кэш распознанных страниц.
 */
async function ensureDocumentsStudied(sessionId, { route, signal = null, docMode = null } = {}) {
  const mode = docMode || registry.documentMode(route);
  if (mode !== 'extracted' || !route || route.provider === 'demo') return { pages: 0, skipped: true };
  try {
    const done = await require('../doc-vision').extractGraphics(sessionId, {
      signal, route,
      // распознаёт выбранная модель; локальная — только если распознавания нет.
      // Подпись показывает того, кто ведёт ИМЕННО ЭТУ страницу, а не провайдера сессии
      onProgress: (label, by) => progress.set(sessionId, {
        phase: 'reading_docs', label, role: 'ocr',
        model: (by && by.model) || config.localAiOcrModel,
        provider: (by && by.provider) || 'lmstudio',
      }),
    });
    if (done.pages) {
      logRow(sessionId, 'Документация изучена vision-моделью',
        `файлов: ${done.files}, страниц: ${done.pages}; распознавали: ${(done.by || []).join(', ') || '—'}`);
    }
    // переход на локальную модель — отдельная строка журнала: иначе расхождение
    // «в проекте выбран ChatGPT, а скан читал qwen3-vl-8b» видно только по подписи в кэше
    if (done.fellBack) {
      logRow(sessionId, 'Распознавание передано локальной модели',
        `выбранная модель ${done.primary} не справилась со страницами — часть скана прочитала ${config.localAiOcrModel}`,
        'warn');
    }
    // Неудачное распознавание больше не выглядит успехом: раньше событие писалось
    // только при pages>0, поэтому полный провал OCR не оставлял в журнале следа
    // вообще — а его результат («страница не распозналась: fetch failed») уходил
    // модели под шапкой «распознано vision-моделью».
    if (done.failed && done.failed.length) {
      logRow(sessionId, 'Часть документации не распозналась',
        `не удалось: ${done.failed.join(', ')} — эти файлы уйдут модели без распознанного содержимого`,
        'warn');
    }

    /*
     * Распознавание кончилось — модель распознавания уходит из памяти.
     *
     * Это вторая половина поочерёдной работы: мало грузить по одной, надо ещё и
     * освобождать сразу, а не держать занятыми 15 ГБ до следующей загрузки.
     * Чат-модель тогда грузится в пустую память, а не выталкивает соседку —
     * на 48 ГБ разница между «загрузилось» и «ушло в подкачку».
     *
     * Выгружаем ТОЛЬКО ту модель, что действительно вела распознавание, и только
     * если следующей работать не ей: doc-vision возвращает поимённый список в
     * `by` («lmstudio/qwen/qwen3-vl-8b»). Занятую модель model-manager.unload
     * не тронет сам — параллельная задача иначе получит «Model unloaded».
     */
    if (config.localAiExclusive) {
      const next = route.provider === 'lmstudio' ? resolveModel(route) : '';
      const used = [...new Set((done.by || [])
        .filter((s) => String(s).startsWith('lmstudio/'))
        .map((s) => String(s).slice('lmstudio/'.length)))];
      for (const m of used) {
        if (!m || m === next) continue;
        await modelManager.unload(m, {
          onProgress: (text) => progress.set(sessionId, { phase: 'reading_docs', label: text, role: 'ocr' }),
        }).catch(() => {});
      }
    }
    return done;
  } catch (err) {
    // исчерпанный бюджет обязан дойти до человека своим текстом, а не превратиться
    // в «изучение графики не удалось»: теперь распознавание тратит деньги проекта
    if ((signal && signal.aborted) || err instanceof BudgetExceededError) throw err;
    console.warn('[doc-vision]', err.message);
    logRow(sessionId, 'Изучение графики не удалось', String(err.message || '').slice(0, 200), 'warn');
    return { pages: 0, error: err.message };
  }
}

/** Строка журнала проекта. Журнал не критичен: его отказ не роняет работу. */
function logRow(sessionId, stage, detail = '', level = 'info') {
  try {
    db.prepare('INSERT INTO events (session_id, stage, detail, level, created_at) VALUES (?,?,?,?,?)')
      .run(sessionId, stage, detail, level, now());
  } catch { /* журнал не критичен */ }
}

/**
 * One analysis step. Builds the working context, calls Claude (or the mock),
 * validates the structured answer, retries once on invalid structure.
 */
async function runAnalysis(sessionId, { instruction, signal }) {
  const session0 = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
  return analyzeOnce(sessionId, { instruction, route: effectiveProvider(session0), signal });
}

/** Один прогон анализа с явным маршрутом (используется и обычной обработкой, и сравнением моделей). */
async function analyzeOnce(sessionId, { instruction, route, signal }) {
  // неизвестный маршрут отбивается ДО распознавания документов и конспектов:
  // иначе на него тратятся минуты работы, чтобы упасть на последнем шаге
  if (!route || !ROUTABLE_PROVIDERS.has(route.provider)) throw unknownProviderError(route && route.provider);
  const session0 = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
  const docMode = registry.documentMode(route); // 'native' | 'extracted' — по возможностям модели
  progress.set(sessionId, {
    phase: 'preparing', provider: route.provider, model: resolveModel(route),
    label: 'Подготовка контекста: документы, факты, история диалога', tokensOut: 0,
  });

  // «Изучение документации»: графика и сканы распознаются vision-моделью до анализа
  await ensureDocumentsStudied(sessionId, { route, signal, docMode });

  // По-документный анализ: каждый объёмный документ конспектируется ОТДЕЛЬНЫМ
  // запросом (кэш <файл>.digest.md); итоговый запрос получает конспекты вместо
  // полных текстов — это обходит лимиты контекста и выходных токенов модели.
  if (route.provider !== 'demo') {
    try {
      const dg = await require('../doc-digest').ensureDigests(sessionId, {
        route, signal,
        onProgress: (label) => progress.set(sessionId, {
          phase: 'reading_docs', label, model: resolveModel(route), provider: route.provider,
        }),
      });
      if (dg.made) {
        try {
          db.prepare('INSERT INTO events (session_id, stage, detail, level, created_at) VALUES (?,?,?,?,?)')
            .run(sessionId, 'Документы законспектированы по-отдельности',
              `отдельных запросов: ${dg.made} (обход лимита токенов)`, 'info', now());
        } catch { /* журнал не критичен */ }
      }
    } catch (err) {
      if ((signal && signal.aborted) || err instanceof BudgetExceededError) throw err;
      console.warn('[doc-digest]', err.message);
    }
  }

  const ctx = await buildContext(sessionId, docMode);
  checkBudget(ctx.session);

  if (route.provider === 'demo') {
    progress.set(sessionId, { phase: 'generating', label: 'Демо-режим: формирование тестового ответа' });
    return mock.runAnalysis(sessionId, ctx, instruction);
  }

  const messages = [];
  if (ctx.stateText) messages.push({ role: 'user', content: `<session_state>\n${ctx.stateText}\n</session_state>` });

  // RAG: релевантные пункты нормативной базы (если KB_DIR настроен и проиндексирован)
  try {
    progress.set(sessionId, { phase: 'retrieving', label: 'Поиск релевантных пунктов в базе знаний…' });
    const kb = require('../kb');
    const facts = db.prepare('SELECT key, value FROM facts WHERE session_id = ? LIMIT 20').all(sessionId);
    const kbQuery = [
      instruction,
      ctx.session.comment,
      ...facts.map((f) => `${f.key} ${f.value}`),
    ].join(' ').slice(0, 1500);
    const excerpts = await kb.excerptsFor(kbQuery, (session0 && session0.kb_choice) || 'main');
    if (excerpts) messages.push({ role: 'user', content: `<knowledge_base>\n${excerpts}\n</knowledge_base>` });
  } catch (err) {
    console.warn('[kb] excerpts skipped:', err.message);
  }

  /*
   * Порядок работы уходит модели ВСЕГДА — и стандартный, и загруженный человеком.
   *
   * Прежде блок посылался только для своего файла, а стандартный порядок жил
   * отдельным списком в системном промпте. Списки разъехались: в настройках
   * показывалось «стандартные (14)», в промпте стояли двенадцать пунктов, и
   * сообщение в ленте обещало «методику 12 шагов». По какому из трёх списков
   * идёт разбор, было не установить. Источник теперь один — services/workplan.js.
   */
  try {
    const workplan = require('../workplan');
    const wp = workplan.forSession(ctx.session);
    messages.push({ role: 'user', content: `<workplan>\n${workplan.promptText(wp)}\n</workplan>` });
  } catch (err) { console.warn('[workplan]', err.message); }

  // документы — отдельным сообщением, ссылка на него нужна ниже: при обрыве
  // ответа именно документы ужимаются, чтобы освободить окно под ответ
  const docsMessage = ctx.docBlocks.length ? { role: 'user', content: ctx.docBlocks } : null;
  if (docsMessage) messages.push(docsMessage);
  for (const m of ctx.history) messages.push(m);
  messages.push({ role: 'user', content: instruction });

  /*
   * Локальная модель: документы укладываются в окно ЗАРАНЕЕ, по справедливости
   * между документами, а не хвостом на последнем шаге. Иначе первый скан на
   * 96 тыс. символов уходил целиком, последний документ терял конец, а ответу
   * доставалось три тысячи токенов — и думающая модель обрывалась на JSON.
   */
  if (docsMessage && route.provider === 'lmstudio') {
    const modelId = resolveModel(route);
    const ctxTokens = modelManager.desiredContext(modelId);
    if (ctxTokens) {
      const caps = registry.capabilities('lmstudio', modelId);
      const outputTokens = caps.reasoning ? Math.min(16384, Math.max(4096, Math.round(ctxTokens * 0.2))) : 4096;
      const reserve = Math.max(2048, Math.round(ctxTokens * 0.05));
      // системный промпт уходит с хвостом compactRule, и запас в 2 тыс. символов —
      // иначе callOpenAiCompat находил перебор в 160 символов и писал второе событие
      const others = messagesChars([{ content: prompts.load('system-prompt') + compactRule(outputTokens) },
        ...messages.filter((m) => m !== docsMessage)]) + 2000;
      const docsBudget = Math.floor((ctxTokens - outputTokens - reserve) * CHARS_PER_TOKEN) - others;
      const docsChars = messagesChars([docsMessage]);
      if (docsChars > docsBudget && docsBudget > 0) {
        docsMessage.content = fitDocumentBlocks(docsMessage.content, docsBudget);
        recordTrimEvent(sessionId, `документы ${Math.round(docsChars / 1000)} → ${Math.round(messagesChars([docsMessage]) / 1000)} тыс. символов `
          + `(окно модели ${ctxTokens.toLocaleString('ru-RU')} токенов, ответу оставлено ${outputTokens.toLocaleString('ru-RU')}): `
          + 'бюджет поделен между документами — маленькие целиком, большие поровну. '
          + 'Модель видит документы не полностью — для полного разбора нужна модель с большим окном или конспекты документов.');
      }
    }
  }

  /*
   * Бюджет обращений на один анализ.
   *
   * Раньше он был один на всё — и склейка обрезанного ответа тратила его
   * наравне с повторными попытками. Локальная 8B-модель упирается в лимит
   * выходных токенов штатно: 1 вызов + 2 продолжения + 1 повтор = 4 из 4, и
   * прогон заканчивался надписью «Потрачено обращений к модели: 4 из 4» вместо
   * отчёта. Так завершились пять прогонов из десяти в проверке «Вариант 2».
   *
   * Касса осталась общей — она обязана быть предсказуемо конечной, иначе
   * безнадёжный прогон уходит в десятки вызовов. Изменились две вещи: потолок
   * задаётся в .env и по умолчанию втрое выше, а каждый следующий повтор требует
   * ответа резко компактнее предыдущего (COMPACT ниже). Одного повтора «сделай
   * короче» модели обычно не хватает, трёх — хватает почти всегда.
   */
  const calls = { left: MAX_ANALYSIS_CALLS, used: 0 };
  const callWithBudget = async (msgs) => {
    if (calls.left <= 0) return null;
    calls.left--; calls.used++;
    try {
      return await callModel({ system: prompts.load('system-prompt'), messages: msgs, sessionId, route, signal });
    } catch (err) {
      throw wrapApiError(err);
    }
  };

  let out = await callWithBudget(messages);
  out = await continueIfTruncated(out, { system: prompts.load('system-prompt'), messages, sessionId, route, signal, calls });

  progress.set(sessionId, { phase: 'validating', label: 'Проверка структуры ответа модели…' });
  let parsed = tryParse(out.text);
  let check = validateResponse(parsed);

  /*
   * Повторы после неудачной проверки. Один повтор — это ставка на удачу: если
   * модель обрезала ответ, ей нужно сказать «короче», и часто со второго раза
   * длина уже укладывается. Поэтому повторов несколько, и каждый следующий
   * требует ответа компактнее предыдущего.
   */
  const COMPACT = [
    'Твой предыдущий ответ был обрезан по лимиту токенов и JSON не завершился. Сформируй ответ заново, значительно компактнее: report_markdown — не длиннее ~800 слов, message — 3–5 предложений, facts — только ключевые. Верни полный валидный JSON.',
    'Ответ снова не поместился. Сократи РЕЗКО: report_markdown — не длиннее ~300 слов и только по существу, message — 2 предложения, facts — не больше 15 самых важных, questions — не больше 3. Верни полный валидный JSON.',
    'Ответ по-прежнему не помещается. Выдай МИНИМАЛЬНЫЙ допустимый ответ: report_markdown — 5–7 строк, message — одно предложение, facts — не больше 8, остальные массивы пустые. Полный валидный JSON и ничего больше.',
  ];
  let retry = 0;
  const maxRetries = Math.max(1, config.maxAnalysisRetries);
  while (!check.ok && calls.left > 0 && retry < maxRetries) {
    progress.set(sessionId, {
      phase: 'validating',
      label: `Ответ не прошёл проверку схемы — повторный запрос (${retry + 1} из ${maxRetries})…`,
    });
    const session2 = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    checkBudget(session2);
    const correction = out.truncated
      ? COMPACT[Math.min(retry, COMPACT.length - 1)]
      : `Твой предыдущий ответ не прошёл валидацию схемы (${check.error}). Верни корректный JSON строго по схеме, без пояснений и без текста вокруг него.`;
    /*
     * Ответ обрезан у локальной модели — дело не в многословии, а в окне:
     * просьба «короче» не помогает, когда ответу негде поместиться. Документы
     * ужимаются вдвое, и следующий повтор получает место под ответ. Событие
     * пишется один раз на сочетание «сессия + объём» (recordTrimEvent).
     */
    if (out.truncated && docsMessage && route.provider === 'lmstudio') {
      const docsChars = messagesChars([docsMessage]);
      if (docsChars > 20000) {
        const target = Math.floor(docsChars / 2);
        docsMessage.content = fitDocumentBlocks(docsMessage.content, target);
        recordTrimEvent(sessionId, `ответ модели оборвался по лимиту токенов — документы ужаты вдвое `
          + `(${Math.round(docsChars / 1000)} → ${Math.round(messagesChars([docsMessage]) / 1000)} тыс. символов), чтобы освободить окно под ответ`);
      }
    }
    messages.push({ role: 'assistant', content: out.text.slice(0, 6000) || '(пустой ответ)' });
    messages.push({ role: 'user', content: correction });
    out = await callWithBudget(messages);
    if (!out) break; // касса кончилась ровно на этом повторе
    out = await continueIfTruncated(out, { system: prompts.load('system-prompt'), messages, sessionId, route, signal, calls });
    parsed = tryParse(out.text);
    check = validateResponse(parsed);
    retry++;
  }

  if (!check.ok) {
    const spent = `Сделано попыток: ${calls.used} из ${MAX_ANALYSIS_CALLS} (потолок задаётся MAX_ANALYSIS_CALLS в .env).`;
    if (!out.text.trim() && (out.reasoning || '').trim()) {
      const env = maxTokensEnv(route.provider);
      throw new AiUnavailableError(
        `Модель ${resolveModel(route)} израсходовала весь бюджет ответа на размышления и не выдала текст. ` +
        `${env ? `Увеличьте лимит выходных токенов (${env} в .env) или выберите` : 'Выберите'} модель без развёрнутых рассуждений. ${spent}`,
      );
    }
    throw new AiUnavailableError(out.truncated
      ? `Ответ модели не помещается в лимит выходных токенов даже в самом кратком виде. `
        + `Увеличьте ${maxTokensEnv(route.provider) || 'лимит выходных токенов'} в .env или возьмите модель с большим окном. ${spent}`
      : `Модель вернула ответ, который не удалось разобрать по схеме, ни с первой попытки, ни с повторных. `
        + `Чаще всего это признак того, что модель слишком мала для такого объёма документов — попробуйте более сильную. ${spent}`);
  }
  return check.value;
}

/**
 * Обход лимита выходных токенов: если ответ обрезан (stop max_tokens),
 * дозапрашиваем продолжение с места обрыва и склеиваем текст в один.
 *
 * Число дозапросов ограничено и MAX_CONTINUATIONS, и общей кассой обращений на
 * анализ (calls): дозапрос — такой же платный вызов, как основной, и безнадёжный
 * прогон обязан кончаться, а не уходить в десятки запросов.
 */
async function continueIfTruncated(out, { system, messages, sessionId, route, signal, calls = null }) {
  let combined = out;
  if (!combined) return combined;
  for (let i = 0; combined.truncated && i < MAX_CONTINUATIONS; i++) {
    if (calls && calls.left <= 0) break;
    progress.set(sessionId, {
      phase: 'generating', model: resolveModel(route), provider: route.provider,
      label: `Ответ упёрся в лимит токенов — дозапрашиваю продолжение (${i + 1}/${MAX_CONTINUATIONS})…`,
    });
    const session2 = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    checkBudget(session2);
    // Рассуждающая модель может истратить весь бюджет на размышления и не выдать
    // ни одного символа. Продолжать тогда нечего (и пустое сообщение assistant
    // строгие API отклоняют с 400) — просим ответить сразу, без рассуждений.
    const contMessages = combined.text.trim()
      ? [
        ...messages,
        { role: 'assistant', content: combined.text },
        { role: 'user', content: 'Твой ответ оборван лимитом выходных токенов. ПРОДОЛЖИ его ровно с места обрыва: без повторения уже выданного текста, без преамбул и пояснений — только продолжение.' },
      ]
      : [
        ...messages,
        { role: 'user', content: 'Прошлая попытка целиком ушла на размышления и не дала ни одного символа ответа — весь бюджет выходных токенов был исчерпан. Не рассуждай развёрнуто: сразу выдай итоговый ответ, максимально компактно.' },
      ];
    let cont;
    if (calls) { calls.left--; calls.used++; }
    try {
      cont = await callModel({ system, messages: contMessages, sessionId, route, signal });
    } catch (err) {
      throw wrapApiError(err);
    }
    combined = {
      text: combined.text + cont.text,
      truncated: cont.truncated,
      reasoning: cont.reasoning || combined.reasoning,
    };
  }
  return combined;
}

/**
 * Структурный вызов с ПРОИЗВОЛЬНОЙ JSON-схемой. Нужен всюду, где ответ модели
 * должен быть машинно-разбираемым: правила ограничений, классификация объектов,
 * мероприятия. Возвращает { text, truncated, reasoning } — разбор и валидация
 * остаются за вызывающим, который знает свою схему.
 */
async function structuredCall({ system, messages, sessionId, route, signal, schema, schemaName = 'structured_output', maxTokens, internal = false }) {
  if (route.provider === 'claude') {
    if (!config.anthropicApiKey) throw new AiUnavailableError('Claude не настроен: нужен ANTHROPIC_API_KEY на сервере.');
    const claudeModel = route.model || config.anthropicModel;
    const response = await streamClaude({
      sessionId, signal,
      label: `Claude (${claudeModel}) готовит структурированный ответ…`,
      params: {
        model: claudeModel,
        max_tokens: Math.min(maxTokens || config.anthropicMaxTokens, claudeMaxTokens(claudeModel)),
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        output_config: { format: { type: 'json_schema', schema } },
        messages: sanitizeMessages(messages),
      },
    });
    recordUsage(sessionId, response.usage, { provider: 'claude', model: claudeModel }, { internal });
    return {
      text: response.content.find((b) => b.type === 'text')?.text || '',
      truncated: response.stop_reason === 'max_tokens',
    };
  }
  if (route.provider === 'gemini') {
    return callGemini({ system, messages, sessionId, route, signal, jsonSchema: schema, maxTokens, internal });
  }
  const opts = { system, messages, sessionId, jsonSchema: { name: schemaName, schema }, maxTokens, signal, internal };
  if (route.provider === 'chatgpt') {
    if (!config.openaiApiKey) throw new AiUnavailableError('ChatGPT не настроен: нужен OPENAI_API_KEY на сервере.');
    return callOpenAiCompat({ ...opts, baseUrl: config.openaiBaseUrl, apiKey: config.openaiApiKey, model: route.model || config.openaiModel, provider: 'chatgpt' });
  }
  if (route.provider === 'claude-sub') {
    if (!config.claudeSubBaseUrl || !config.claudeSubApiKey) throw new AiUnavailableError('Claude по подписке не настроен: нужны CLAUDE_SUB_BASE_URL и CLAUDE_SUB_API_KEY на сервере.');
    return callOpenAiCompat({ ...opts, baseUrl: config.claudeSubBaseUrl, apiKey: config.claudeSubApiKey, model: route.model || config.claudeSubModel, provider: 'claude-sub' });
  }
  if (route.provider === 'kimi') {
    if (!config.kimiApiKey) throw new AiUnavailableError('Kimi не настроен: нужен KIMI_API_KEY на сервере.');
    return callOpenAiCompat({ ...opts, baseUrl: config.kimiBaseUrl, apiKey: config.kimiApiKey, model: route.model || config.kimiModel, provider: 'kimi' });
  }
  if (route.provider === 'gigachat') {
    if (!config.gigachatAuthKey) throw new AiUnavailableError('GigaChat не настроен: нужен GIGACHAT_AUTH_KEY на сервере.');
    assertCloudAllowed('gigachat', sessionId); // до обмена ключа на токен
    return callOpenAiCompat({ ...opts, baseUrl: config.gigachatBaseUrl, apiKey: await gigachatToken(), model: route.model || config.gigachatModel, provider: 'gigachat' });
  }
  if (route.provider === 'yandexgpt') {
    if (!config.yandexApiKey || !config.yandexFolderId) throw new AiUnavailableError('YandexGPT не настроен: нужны YANDEX_API_KEY и YANDEX_FOLDER_ID на сервере.');
    return callOpenAiCompat({ ...opts, baseUrl: config.yandexBaseUrl, apiKey: config.yandexApiKey, model: route.model || config.yandexModel, provider: 'yandexgpt' });
  }
  if (route.provider === 'ollama') {
    return callOpenAiCompat({ ...opts, baseUrl: config.ollamaBaseUrl, model: route.model, provider: 'ollama' });
  }
  if (route.provider === 'lmstudio') {
    return callOpenAiCompat({ ...opts, baseUrl: config.localAiBaseUrl, model: route.model || config.localAiModel, provider: 'lmstudio' });
  }
  if (route.provider === 'openai-compat') {
    return callOpenAiCompat({ ...opts, baseUrl: config.localAiBaseUrl, model: route.model, provider: 'openai-compat' });
  }
  if (route.provider === 'demo') {
    throw new AiUnavailableError('Демо-режим: структурированный разбор недоступен без настроенной модели.');
  }
  // неизвестный маршрут раньше молча уходил в LM Studio — теперь это явная ошибка
  throw unknownProviderError(route.provider);
}

/**
 * Обычный текстовый запрос без JSON-схемы (свободный чат, конспекты документов).
 * Возвращает { text, truncated }.
 */
async function plainCall({ system, messages, sessionId, route, signal, maxTokens, progressStep = null, internal = false, noThink = false, onText = null }) {
  if (route.provider === 'claude') {
    if (!config.anthropicApiKey) throw new AiUnavailableError('Claude не настроен: нужен ANTHROPIC_API_KEY на сервере.');
    const claudeModel = route.model || config.anthropicModel;
    const response = await streamClaude({
      sessionId, signal, onText,
      label: `Claude (${claudeModel}) готовит текст…`,
      params: {
        model: claudeModel,
        max_tokens: Math.min(maxTokens || config.anthropicMaxTokens, claudeMaxTokens(claudeModel)),
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        messages: sanitizeMessages(messages),
      },
    });
    recordUsage(sessionId, response.usage, { provider: 'claude', model: claudeModel }, { internal });
    if (response.stop_reason === 'refusal') {
      throw new AiUnavailableError('Модель отклонила запрос по соображениям безопасности.');
    }
    return {
      text: response.content.find((b) => b.type === 'text')?.text || '',
      truncated: response.stop_reason === 'max_tokens',
    };
  }
  if (route.provider === 'gemini') {
    return callGemini({ system, messages, sessionId, route, signal, jsonSchema: null, maxTokens, internal });
  }
  const opts = { system, messages, sessionId, jsonSchema: false, maxTokens, signal, progressStep, internal, noThink, onText };
  if (route.provider === 'chatgpt') {
    if (!config.openaiApiKey) throw new AiUnavailableError('ChatGPT не настроен: нужен OPENAI_API_KEY на сервере.');
    return callOpenAiCompat({ ...opts, baseUrl: config.openaiBaseUrl, apiKey: config.openaiApiKey, model: route.model || config.openaiModel, provider: 'chatgpt' });
  }
  if (route.provider === 'claude-sub') {
    if (!config.claudeSubBaseUrl || !config.claudeSubApiKey) throw new AiUnavailableError('Claude по подписке не настроен: нужны CLAUDE_SUB_BASE_URL и CLAUDE_SUB_API_KEY на сервере.');
    return callOpenAiCompat({ ...opts, baseUrl: config.claudeSubBaseUrl, apiKey: config.claudeSubApiKey, model: route.model || config.claudeSubModel, provider: 'claude-sub' });
  }
  if (route.provider === 'kimi') {
    if (!config.kimiApiKey) throw new AiUnavailableError('Kimi не настроен: нужен KIMI_API_KEY на сервере.');
    return callOpenAiCompat({ ...opts, baseUrl: config.kimiBaseUrl, apiKey: config.kimiApiKey, model: route.model || config.kimiModel, provider: 'kimi' });
  }
  if (route.provider === 'gigachat') {
    if (!config.gigachatAuthKey) throw new AiUnavailableError('GigaChat не настроен: нужен GIGACHAT_AUTH_KEY на сервере.');
    assertCloudAllowed('gigachat', sessionId); // до обмена ключа на токен
    return callOpenAiCompat({ ...opts, baseUrl: config.gigachatBaseUrl, apiKey: await gigachatToken(), model: route.model || config.gigachatModel, provider: 'gigachat' });
  }
  if (route.provider === 'yandexgpt') {
    if (!config.yandexApiKey || !config.yandexFolderId) throw new AiUnavailableError('YandexGPT не настроен: нужны YANDEX_API_KEY и YANDEX_FOLDER_ID на сервере.');
    return callOpenAiCompat({ ...opts, baseUrl: config.yandexBaseUrl, apiKey: config.yandexApiKey, model: route.model || config.yandexModel, provider: 'yandexgpt' });
  }
  if (route.provider === 'ollama') {
    return callOpenAiCompat({ ...opts, baseUrl: config.ollamaBaseUrl, model: route.model, provider: 'ollama' });
  }
  if (route.provider === 'lmstudio') {
    return callOpenAiCompat({ ...opts, baseUrl: config.localAiBaseUrl, model: route.model || config.localAiModel, provider: 'lmstudio' });
  }
  if (route.provider === 'openai-compat') {
    return callOpenAiCompat({ ...opts, baseUrl: config.localAiBaseUrl, model: route.model, provider: 'openai-compat' });
  }
  // Демо-режим обещает «без AI» — а раньше plainCall (в отличие от structuredCall
  // и chatOnce) молча грузил локальную LM Studio и занимал её единственный слот.
  if (route.provider === 'demo') {
    throw new AiUnavailableError('Демо-режим: обращение к модели недоступно. Выберите модель в «Настройках».');
  }
  throw unknownProviderError(route.provider);
}

/* ---------------- свободный чат (без 12-шагового пайплайна) ---------------- */

/**
 * Один ответ в свободном диалоге: обычный текст, без JSON-схемы и выходных
 * документов. Использует контекст сессии (документы, факты, история, база знаний).
 *
 * `revision` — доработка по замечаниям проверяющего (см. claude/adversary.js):
 * к тому же контексту дописываются черновик ответа и задание устранить
 * замечания. Контекст собирается заново тем же кодом — модель дорабатывает
 * ответ, видя те же документы и факты, что и при первом ответе.
 */
async function chatOnce(sessionId, { text, route, signal, revision = null }) {
  if (!route || !ROUTABLE_PROVIDERS.has(route.provider)) throw unknownProviderError(route && route.provider);
  const session0 = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
  const docMode = registry.documentMode(route);
  progress.set(sessionId, {
    phase: 'preparing', provider: route.provider, model: resolveModel(route),
    label: 'Подготовка контекста диалога…', tokensOut: 0,
  });

  // история диалога проекта целиком; состояние проекта — через session_state
  const ctx = await buildContext(sessionId, docMode);
  checkBudget(ctx.session);

  if (route.provider === 'demo') {
    return 'Демо-режим: свободный диалог недоступен без настроенной AI-модели. ' +
      'Выберите облачную или локальную модель в «Настройках».';
  }

  const messages = [];
  if (ctx.stateText) messages.push({ role: 'user', content: `<session_state>\n${ctx.stateText}\n</session_state>` });
  try {
    progress.set(sessionId, { phase: 'retrieving', label: 'Поиск в базе знаний…' });
    const kb = require('../kb');
    const excerpts = await kb.excerptsFor(text.slice(0, 1500), (session0 && session0.kb_choice) || 'main');
    if (excerpts) messages.push({ role: 'user', content: `<knowledge_base>\n${excerpts}\n</knowledge_base>` });
  } catch (err) {
    console.warn('[kb] chat excerpts skipped:', err.message);
  }
  if (ctx.docBlocks.length) messages.push({ role: 'user', content: ctx.docBlocks });
  for (const m of ctx.history) messages.push(m);
  messages.push({ role: 'user', content: text });
  if (revision) {
    messages.push({ role: 'assistant', content: revision.draft });
    messages.push({ role: 'user', content: require('./adversary').reviseInstruction(revision.issues) });
  }

  try {
    // единая точка текстовых вызовов: Claude (стриминг), ChatGPT, Kimi, LM Studio, Ollama.
    // Доработка по замечаниям проверяющего — служебное обращение: человек задал
    // один вопрос, и второй запрос ради того же ответа его счётчик не расходует.
    const out = await plainCall({ system: prompts.load('chat'), messages, sessionId, route, signal, internal: !!revision });
    const reply = (out.text || '').trim();
    if (reply) return reply;
    if ((out.reasoning || '').trim()) {
      const env = maxTokensEnv(route.provider);
      return `Модель ${resolveModel(route)} израсходовала весь бюджет ответа на размышления и не выдала текст. ` +
        `Повторите вопрос покороче, ${env ? `увеличьте лимит выходных токенов (${env} в .env) ` : ''}` +
        'или выберите модель без развёрнутых рассуждений.';
    }
    return '(пустой ответ)';
  } catch (err) {
    throw wrapApiError(err);
  }
}

function tryParse(text) {
  try { return JSON.parse(text); } catch {}
  // structure recovery: extract the outermost JSON object
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(text.slice(start, end + 1)); } catch {}
  }
  return null;
}

/**
 * Резюме диалога, когда лента разрослась. Хранится в строке сессии.
 *
 * Пересоставляется не после каждого сообщения, а когда с прошлого резюме
 * накопилось не меньше COMPACT_AFTER_MESSAGES новых: раньше порог сравнивался
 * с общим числом сообщений, и после сорокового каждое следующее сообщение
 * стоило отдельного вызова модели — на локальной модели это минуты ожидания
 * ради резюме, которое никто не просил.
 */
async function maybeCompact(sessionId) {
  const count = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE session_id = ?').get(sessionId).c;
  if (count < config.compactAfterMessages) return;
  // колонка добавляется миграцией при старте; база, открытая только на чтение,
  // её не получит — тогда резюме ведёт себя как раньше, а анализ не падает
  let row = null;
  try { row = db.prepare('SELECT summary_msg_count FROM sessions WHERE id = ?').get(sessionId); } catch { row = null; }
  const since = count - ((row && row.summary_msg_count) || 0);
  if (row && row.summary_msg_count > 0 && since < config.compactAfterMessages) return;
  const saveSummary = (summary) => {
    try {
      db.prepare('UPDATE sessions SET summary = ?, summary_msg_count = ?, updated_at = ? WHERE id = ?').run(summary, count, now(), sessionId);
    } catch {
      db.prepare('UPDATE sessions SET summary = ?, updated_at = ? WHERE id = ?').run(summary, now(), sessionId);
    }
  };
  const ctx = await buildContext(sessionId, config.aiMode === 'local' ? 'extracted' : 'native');
  if (config.aiMode === 'mock') {
    saveSummary(mock.summarize(ctx));
    return;
  }
  try {
    checkBudget(ctx.session);
    const system = prompts.load('compact-summary');
    let userText = `${ctx.stateText}\n\nПоследние сообщения:\n${ctx.history.map((m) => `${m.role}: ${typeof m.content === 'string' ? m.content : '[документы]'}`).join('\n').slice(0, 30000)}`;
    if (config.aiMode === 'local') {
      // trimToBudget этот формат промпта не режет — укладываем в половину окна модели сами
      const capChars = Math.floor(modelManager.desiredContext(config.localAiModel) * CHARS_PER_TOKEN / 2);
      userText = userText.slice(0, capChars);
    }
    let summary = '';
    if (config.aiMode === 'local') {
      ({ text: summary } = await callOpenAiCompat({
        system, messages: [{ role: 'user', content: userText }], sessionId, baseUrl: config.localAiBaseUrl, jsonSchema: false, maxTokens: 1500,
        internal: true, noThink: true, // резюме — служебный запрос: без размышлений и без счётчика запросов
      }));
    } else {
      // единственный вызов Anthropic мимо streamClaude — проверка и пометка
      // конечного пользователя нужны и здесь
      assertCloudAllowed('claude', sessionId);
      const endUser = cloudAccess.safetyIdentifier(sessionId);
      const response = await client().messages.create({
        model: config.anthropicModel,
        max_tokens: 2000,
        system,
        messages: [{ role: 'user', content: userText }],
        ...(endUser ? { metadata: { user_id: endUser } } : {}),
      });
      recordUsage(sessionId, response.usage, { provider: 'claude', model: config.anthropicModel });
      summary = response.content.find((b) => b.type === 'text')?.text || '';
    }
    if (summary) saveSummary(summary);
  } catch (err) {
    console.warn('[compact] failed:', err.message); // non-fatal: full history is still in DB
  }
}

function wrapApiError(err) {
  if (err instanceof BudgetExceededError || err instanceof AiUnavailableError) return err;
  let Anthropic;
  try { Anthropic = require('@anthropic-ai/sdk'); } catch { return err; }
  if (err instanceof Anthropic.APIError) {
    // полная причина — в консоль и logs/ai-errors.log; раньше тело ошибки Anthropic терялось
    logAiError({ where: 'anthropic', status: err.status, detail: String(err.message || '').slice(0, 2000) });
  }
  if (err instanceof Anthropic.AuthenticationError) {
    return new AiUnavailableError('AI-сервис не настроен (ошибка авторизации). Обратитесь к администратору.');
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new AiUnavailableError('AI-сервис перегружен (rate limit). Повторите попытку через минуту.');
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new AiUnavailableError('Нет соединения с AI-сервисом. Повторите попытку позже.');
  }
  if (err instanceof Anthropic.APIError) {
    if (err.status === 400) {
      const reason = String(err.message || '').replace(/^\d+\s+/, '').slice(0, 200);
      return new AiUnavailableError(`AI-сервис отклонил запрос (400)${reason ? `: ${reason}` : ''}.`);
    }
    return new AiUnavailableError(`AI-сервис временно недоступен (${err.status || '5xx'}). Повторите попытку позже.`);
  }
  return err;
}

module.exports = {
  structuredCall, runAnalysis, analyzeOnce, chatOnce, plainCall, checkBudget, effectiveProvider, resolveModel, maybeCompact, BudgetExceededError, AiUnavailableError, tryParse,
  // открыто для тестов: поведение, которое обязано оставаться проверяемым
  humanizeProviderError, toOpenAiContent, redactSecrets, maxTokensEnv, providerLabel, recordUsage,
  fairLimits, fitDocumentBlocks, fitDocumentsText, trimToBudget,
  unionTypesToAnyOf, isLocalGrammarEngine, retryDelayMs, retryableProviderStatus,
  // единая оценка «символы → токены» платформы: ей же считает модуль «Датасет»
  CHARS_PER_TOKEN,
  ROUTABLE_PROVIDERS, MAX_ANALYSIS_CALLS, MAX_CONTINUATIONS, ensureDocumentsStudied };
