/**
 * Журнал занятий: таблица записей и выгрузка в CSV.
 *
 * Запись журнала создаётся при нажатии «Начать занятие» (фиксируется дата
 * и время открытия), а при «Завершить занятие» в неё пишется время закрытия.
 * Чистые функции (форматирование, CSV) отделены от DOM-рендера, чтобы их
 * можно было проверить автотестами без браузера.
 */

import { formatDurationMin, formatDateFull, todayKey } from './scheduler.js';

/** «2026-12-28T09:15:00.000Z» → «28.12.2026 09:15» (в локальном времени). */
export function formatTimestamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${formatDateFull(todayKey(d))} ${hh}:${mm}`;
}

/** «2026-12-28T09:15:00.000Z» → «09:15» — только время, для колонки «Старт». */
export function formatTimeShort(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Время финиша для таблицы: «10:45», а если занятие закрыто в другой день,
 * чем открыто — «29.12 10:45», чтобы история была однозначной.
 */
export function formatFinishTime(startedAt, completedAt) {
  if (!completedAt) return '';
  const time = formatTimeShort(completedAt);
  if (!startedAt) return time;
  const sameDay = todayKey(new Date(startedAt)) === todayKey(new Date(completedAt));
  if (sameDay) return time;
  const [, m, d] = todayKey(new Date(completedAt)).split('-');
  return `${d}.${m} ${time}`;
}

/** Фактическая длительность занятия между стартом и финишем, «1 ч 20 мин». */
export function formatSpent(startedAt, completedAt) {
  if (!startedAt || !completedAt) return '';
  const ms = new Date(completedAt) - new Date(startedAt);
  if (Number.isNaN(ms) || ms < 0) return '';
  return formatDurationMin(Math.round(ms / 60000));
}

/** Записи журнала по убыванию времени старта (свежие сверху). */
export function sortedJournal(journal) {
  return (journal || [])
    .slice()
    .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
}

// --- CSV ----------------------------------------------------------------------

// Разделитель «;» и BOM в начале файла: русский Excel открывает такой CSV
// с корректной разбивкой по столбцам и без «кракозябр».
const CSV_SEPARATOR = ';';

/**
 * Экранирование одной ячейки CSV: если значение содержит разделитель,
 * кавычки или перевод строки — обрамляем кавычками и удваиваем кавычки.
 * Экспортируется, чтобы выгрузки других разделов (дневник) использовали
 * ту же логику, что и журнал.
 */
export function csvCell(value) {
  const s = String(value ?? '');
  // Экранируем ячейки, содержащие разделитель, кавычки или переводы строк.
  return /[";\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/**
 * Собирает CSV-файл журнала: Дата;Тема;Старт;Финиш;Длительность.
 * Записи идут в хронологическом порядке. Незавершённые занятия попадают
 * в файл с пустыми финишем и длительностью.
 */
export function buildCsv(journal) {
  const header = ['Дата', 'Тема', 'Старт', 'Финиш', 'Длительность'];
  const lines = [header.join(CSV_SEPARATOR)];
  for (const entry of sortedJournal(journal).reverse()) {
    const dateKey = entry.date || (entry.startedAt ? todayKey(new Date(entry.startedAt)) : '');
    lines.push(
      [
        dateKey ? formatDateFull(dateKey) : '',
        entry.topicTitle || '',
        entry.startedAt ? formatTimestamp(entry.startedAt) : '',
        entry.completedAt ? formatTimestamp(entry.completedAt) : '',
        formatSpent(entry.startedAt, entry.completedAt),
      ]
        .map(csvCell)
        .join(CSV_SEPARATOR)
    );
  }
  return '\uFEFF' + lines.join('\r\n');
}

/** Скачивание файла через Blob — работает без зависимостей во всех браузерах. */
export function downloadTextFile(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

// --- DOM-рендер таблицы --------------------------------------------------------

/**
 * Рисует таблицу журнала в контейнере.
 * Колонки: дата, тема, старт, финиш, длительность.
 */
export function renderJournalTable(container, journal) {
  container.innerHTML = '';
  const rows = sortedJournal(journal);

  if (rows.length === 0) {
    container.innerHTML =
      '<p class="empty-hint">Журнал пока пуст. Начните занятие на вкладке «Расписание» — здесь появятся записи о дате, времени старта, финиша и длительности.</p>';
    return;
  }

  const table = document.createElement('table');
  table.className = 'journal-table';
  table.innerHTML = `
    <thead>
      <tr>
        <th>Дата</th>
        <th>Тема</th>
        <th>Старт</th>
        <th>Финиш</th>
        <th>Длительность</th>
      </tr>
    </thead>
    <tbody></tbody>
  `;
  const tbody = table.querySelector('tbody');

  for (const entry of rows) {
    const tr = document.createElement('tr');

    const tdDate = document.createElement('td');
    tdDate.textContent = entry.date ? formatDateFull(entry.date) : '—';

    const tdTopic = document.createElement('td');
    tdTopic.textContent = entry.topicTitle || '—';

    const tdStart = document.createElement('td');
    tdStart.textContent = entry.startedAt ? formatTimeShort(entry.startedAt) : '—';

    const tdFinish = document.createElement('td');
    tdFinish.textContent = entry.completedAt ? formatFinishTime(entry.startedAt, entry.completedAt) : '—';

    const tdDuration = document.createElement('td');
    tdDuration.textContent = formatSpent(entry.startedAt, entry.completedAt) || '—';

    tr.append(tdDate, tdTopic, tdStart, tdFinish, tdDuration);
    tbody.appendChild(tr);
  }

  container.appendChild(table);
}
