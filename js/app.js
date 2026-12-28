/**
 * Точка входа SPA: рендер вкладок (доска, расписание, журнал), обработка
 * действий пользователя и синхронизация состояния с адаптером хранилища.
 *
 * Логика генерации расписания вынесена в scheduler.js, журнал и CSV —
 * в journal.js, хранилище — в storage.js. Здесь только интерфейс.
 */

import { storage } from './storage.js';
import {
  generatePlan,
  todayKey,
  STATUS_LABELS,
  PRIORITIES,
  formatHHMM,
  formatDurationMin,
  formatDateFull,
  slotEndMin,
  isSlotOverdue,
} from './scheduler.js';
import {
  buildCsv,
  downloadTextFile,
  renderJournalTable,
} from './journal.js';

// --- Вспомогательные функции ---------------------------------------------------

const STATUSES = ['not_started', 'in_progress', 'done'];

const $ = (selector) => document.querySelector(selector);

/** Генератор идентификаторов: crypto.randomUUID с запасным вариантом. */
function uid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Экранирование пользовательского ввода перед вставкой в HTML. */
function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// --- Состояние приложения ------------------------------------------------------

let state = { version: 1, topics: [], schedule: null, journal: [] };
let currentTab = 'board';
let editingTopicId = null; // id темы в открытом диалоге; null — новая тема

/** Сохранить состояние и предупредить, если запись не удалась. */
function persist() {
  const ok = storage.save(state);
  if (!ok) {
    showToast('Не удалось записать данные в localStorage. Проверьте свободное место в браузере.', true);
  }
}

function showToast(message, isError = false, timeoutMs = 4000) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.toggle('toast--error', isError);
  toast.hidden = false;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    toast.hidden = true;
  }, timeoutMs);
}

// --- Загрузка и нормализация данных ---------------------------------------------

/**
 * Приводит состояние (из хранилища, из seed.json или из импортируемого файла)
 * к единому виду: дозаполняет отсутствующие поля, отбрасывает неизвестные
 * значения статусов и приоритетов. Защищает интерфейс от «битых» данных.
 */
function normalizeState(raw) {
  const topics = (Array.isArray(raw?.topics) ? raw.topics : []).map((t) => ({
    id: t.id || uid(),
    title: String(t.title ?? 'Без названия'),
    url: t.url ? String(t.url) : null,
    priority: PRIORITIES.includes(t.priority) ? t.priority : 'B',
    status: STATUSES.includes(t.status) ? t.status : 'not_started',
    createdAt: t.createdAt || new Date().toISOString(),
  }));

  const journal = (Array.isArray(raw?.journal) ? raw.journal : []).map((j) => ({
    id: j.id || uid(),
    slotId: j.slotId || null,
    topicId: j.topicId || null,
    topicTitle: String(j.topicTitle ?? ''),
    date: j.date || null,
    startedAt: j.startedAt || null,
    completedAt: j.completedAt || null,
  }));

  let schedule = raw?.schedule || null;
  if (!schedule || !Array.isArray(schedule.slots) || !schedule.date) schedule = null;

  return { version: 1, topics, journal, schedule };
}

/** Первый запуск: читаем сохранённое состояние или стартовый список тем. */
async function loadInitialState() {
  const saved = storage.load();
  if (saved && Array.isArray(saved.topics) && saved.topics.length > 0) {
    return normalizeState(saved);
  }
  // Данных в хранилище нет — загружаем стартовые темы из data/seed.json.
  try {
    const resp = await fetch('./data/seed.json');
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const seed = await resp.json();
    return normalizeState(seed);
  } catch (err) {
    // Обычно причина — страница открыта как file://: fetch и ES-модули
    // требуют http. Подсказываем, как запустить проект локально.
    showToast(
      'Не удалось загрузить стартовые темы (data/seed.json). Запустите проект через локальный сервер: python -m http.server — или откройте на GitHub Pages.',
      true,
      8000
    );
    return normalizeState({});
  }
}

// --- Темы: действия --------------------------------------------------------------

function findTopic(id) {
  return state.topics.find((t) => t.id === id) || null;
}

/** Клик по бейджу приоритета: A → B → C → A. */
function cyclePriority(id) {
  const topic = findTopic(id);
  if (!topic) return;
  const idx = PRIORITIES.indexOf(topic.priority);
  topic.priority = PRIORITIES[(idx + 1) % PRIORITIES.length];
  persist();
  renderBoard();
}

