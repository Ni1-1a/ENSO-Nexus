'use strict';
const path = require('path');
const express = require('express');
const config = require('./config');
const { db, now } = require('./db');
const { securityHeaders, cors, notFound, logErrorResponses, errorHandler } = require('./middleware');
const { router: apiRouter, deleteSessionData } = require('./routes/api');

/** Восстановление после рестарта: «зависшие» задачи помечаются ошибкой, сессии разблокируются. */
function recoverInterruptedJobs() {
  const stages = require('./services/stages');
  // рабочий этап без задачи — тоже «зависшая» работа: клиент по нему опрашивает
  // сервер вечно, даже когда job_status уже не queued/running
  const stuck = db.prepare(
    `SELECT id FROM sessions WHERE job_status IN ('queued','running')
        OR stage IN (${stages.WORKING_STAGES.map(() => '?').join(',')})`,
  ).all(...stages.WORKING_STAGES);
  for (const s of stuck) {
    db.prepare("UPDATE sessions SET job_status = 'failed', updated_at = ? WHERE id = ?").run(now(), s.id);
    db.prepare('INSERT INTO events (session_id, stage, detail, level, created_at) VALUES (?,?,?,?,?)')
      .run(s.id, 'Произошла ошибка', 'Обработка была прервана перезапуском сервера — запустите её повторно.', 'error', now());
    // этап возвращается к последней карточке согласования: работа не выполнена
    stages.settle(s.id);
  }
  if (stuck.length) console.log(`[recovery] прерванных задач: ${stuck.length}`);
}

