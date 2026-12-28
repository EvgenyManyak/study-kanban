/**
 * Адаптер хранилища приложения.
 *
 * Сейчас данные лежат в localStorage браузера. Интерфейс адаптера сделан
 * узким и намеренно синхронным, чтобы в будущем заменить localStorage на
 * SQL-бэкенд (например, PostgreSQL через Supabase), не переписывая интерфейс:
 * достаточно реализовать те же методы поверх HTTP-запросов к API и
 * подставить этот модуль вместо текущего.
 *
 * Формат состояния (state):
 *   {
 *     version: 1,
 *     topics:   [{ id, title, url, priority: 'A'|'B'|'C',
 *                  status: 'not_started'|'in_progress'|'done', createdAt }],
 *     schedule: { date: 'YYYY-MM-DD', generatedAt: ISO, notice: bool,
 *                 slots: [{ id, topicId, topicTitle, start, durationMin,
 *                           status: 'planned'|'active'|'done',
 *                           originalDate, originalStart, startedAt, completedAt }] } | null,
 *     journal:  [{ id, slotId, topicId, topicTitle, date,
 *                  startedAt, completedAt }]
 *   }
 */

const STORAGE_KEY = 'study-kanban-state-v1';

/**
 * Проверяем доступность localStorage на старте: в некоторых браузерах он
 * может быть отключён (политика безопасности, приватный режим, file://).
 * Приложение при этом не должно падать — работаем в памяти.
 */
const localStorageOk = (() => {
  try {
    const probe = '__study_kanban_probe__';
    globalThis.localStorage.setItem(probe, '1');
    globalThis.localStorage.removeItem(probe);
    return true;
  } catch (err) {
    return false;
  }
})();

// Запасное состояние в памяти — используется, только если localStorage недоступен.
let memoryState = null;

export const storage = {
  /** Доступен ли localStorage. Если нет — данные живут до перезагрузки страницы. */
  isAvailable() {
    return localStorageOk;
  },

  /**
   * Прочитать сохранённое состояние. Возвращает null, если данных ещё нет.
   * Любая ошибка чтения трактуется как «данных нет», а не как сбой приложения.
   */
  load() {
    if (!localStorageOk) return memoryState;
    try {
      const raw = globalThis.localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (err) {
      console.error('Не удалось прочитать сохранённые данные:', err);
      return null;
    }
  },

  /**
   * Сохранить состояние целиком. Возвращает true при успехе.
   * При недоступности хранилища молча держим копию в памяти — интерфейс
   * продолжает работать, а приложение само покажет предупреждение.
   */
  save(state) {
    if (!localStorageOk) {
      memoryState = state;
      return true;
    }
    try {
      globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      return true;
    } catch (err) {
      console.error('Не удалось сохранить данные:', err);
      // Даже при ошибке записи держим состояние в памяти до конца сессии.
      memoryState = state;
      return false;
    }
  },

  /**
   * Настройки интерфейса (например, тема оформления) — это не данные
   * приложения, поэтому лежат под отдельным ключом и не попадают в экспорт.
   */
  getPreference(key) {
    if (!localStorageOk) return null;
    try {
      return globalThis.localStorage.getItem('study-kanban-pref:' + key);
    } catch (err) {
      return null;
    }
  },

  setPreference(key, value) {
    if (!localStorageOk) return;
    try {
      globalThis.localStorage.setItem('study-kanban-pref:' + key, value);
    } catch (err) {
      /* настройка интерфейса необязательна — молча игнорируем сбой */
    }
  },
};