/** Клик по кнопке статуса на карточке: Не начат → В процессе → Завершён → Не начат. */
function cycleStatus(id) {
  const topic = findTopic(id);
  if (!topic) return;
  const idx = STATUSES.indexOf(topic.status);
  topic.status = STATUSES[(idx + 1) % STATUSES.length];
  persist();
  renderBoard();
  // Тема могла попасть на доску расписания в другом статусе — обновим и её.
  renderSchedule();
}

function setTopicStatus(id, status) {
  const topic = findTopic(id);
  if (!topic || !STATUSES.includes(status) || topic.status === status) return;
  topic.status = status;
  persist();
  renderBoard();
  renderSchedule();
}

function deleteTopic(id) {
  const topic = findTopic(id);
  if (!topic) return;
  if (!confirm(`Удалить тему «${topic.title}»?`)) return;

  // Тема удаляется вместе со своими незакрытыми слотами в текущем плане:
  // иначе «призрачные» занятия остались бы в расписании. Завершённые
  // занятия уже отражены в журнале и там и остаются (история не трогается).
  if (state.schedule) {
    state.schedule.slots = state.schedule.slots.filter(
      (s) => !(s.topicId === id && s.status !== 'done')
    );
  }
  state.topics = state.topics.filter((t) => t.id !== id);
  persist();
  renderAll();
  showToast('Тема удалена');
}

// --- Диалог добавления/редактирования темы ----------------------------------------

function openTopicDialog(topicId = null) {
  editingTopicId = topicId;
  const topic = topicId ? findTopic(topicId) : null;

  $('#topic-dialog-title').textContent = topic ? 'Редактировать тему' : 'Новая тема';
  $('#topic-title').value = topic ? topic.title : '';
  $('#topic-url').value = topic?.url || '';
  $('#topic-priority').value = topic ? topic.priority : 'B';

  $('#topic-dialog').showModal();
  $('#topic-title').focus();
}

function closeTopicDialog() {
  $('#topic-dialog').close();
}

function handleTopicFormSubmit(event) {
  event.preventDefault();
  const title = $('#topic-title').value.trim();
  if (!title) {
    showToast('Укажите название темы', true);
    return;
  }
  const url = $('#topic-url').value.trim() || null;
  const priority = $('#topic-priority').value;

  if (editingTopicId) {
    const topic = findTopic(editingTopicId);
    if (topic) {
      topic.title = title;
      topic.url = url;
      topic.priority = priority;
    }
    showToast('Тема обновлена');
  } else {
    state.topics.push({
      id: uid(),
      title,
      url,
      priority,
      status: 'not_started',
      createdAt: new Date().toISOString(),
    });
    showToast('Тема добавлена');
  }

  persist();
  closeTopicDialog();
  renderAll();
}

// --- Доска: рендер и drag-and-drop ------------------------------------------------

function topicCardHtml(topic) {
  const title = topic.url
    ? `<a href="${escapeHtml(topic.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(topic.title)}</a>`
    : escapeHtml(topic.title);

  return `
    <article class="topic-card" draggable="true" data-topic-id="${escapeHtml(topic.id)}">
      <div class="topic-card__title">${title}</div>
      <div class="topic-card__badges">
        <button class="badge badge--${escapeHtml(topic.priority)}"
                data-action="cycle-priority" data-id="${escapeHtml(topic.id)}"
                type="button" title="Сменить группу приоритета (A → B → C)">
          ${escapeHtml(topic.priority)}
        </button>
        <button class="status-chip status-chip--${escapeHtml(topic.status)}"
                data-action="cycle-status" data-id="${escapeHtml(topic.id)}"
                type="button" title="Сменить статус (Не начат → В процессе → Завершён)">
          ${escapeHtml(STATUS_LABELS[topic.status])}
        </button>
      </div>
      <div class="topic-card__actions">
        <button class="icon-btn" data-action="edit" data-id="${escapeHtml(topic.id)}"
                type="button" title="Редактировать тему" aria-label="Редактировать тему">✎</button>
        <button class="icon-btn icon-btn--danger" data-action="delete" data-id="${escapeHtml(topic.id)}"
                type="button" title="Удалить тему" aria-label="Удалить тему">✕</button>
      </div>
    </article>
  `;
}

