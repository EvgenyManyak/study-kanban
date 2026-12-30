/**
 * Лог-дневник: логика записей и выгрузка в CSV.
 *
 * Запись дневника: { id, date: 'YYYY-MM-DD', text, topicId | null,
 *                     tags: ['python', ...], createdAt, updatedAt }.
 * Теги — подтверждённые пользователем идентификаторы навыков (см. skills.js):
 * система может только предлагать, сохраняются лишь подтверждённые.
 *
 * Чистые функции (сортировка, поиск, CSV) отделены от DOM-рендера, чтобы их
 * можно было проверить автотестами в Node.
 */

import { formatDateFull } from './scheduler.js';
import { csvCell } from './journal.js';
import { hashtagOf } from './skills.js';

/**
 * Записи в обратном хронологическом порядке: свежие даты сверху,
 * при одинаковой дате — позже созданные выше.
 */
export function sortedDiary(entries) {
  return (entries || [])
    .slice()
    .sort((a, b) =>
      String(b.date || '').localeCompare(String(a.date || '')) ||
      String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
}

/**
 * Поиск по записям: запрос ищется в тексте записи и в тегах навыков
 * (TASKS-2, раздел 1). Регистр не учитывается; запрос вида «#gradient»
 * сравнивается и с хештегом тега (последний сегмент таксономии).
 */
export function filterDiary(entries, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return entries || [];
  return (entries || []).filter(
    (e) =>
      String(e.text || '').toLowerCase().includes(q) ||
      (e.tags || []).some(
        (t) => String(t).toLowerCase().includes(q) || `#${hashtagOf(t)}` === q
      )
  );
}

/**
 * CSV дневника — та же логика, что и в журнале занятий: разделитель «;»,
 * экранирование через csvCell, BOM для Excel. Колонки: Дата;Тема;Теги;Текст.
 * Теги выводятся в едином хештег-стиле карточки («#math_analiz», «#sql»);
 * тема — название привязанной темы доски.
 */
export function buildDiaryCsv(entries, topicTitleById) {
  const header = ['Дата', 'Тема', 'Теги', 'Текст'];
  const lines = [header.join(';')];
  for (const entry of sortedDiary(entries).reverse()) {
    lines.push(
      [
        entry.date ? formatDateFull(entry.date) : '',
        entry.topicId ? topicTitleById(entry.topicId) : '',
        (entry.tags || []).map((t) => `#${hashtagOf(t)}`).join(' '),
        String(entry.text || ''),
      ]
        .map(csvCell)
        .join(';')
    );
  }
  return '\uFEFF' + lines.join('\r\n');
}
