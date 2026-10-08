'use strict';
/* global window, document */
/**
 * Состояния экранов «Пиксельного офиса» для снимков ревизора (UI-12, CH-11).
 * Стенд screens.js поднимает платформу со своей базой: сканер находит агентов
 * самой платформы (.claude/agents), этаж 2 «Финансовый отдел» пуст.
 * Состояния идут на одной странице подряд: «загрузка» и «ошибка» — через
 * задержку и обрыв ответа API средствами Playwright, потом маршруты снимаются.
 */
const ready = (page) => page.waitForFunction(() => window.__pixelOffice && window.__pixelOffice.state.floors.length > 0, null, { timeout: 15000 });

module.exports = {
  states: {
    // пусто: этаж без агентов — пустые столы на холсте и подпись с кнопкой под ним
    empty: async (page) => {
      await ready(page);
      await page.evaluate(() => window.__pixelOffice.goToFloor(2, { animate: false }));
      await page.waitForSelector('#po-empty:not([hidden])', { timeout: 5000 });
    },
    // загрузка: карточка открывается сразу с подписью «загружается», ответ API задержан
    loading: async (page) => {
      await page.route('**/office/api/agents/*', (route) => setTimeout(() => route.continue(), 4000));
      await page.evaluate(() => window.__pixelOffice.goToFloor(5, { animate: false }));
      await page.waitForSelector('.po-chip', { timeout: 5000 });
      await page.click('.po-chip');
      await page.waitForSelector('#po-card-loading:not([hidden])', { timeout: 5000 });
    },
    // ошибка: сервер отвечает телом с error (статус 200, чтобы браузер не писал в консоль
    // свои «Failed to load resource» — ревизор считает их ошибками страницы) — текст ошибки
    // на месте здания с советом; здание остаётся скелетом без «пусто»
    error: async (page) => {
      await page.unroute('**/office/api/agents/*');
      await page.route('**/office/api/floors', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'Сервер не отвечает. Повторите через минуту' }) }));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#po-error:not([hidden])', { timeout: 10000 });
    },
    // успех: здание загружено, карточка агента открыта на обзоре
    success: async (page) => {
      await page.unroute('**/office/api/floors');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await ready(page);
      await page.evaluate(() => window.__pixelOffice.goToFloor(5, { animate: false }));
      await page.waitForSelector('.po-chip', { timeout: 5000 });
      await page.click('.po-chip');
      await page.waitForFunction(() => !document.getElementById('po-card').hidden && document.getElementById('po-card-loading').hidden, null, { timeout: 10000 });
    },
  },
};
