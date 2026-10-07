'use strict';
/**
 * Состояния экрана модуля «Вопрос по нормам» для снимков ревизора.
 * Стенд screens.js поднимается без базы знаний и без нейросети, поэтому
 * «успех» здесь — ответ сервера о недоступной базе, показанный как ошибка
 * у формы; настоящий ответ снимается на стенде с базой (раздел 10 паспорта).
 */
module.exports = {
  states: {
    // пусто: свежий проект, вопросов ещё не было — виден .empty-state
    empty: async (page) => {
      await page.waitForSelector('#nt-list-empty', { state: 'visible', timeout: 10000 }).catch(() => {});
    },
    // ошибка: отправить пустой вопрос — сообщение рядом с полем (TX-2)
    error: async (page) => {
      await page.fill('#nt-q', '');
      await page.click('#nt-ask');
      await page.waitForSelector('#nt-error:not([hidden])', { timeout: 5000 }).catch(() => {});
    },
    // загрузка: вопрос набран и отправлен; на стенде без базы ответ приходит сразу,
    // поэтому снимок ловит состояние сразу после нажатия
    loading: async (page) => {
      await page.fill('#nt-q', 'Какое противопожарное расстояние между зданиями I и II степеней огнестойкости?');
      await page.click('#nt-ask');
    },
    // успех: карточка ответа или честная ошибка сервера — что показал стенд
    success: async (page) => {
      await page.waitForTimeout(1500);
    },
  },
};