function renderBoard() {
  for (const status of STATUSES) {
    const column = document.querySelector(`.column[data-status="${status}"]`);
    if (!column) continue;
    const cards = state.topics.filter((t) => t.status === status);
    column.querySelector('[data-count]').textContent = cards.length;
    column.querySelector('[data-cards]').innerHTML = cards.map(topicCardHtml).join('');
  }
}

let draggedTopicId = null;

function setupBoardDnd() {
  const board = $('#board-columns');

  // Перетаскивание карточек меняет статус темы.
  board.addEventListener('dragstart', (event) => {
    const card = event.target.closest('[data-topic-id]');
    if (!card) return;
    draggedTopicId = card.dataset.topicId;
    card.classList.add('is-dragging');
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', draggedTopicId);
  });

  board.addEventListener('dragend', () => {
    draggedTopicId = null;
    board.querySelectorAll('.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
    board.querySelectorAll('.is-drag-over').forEach((el) => el.classList.remove('is-drag-over'));
  });

  board.addEventListener('dragover', (event) => {
    const column = event.target.closest('.column');
    if (!column) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    column.classList.add('is-drag-over');
  });

  board.addEventListener('dragleave', (event) => {
    const column = event.target.closest('.column');
    if (column && !column.contains(event.relatedTarget)) {
      column.classList.remove('is-drag-over');
    }
  });

  board.addEventListener('drop', (event) => {
    const column = event.target.closest('.column');
    if (!column) return;
    event.preventDefault();
    column.classList.remove('is-drag-over');
    // id берём из dataTransfer: это надёжнее для браузеров, где draggedTopicId
    // мог быть сброшен при перехвате события.
    const id = event.dataTransfer.getData('text/plain') || draggedTopicId;
    if (id) setTopicStatus(id, column.dataset.status);
    draggedTopicId = null;
  });
}

function setupBoardActions() {
  $('#board-columns').addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const { action, id } = button.dataset;
    if (action === 'cycle-priority') cyclePriority(id);
    else if (action === 'cycle-status') cycleStatus(id);
    else if (action === 'edit') openTopicDialog(id);
    else if (action === 'delete') deleteTopic(id);
  });
}

// --- Расписание дня -----------------------------------------------------------------

function slotTopicTitle(slot) {
  // Название берём из живой темы, чтобы переименование сразу отражалось;
  // если тема удалена — остаётся снимок названия на момент генерации.
  const topic = state.topics.find((t) => t.id === slot.topicId);
  return topic ? topic.title : slot.topicTitle || 'Тема удалена';
}

function slotBadgesHtml(slot, schedule) {
  const badges = [];

  if (slot.originalDate && slot.originalDate !== schedule.date) {
    // Занятие перенесено с прошлого дня — повышенный приоритет в очереди.
    const [, m, d] = slot.originalDate.split('-');
    badges.push(`<span class="pill pill--carried">Перенесено с ${d}.${m}</span>`);
  }
  if (isSlotOverdue(slot, schedule.date)) {
    // Время слота истекло, а занятие не закрыто: помечаем, но не закрываем
    // автоматически — закрытие только кнопкой «Завершить занятие».
    badges.push('<span class="pill pill--overdue">Перенос</span>');
  }
  if (slot.status === 'active') {
    badges.push('<span class="pill pill--active">Занятие идёт</span>');
  }
  if (slot.status === 'done') {
    badges.push('<span class="pill pill--done">Завершено</span>');
  }

  const topic = state.topics.find((t) => t.id === slot.topicId);
  if (topic) {
    badges.push(
      `<span class="badge badge--${escapeHtml(topic.priority)}" title="Группа приоритета темы">${escapeHtml(topic.priority)}</span>`
    );
  }
  return badges.join('');
}