function createApp() {
  require('./services/users').init();
  recoverInterruptedJobs();
  // сборки объёма в Blender живут в процессе сервера: после перезапуска они прерваны
  require('./services/volume').recoverInterrupted();
  // Вопрос, заданный перед падением процесса, остаётся в ленте без ответа —
  // очередь для того и выведена из ленты, чтобы пережить перезапуск. Разбор
  // откладываем на следующий тик: приложение должно сначала собраться.
  setImmediate(() => {
    try { require('./services/pipeline').drainPendingChats(); } catch (err) {
      console.warn('[recovery] очередь диалога не разобрана:', err.message);
    }
  });
  const app = express();
  // Кому верить в X-Forwarded-For. По умолчанию — только петлевому интерфейсу:
  // сервер слушает 127.0.0.1 и стоит за cloudflared, других хопов нет.
  // `trust proxy = 1` доверял ЛЮБОМУ, кто прислал заголовок, и ограничитель
  // попыток входа обходился одной строкой (см. middleware/index.js).
  app.set('trust proxy', config.trustProxy);
  // Домен решает, какие модели доступны (CLOUD_AI_HOSTS), и берётся из Host.
  // С trust proxy Express подставляет в req.hostname клиентский X-Forwarded-Host,
  // а cloudflared его не вырезает — Claude открывался на .ru одной строкой
  // заголовка (аудит 09.09.2026). Заголовок выбрасывается до всех маршрутов;
  // X-Forwarded-For (адрес для лимитов) остаётся.
  app.use((req, res, next) => { delete req.headers['x-forwarded-host']; next(); });
  app.disable('x-powered-by');
  app.use(securityHeaders);
  app.use(cors);
  // Общий разбор JSON — 256 КБ. У «Анализа ТЗ» и «Проверки документа» свой парсер
  // до 2 МБ (текст документа в теле): раньше общий стоял первым и молча делал их
  // потолок недостижимым — JSON больше 256 КБ получал 413 (аудит 02.09.2026).
  const jsonBody = express.json({ limit: '256kb' });
  // канал сканера офиса несёт снимок на мегабайты (промты агентов) — у него свой парсер в роутере
  const officeIngest = `${config.officePath}/api/ingest/`;
  app.use((req, res, next) => ((/^\/api\/(tz|doccheck)(\/|$)/.test(req.path) || req.path.startsWith(officeIngest)) ? next() : jsonBody(req, res, next)));
  // модуль «Датасет» — отдельный роутер: свои таблицы, свой доступ, вне сессий
  app.use('/api/dataset', logErrorResponses, require('./routes/dataset').router);
  // модуль «Нормоконтроль» — свой роутер и СВОЯ БД (PostgreSQL + pgvector, порт 5433)
  app.use('/api/normo', logErrorResponses, require('./routes/normo').router);
  // модуль «Анализ ТЗ» — свой роутер, таблицы tz_* в основной SQLite, вне TTL сессий
  app.use('/api/tz', logErrorResponses, require('./routes/tz').router);
  // модуль «Проверка документа» (+ замена A→B) — автоподбор промпта библиотеки
  app.use('/api/doccheck', logErrorResponses, require('./routes/doccheck').router);
  // «Акты (АОСР)» и «Входной контроль ГГЭ» — детерминированные конвейеры без хранения
  app.use('/api/akty', logErrorResponses, require('./routes/akty').router);
  app.use('/api/gge', logErrorResponses, require('./routes/gge').router);
  // «Разбор PDF по форматам» — отдельная вкладка вне проектов: комплект кусками, пакеты во вкладку по билету
  app.use('/api/print', logErrorResponses, require('./routes/print').router);
  // проекты платформы: единица работы, внутри которой живут модули (2026-09-02)
  app.use('/api/projects', logErrorResponses, require('./routes/projects').router);
  // «Офис» — скрытая страница с агентами как сотрудниками здания (08.10.2026):
  // своя база pixel-office.db, маршрут вне меню (config.officePath), robots.txt закрывает его
  if (config.officeEnabled) {
    const pixelOffice = require('./routes/pixel-office');
    require('./services/pixel-office').init();
    // «/office/» со слэшем отдавал страницу, но её стили и скрипты искались в
    // /office/… и не находились — страница приходила голой. Слэш убираем.
    app.use(config.officePath, (req, res, next) => {
      const [pathname, query] = req.originalUrl.split('?');
      if (req.method === 'GET' && req.path === '/' && pathname.endsWith('/')) {
        return res.redirect(301, config.officePath + (query ? `?${query}` : ''));
      }
      next();
    });
    app.use(config.officePath, pixelOffice.router);
    app.get('/robots.txt', pixelOffice.robots);
  }
  // «Виртуальный офис» — демо-витрина: читает боевые данные, пишет только в office.db
  app.use('/api/office', logErrorResponses, require('./routes/office').router);
  // обсуждение выделенного фрагмента — общее для всех модулей (замечание владельца 10.09.2026)
  app.use('/api/fragment-chat', logErrorResponses, require('./routes/fragment-chat').router);
  // «Объём здания» — объёмная модель варианта посадки: подсказки модели, геометрия кодом, сборка в Blender (2026-10-07)
  app.use('/api/sessions/:id/volume', logErrorResponses, require('./routes/volume').router);
  // модуль «Вопрос по нормам» — вопрос к базе знаний, ответ со ссылками, сверенными кодом (07.10.2026)
  app.use('/api/ntd', logErrorResponses, require('./routes/ntd').router);
  // происхождение и структурный журнал сессии посадки: граф связей, «откуда это», события со ссылками (07.10.2026)
  app.use('/api', logErrorResponses, require('./routes/provenance').router);
  app.use('/api', logErrorResponses, apiRouter);
  // всё, что заведено до проектов, переезжает в «Ранние работы» — таблицы модулей уже созданы
  require('./services/projects').migrateLegacy();
  // разборы PDF старше PRINT_TTL_HOURS — в уборку; «running» после перезапуска — прерванные
  require('./services/print/jobs').startSweep();
  // Cache-Control: no-cache — браузер ОБЯЗАН ревалидировать по ETag (304); без
  // заголовка вступает в силу эвристическое кэширование и правки фронта доходят с опозданием
  app.use(express.static(path.join(__dirname, '..', 'public'), {
    index: 'index.html',
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
  }));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}

/** TTL cleanup: expired sessions and their files are removed automatically.
 *  SESSION_TTL_HOURS=0 (или меньше) — хранение бессрочное, очистка отключена. */
function startCleanup() {
  if (config.sessionTtlHours <= 0) {
    console.log('[cleanup] TTL отключён — история хранится бессрочно');
    return null;
  }
  const sweep = () => {
    try {
      const cutoff = new Date(Date.now() - config.sessionTtlHours * 3600 * 1000).toISOString();
      const expired = db.prepare('SELECT id FROM sessions WHERE updated_at < ?').all(cutoff);
      for (const s of expired) deleteSessionData(s.id);
      if (expired.length) console.log(`[cleanup] removed ${expired.length} expired session(s) at ${now()}`);
    } catch (err) {
      console.error('[cleanup]', err);
    }
  };
  const timer = setInterval(sweep, config.cleanupIntervalMinutes * 60 * 1000);
  timer.unref();
  sweep();
  return timer;
}

module.exports = { createApp, startCleanup };