function slotHtml(slot, schedule) {
  const end = slotEndMin(slot);
  const overdue = isSlotOverdue(slot, schedule.date);
  const started = slot.status === 'active';
  const finished = slot.status === 'done';

  const titleHtml = (() => {
    const topic = state.topics.find((t) => t.id === slot.topicId);
    const title = slotTopicTitle(slot);
    return topic?.url
      ? `<a href="${escapeHtml(topic.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(title)}</a>`
      : escapeHtml(title);
  })();

  return `
    <article class="slot ${finished ? 'slot--done' : ''} ${overdue ? 'slot--overdue' : ''}"
             data-slot-id="${escapeHtml(slot.id)}">
      <div class="slot__time">
        ${formatHHMM(slot.start)}–${formatHHMM(end)}
        <small>${formatDurationMin(slot.durationMin)}</small>
      </div>
      <div class="slot__body">
        <div class="slot__topic">${titleHtml}</div>
        <div class="slot__badges">${slotBadgesHtml(slot, schedule)}</div>
        <div class="slot__actions">
          <button class="btn" data-action="start" data-id="${escapeHtml(slot.id)}"
                  type="button" ${started || finished ? 'disabled' : ''}>Начать занятие</button>
          <button class="btn" data-action="complete" data-id="${escapeHtml(slot.id)}"
                  type="button" ${finished ? 'disabled' : ''}
                  ${started ? '' : 'title="Сначала нажмите «Начать занятие»"'}>Завершить занятие</button>
        </div>
      </div>
    </article>
  `;
}

function renderSchedule() {
  const container = $('#schedule-slots');
  const summary = $('#schedule-summary');
  const notice = $('#schedule-notice');
  container.innerHTML = '';

  const schedule = state.schedule;
  if (!schedule || schedule.slots.length === 0) {
    const isToday = schedule && schedule.date === todayKey();
    summary.textContent = '';
    notice.hidden = true;
    container.innerHTML = `<p class="empty-hint">${
      isToday
        ? 'План на сегодня пуст. Нажмите «Загрузить расписание на день» или добавьте темы на доске.'
        : 'Расписание ещё не собрано. Нажмите «Загрузить расписание на день» — алгоритм соберёт план из тем «В процессе», а при нехватке доберёт из «Не начат» в порядке приоритета.'
    }</p>`;
    return;
  }

  const isToday = schedule.date === todayKey();
  const totalMin = schedule.slots.reduce((acc, s) => acc + s.durationMin, 0);
  summary.textContent = `План на ${formatDateFull(schedule.date)} • ${formatDurationMin(totalMin)} занятий • блоков: ${schedule.slots.length}`;

  // Предупреждение «мало тем» приходит из генератора; на старом плане не показываем.
  notice.hidden = !(schedule.notice && isToday);

  container.innerHTML = schedule.slots
    .slice()
    .sort((a, b) => a.start - b.start)
    .map((slot) => slotHtml(slot, schedule))
    .join('');
}

/** «Загрузить расписание на день»: перегенерация плана через scheduler.js. */
function regenerateSchedule() {
  // generatePlan сам сохраняет завершённые сегодня занятия и подтягивает
  // незакрытые занятия прошлых дней как переносы.
  state.schedule = generatePlan(state, new Date());
  persist();
  renderSchedule();
  const plan = state.schedule;
  if (plan.notice) {
    showToast('Мало тем для полного дня — расписание собрано из того, что есть.', true);
  } else {
    showToast(`Расписание на ${formatDateFull(plan.date)} обновлено`);
  }
}

function startSlot(slotId) {
  const slot = state.schedule?.slots.find((s) => s.id === slotId);
  if (!slot || slot.status !== 'planned') return;

  const now = new Date();
  slot.status = 'active';
  slot.startedAt = now.toISOString();

  // Журнал: фиксируем дату и время открытия занятия.
  state.journal.push({
    id: uid(),
    slotId: slot.id,
    topicId: slot.topicId,
    topicTitle: slotTopicTitle(slot),
    date: todayKey(now),
    startedAt: slot.startedAt,
    completedAt: null,
  });

  persist();
  renderSchedule();
  renderJournal();
}

function completeSlot(slotId) {
  const slot = state.schedule?.slots.find((s) => s.id === slotId);
  if (!slot || slot.status !== 'active') return;

  const now = new Date();
  slot.status = 'done';
  slot.completedAt = now.toISOString();

  // Журнал: фиксируем дату и время закрытия занятия.
  const entry = state.journal.find((j) => j.slotId === slot.id && !j.completedAt);
  if (entry) {
    entry.completedAt = slot.completedAt;
    entry.topicTitle = slotTopicTitle(slot);
  } else {
    // Страховка на случай расхождения данных (например, после импорта).
    state.journal.push({
      id: uid(),
      slotId: slot.id,
      topicId: slot.topicId,
      topicTitle: slotTopicTitle(slot),
      date: todayKey(now),
      startedAt: slot.startedAt || slot.completedAt,
      completedAt: slot.completedAt,
    });
  }

  persist();
  renderSchedule();
  renderJournal();
}

function setupScheduleActions() {
  $('#generate-btn').addEventListener('click', regenerateSchedule);
  $('#notice-add-btn').addEventListener('click', () => openTopicDialog(null));
  $('#schedule-slots').addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (!button || button.disabled) return;
    const { action, id } = button.dataset;
    if (action === 'start') startSlot(id);
    else if (action === 'complete') completeSlot(id);
  });
}

// --- Журнал -------------------------------------------------------------------------

function renderJournal() {
  renderJournalTable($('#journal-table'), state.journal);
}

function setupJournalActions() {
  $('#csv-btn').addEventListener('click', () => {
    if (state.journal.length === 0) {
      showToast('Журнал пуст — выгружать нечего', true);
      return;
    }
    downloadTextFile(buildCsv(state.journal), `journal-${todayKey()}.csv`, 'text/csv;charset=utf-8');
    showToast('CSV-файл журнала скачан');
  });
}

// --- Экспорт / импорт всей базы -------------------------------------------------------

function exportJson() {
  const payload = JSON.stringify(state, null, 2);
  downloadTextFile(payload, `study-kanban-export-${todayKey()}.json`, 'application/json');
  showToast('Экспорт данных выполнен');
}

function importJson(file) {
  file
    .text()
    .then((text) => {
      const raw = JSON.parse(text); // бросит исключение при битом JSON
      if (!raw || !Array.isArray(raw.topics)) {
        throw new Error('файл не похож на экспорт study-kanban');
      }
      if (!confirm('Заменить текущие данные импортируемыми?')) return;
      state = normalizeState(raw);
      persist();
      renderAll();
      showToast('Данные импортированы');
    })
    .catch((err) => {
      showToast(`Ошибка импорта: ${err.message}`, true);
    });
}

// --- Тема оформления -------------------------------------------------------------------

const THEME_KEY = 'theme';

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('#theme-btn').textContent = theme === 'dark' ? '☀️' : '🌙';
  storage.setPreference(THEME_KEY, theme);
}

function initTheme() {
  const saved = storage.getPreference(THEME_KEY);
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  applyTheme(saved || (prefersDark ? 'dark' : 'light'));
  $('#theme-btn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
  });
}

// --- Вкладки -----------------------------------------------------------------------------

function switchTab(tab) {
  currentTab = tab;
  document.querySelectorAll('.tab').forEach((el) => {
    el.classList.toggle('tab--active', el.dataset.tab === tab);
  });
  document.querySelectorAll('.tab-panel').forEach((el) => {
    el.hidden = el.id !== `tab-${tab}`;
  });
  // Перерисовываем активную вкладку: у расписания бейдж «Перенос» зависит
  // от текущего времени.
  if (tab === 'schedule') renderSchedule();
  if (tab === 'journal') renderJournal();
}

// --- Общая перерисовка и инициализация ------------------------------------------------------

function renderAll() {
  renderBoard();
  renderSchedule();
  renderJournal();
}

async function init() {
  if (!storage.isAvailable()) {
    $('#storage-warning').hidden = false;
  }

  state = await loadInitialState();

  initTheme();
  setupBoardActions();
  setupBoardDnd();
  setupScheduleActions();
  setupJournalActions();

  document.querySelectorAll('.tab').forEach((el) => {
    el.addEventListener('click', () => switchTab(el.dataset.tab));
  });

  $('#add-topic-btn').addEventListener('click', () => openTopicDialog(null));
  $('#topic-form').addEventListener('submit', handleTopicFormSubmit);
  $('#topic-cancel').addEventListener('click', closeTopicDialog);
  $('#export-btn').addEventListener('click', exportJson);
  $('#import-btn').addEventListener('click', () => $('#import-file').click());
  $('#import-file').addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    if (file) importJson(file);
    event.target.value = ''; // позволяет импортировать тот же файл повторно
  });

  renderAll();

  // Бейдж «Перенос» появляется, когда время слота истекло: обновляем
  // расписание раз в минуту, пока открыта вкладка расписания.
  setInterval(() => {
    if (currentTab === 'schedule') renderSchedule();
  }, 60_000);
}

init();
