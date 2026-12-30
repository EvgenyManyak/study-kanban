/**
 * Точка входа SPA: рендер вкладок (доска, расписание, журнал, дневник,
 * портфолио), обработка действий пользователя и синхронизация состояния
 * с адаптером хранилища.
 *
 * Логика генерации расписания вынесена в scheduler.js, журнал и CSV —
 * в journal.js, словарь навыков — в skills.js, дневник — в diary.js,
 * портфолио — в portfolio.js. Здесь только интерфейс и состояние.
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
import {
  SKILL_GROUPS,
  loadBaseSkills,
  mergeSkills,
  findSkillsInText,
  computeSkillLinks,
  computeSkillCounts,
  makeSkillId,
  mergeSkillDictionary,
  hashtagOf,
} from './skills.js';
import {
  sortedDiary,
  filterDiary,
  buildDiaryCsv,
} from './diary.js';
import {
  buildPortfolioSummary,
  buildGroupBreakdown,
  buildGroupDiagramElements,
  buildGraphElements,
  buildPortfolioMarkdown,
  loadCytoscape,
  renderSkillGraph,
  renderGroupDiagram,
} from './portfolio.js';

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

// Схема состояния v2: к данным итерации 1 (topics, schedule, journal)
// добавлены дневник (diary), пользовательские навыки (skills) и связи
// между навыками (skillLinks) — см. миграцию в migrateState().
let state = {
  version: 2,
  topics: [],
  schedule: null,
  journal: [],
  diary: [],
  skills: {},
  skillLinks: {},
};
let baseSkills = {}; // словарь из data/skills.json (загружается при старте)
let currentTab = 'board';
let editingTopicId = null; // id темы в открытом диалоге; null — новая тема
let editingEntryId = null; // id записи дневника в диалоге; null — новая запись
let draftTags = new Set(); // подтверждённые теги записи в открытом диалоге
let graphHandle = null; // активный экземпляр графа Cytoscape (для очистки)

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

// --- Загрузка, нормализация и миграция данных ------------------------------------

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

  // Дневник, пользовательский словарь и связи — поля схемы v2; при импорте
  // дампа итерации 1 они просто отсутствуют и дозаполняются значениями по умолчанию.
  const diary = (Array.isArray(raw?.diary) ? raw.diary : []).map((d) => ({
    id: d.id || uid(),
    date: /^\d{4}-\d{2}-\d{2}$/.test(d.date || '') ? d.date : todayKey(),
    text: String(d.text ?? ''),
    topicId: d.topicId || null,
    tags: Array.isArray(d.tags) ? [...new Set(d.tags.map(String))] : [],
    createdAt: d.createdAt || new Date().toISOString(),
    updatedAt: d.updatedAt || d.createdAt || new Date().toISOString(),
  }));

  const skills = {};
  for (const [id, skill] of Object.entries(raw?.skills || {})) {
    if (!skill || typeof skill !== 'object') continue;
    skills[id] = {
      name: skill.name ? String(skill.name) : id,
      synonyms: Array.isArray(skill.synonyms) ? skill.synonyms.map(String) : [],
      // Триггеры — ключевые слова темы (см. data/skills.json); для
      // пользовательских навыков совпадают со синонимами и названием.
      triggers: Array.isArray(skill.triggers) ? skill.triggers.map(String) : [],
      group: SKILL_GROUPS[skill.group] ? skill.group : 'tools',
      icon: String(skill.icon || '🧩'),
    };
  }

  // Связи: ключ «a|b» (идентификаторы по алфавиту) → число совместных упоминаний.
  const skillLinks = {};
  for (const [key, weight] of Object.entries(raw?.skillLinks || {})) {
    if (key.includes('|') && Number.isFinite(weight) && weight > 0) {
      skillLinks[key] = Math.round(weight);
    }
  }

  let schedule = raw?.schedule || null;
  if (!schedule || !Array.isArray(schedule.slots) || !schedule.date) schedule = null;

  return { version: 2, topics, journal, diary, skills, skillLinks, schedule };
}

/**
 * Миграция сохранённого состояния на текущую схему (TASKS-2, раздел 5).
 * v1 → v2 (итерация «лог-дневник»): добавляются разделы diary, skills и
 * skillLinks. Существующие данные — topics, schedule, journal — не меняются
 * и не теряются. Ключ localStorage остаётся прежним ('study-kanban-state-v1'),
 * поэтому данные первой итерации подхватываются автоматически при первом
 * запуске новой версии; недостающие поля дозаполняет normalizeState, а при
 * первом сохранении состояние целиком записывается уже в схеме v2.
 */
function migrateState(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  if (!raw.version || raw.version < 2) {
    console.info('Миграция хранилища: схема v1 → v2 (добавлены дневник и словарь навыков)');
    raw.version = 2;
  }
  return raw;
}

/** Первый запуск: читаем сохранённое состояние или стартовый список тем. */
async function loadInitialState() {
  const saved = storage.load();
  if (saved && Array.isArray(saved.topics) && saved.topics.length > 0) {
    return normalizeState(migrateState(saved));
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

// --- Лог-дневник ---------------------------------------------------------------------

function topicTitleById(topicId) {
  const topic = state.topics.find((t) => t.id === topicId);
  return topic ? topic.title : 'Тема удалена';
}

/** Полный словарь: базовый из data/skills.json + пользовательские навыки. */
function fullSkills() {
  return mergeSkills(baseSkills, state.skills);
}

/**
 * Пересчитать связи навыков из всех записей дневника и сохранить в состояние.
 * Полный пересчёт (а не инкремент) исключает расхождение счётчиков после
 * редактирования и удаления записей; в дамп экспорта связи попадают отсюда.
 */
function refreshSkillLinks() {
  state.skillLinks = computeSkillLinks(state.diary);
}

function topicHtml(topicId) {
  if (!topicId) return '';
  const topic = state.topics.find((t) => t.id === topicId);
  const title = topicTitleById(topicId);
  return topic?.url
    ? `<a href="${escapeHtml(topic.url)}" target="_blank" rel="noopener noreferrer">📖 ${escapeHtml(title)}</a>`
    : `📖 ${escapeHtml(title)}`;
}

function renderDiary() {
  const list = $('#diary-list');
  const query = $('#diary-search').value;
  const entries = sortedDiary(filterDiary(state.diary, query));
  $('#diary-count').textContent = `Записей: ${entries.length}`;

  if (entries.length === 0) {
    list.innerHTML = `<p class="empty-hint">${
      query
        ? 'Ничего не найдено — измените запрос.'
        : 'Записей пока нет. Нажмите «Новая запись» — подтверждённые навыки оживят граф на вкладке «Портфолио».'
    }</p>`;
    return;
  }

  const skills = fullSkills();
  list.innerHTML = entries
    .map((entry) => {
      // Хештеги навыков под текстом: единый стиль — последний сегмент
      // таксономии (#gradient, #math_analiz), русское название в тултипе;
      // клик фильтрует дневник по тегу.
      const tags = (entry.tags || [])
        .map((t) => {
          const name = skills[t]?.name || t;
          return `<button class="tag-hashtag" data-action="diary-tag-filter" data-tag="${escapeHtml(t)}"
                    type="button" title="Навык: ${escapeHtml(name)} — найти записи с этим тегом">#${escapeHtml(hashtagOf(t))}</button>`;
        })
        .join(' ');
      return `
        <article class="diary-entry" data-id="${escapeHtml(entry.id)}">
          <div class="diary-entry__head">
            <span class="diary-entry__date">${formatDateFull(entry.date)}</span>
            <span class="diary-entry__topic">${topicHtml(entry.topicId)}</span>
            <span class="diary-entry__actions">
              <button class="icon-btn" data-action="diary-edit" data-id="${escapeHtml(entry.id)}"
                      type="button" title="Редактировать запись" aria-label="Редактировать запись">✎</button>
              <button class="icon-btn icon-btn--danger" data-action="diary-delete" data-id="${escapeHtml(entry.id)}"
                      type="button" title="Удалить запись" aria-label="Удалить запись">✕</button>
            </span>
          </div>
          <p class="diary-entry__text">${escapeHtml(entry.text)}</p>
          ${tags ? `<div class="diary-entry__tags">${tags}</div>` : ''}
        </article>
      `;
    })
    .join('');
}

function openDiaryDialog(entryId = null) {
  editingEntryId = entryId;
  const entry = entryId ? state.diary.find((e) => e.id === entryId) : null;
  draftTags = new Set(entry?.tags || []);

  $('#diary-dialog-title').textContent = entry ? 'Редактировать запись' : 'Новая запись';
  $('#diary-date').value = entry ? entry.date : todayKey();
  $('#diary-text').value = entry ? entry.text : '';
  fillDiaryTopicSelect(entry?.topicId || '');
  renderTagEditor();
  $('#diary-dialog').showModal();
  $('#diary-text').focus();
}

function closeDiaryDialog() {
  $('#diary-dialog').close();
}

function fillDiaryTopicSelect(selectedId) {
  const select = $('#diary-topic');
  select.innerHTML =
    '<option value="">Без темы</option>' +
    state.topics
      .map(
        (t) =>
          `<option value="${escapeHtml(t.id)}"${t.id === selectedId ? ' selected' : ''}>${escapeHtml(t.title)}</option>`
      )
      .join('');
}

/**
 * Редактор тегов записи — механика «человек-в-цикле»: сверху подтверждённые
 * теги (клик по ✕ снимает), ниже предложения, найденные в тексте по словарю
 * (клик подтверждает). Тег попадает в запись только после подтверждения —
 * автодобавление запрещено (TASKS-2, раздел 2).
 */
function renderTagEditor() {
  const skills = fullSkills();
  const text = $('#diary-text').value;
  const confirmed = [...draftTags].sort();
  const candidates = findSkillsInText(text, skills).filter((id) => !draftTags.has(id));

  const confirmedHtml = confirmed
    .map((id) => {
      const icon = skills[id]?.icon || '🧩';
      return `<span class="tag-chip tag-chip--confirmed">${escapeHtml(icon)} ${escapeHtml(id)}
        <button class="tag-chip__remove" data-action="diary-tag-remove" data-tag="${escapeHtml(id)}"
                type="button" title="Снять тег" aria-label="Снять тег ${escapeHtml(id)}">✕</button>
      </span>`;
    })
    .join('');

  const suggestedHtml = candidates
    .map((id) => {
      const icon = skills[id]?.icon || '🧩';
      return `<button class="tag-chip tag-chip--suggest" data-action="diary-tag-confirm" data-tag="${escapeHtml(id)}"
                type="button" title="Подтвердить навык">${escapeHtml(icon)} ${escapeHtml(id)} ＋</button>`;
    })
    .join('');

  $('#diary-tags').innerHTML =
    `<span class="field__label">Подтверждённые теги</span>
     <div class="tag-row">${confirmedHtml || '<span class="hint-inline">пока нет</span>'}</div>
     <span class="field__label">Найдены в тексте — подтвердите кликом</span>
     <div class="tag-row">${suggestedHtml || '<span class="hint-inline">совпадений нет</span>'}</div>`;
}

function handleDiaryFormSubmit(event) {
  event.preventDefault();
  const text = $('#diary-text').value.trim();
  const date = $('#diary-date').value;
  if (!text) {
    showToast('Опишите, что прошли и что поняли', true);
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    showToast('Укажите корректную дату записи', true);
    return;
  }
  const now = new Date().toISOString();
  if (editingEntryId) {
    const entry = state.diary.find((e) => e.id === editingEntryId);
    if (entry) {
      entry.date = date;
      entry.text = text;
      entry.topicId = $('#diary-topic').value || null;
      entry.tags = [...draftTags];
      entry.updatedAt = now;
    }
    showToast('Запись обновлена');
  } else {
    state.diary.push({
      id: uid(),
      date,
      text,
      topicId: $('#diary-topic').value || null,
      tags: [...draftTags],
      createdAt: now,
      updatedAt: now,
    });
    showToast('Запись добавлена');
  }
  refreshSkillLinks();
  persist();
  closeDiaryDialog();
  renderAll();
}

function deleteDiaryEntry(id) {
  const entry = state.diary.find((e) => e.id === id);
  if (!entry) return;
  if (!confirm('Удалить запись дневника?')) return;
  state.diary = state.diary.filter((e) => e.id !== id);
  refreshSkillLinks();
  persist();
  renderAll();
  showToast('Запись удалена');
}

// --- Добавление навыка в словарь из интерфейса -----------------------------------------

function openSkillDialog() {
  $('#skill-name').value = '';
  $('#skill-synonyms').value = '';
  $('#skill-icon').value = '🧩';
  $('#skill-group').value = 'tools';
  $('#skill-dialog').showModal();
  $('#skill-name').focus();
}

function handleSkillFormSubmit(event) {
  event.preventDefault();
  const name = $('#skill-name').value.trim();
  if (!name) {
    showToast('Укажите название навыка', true);
    return;
  }
  // Синонимы из поля через запятую + само название: так формы слова
  // («матанализ» и «математический анализ») распознаются в тексте записи.
  // Триггеры совпадают с набором синонимов и названия — формат объекта
  // соответствует data/skills.json.
  const synonyms = [
    name,
    ...$('#skill-synonyms').value.split(',').map((s) => s.trim()).filter(Boolean),
  ];
  const id = makeSkillId(name, new Set([...Object.keys(baseSkills), ...Object.keys(state.skills)]));
  state.skills[id] = {
    name,
    synonyms: [...new Set(synonyms)],
    triggers: [...new Set(synonyms)],
    group: $('#skill-group').value,
    icon: $('#skill-icon').value.trim() || '🧩',
  };
  persist();
  $('#skill-dialog').close();
  renderTagEditor(); // новый навык сразу участвует в подсказках
  showToast(`Навык «${name}» добавлен в словарь`);
}

// --- Слияние localStorage-навыков в файл словаря ---------------------------------------

/**
 * «Слить в словарь»: пользовательские навыки объединяются с содержимым
 * data/skills.json; дубликаты (по id, названию или синониму) пропускаются —
 * приоритет у файла. Результат показывается как готовое содержимое файла
 * skills.json, которое можно скачать и положить в репозиторий.
 */
function openMergeDialog() {
  const { merged, skippedIds } = mergeSkillDictionary(baseSkills, state.skills);
  const json = JSON.stringify(merged, null, 2);
  $('#merge-preview').textContent = json;

  const customCount = Object.keys(state.skills).length;
  $('#merge-note').textContent = skippedIds.length
    ? `Пропущены дубликаты из localStorage: ${skippedIds.join(', ')} — такие навыки уже есть в файле словаря. ` +
      'После замены файла в репозитории их можно безопасно очистить из localStorage: приоритет у файла.'
    : customCount
      ? `Все ${customCount} пользовательских навыков войдут в файл. После замены файла в репозитории ` +
        'их копии в localStorage можно безопасно очистить: приоритет у файла.'
      : 'Пользовательских навыков в localStorage нет — файл не изменится.';

  $('#merge-dialog').showModal();
}

function downloadMergedSkills() {
  downloadTextFile($('#merge-preview').textContent, 'skills.json', 'application/json');
  showToast('skills.json скачан — положите его в репозиторий вместо data/skills.json');
}

// --- Портфолио -------------------------------------------------------------------------

function renderPortfolioSummary() {
  const summary = buildPortfolioSummary(fullSkills(), state.diary, state.skillLinks);
  // Горизонтальная гистограмма: длина бара и подпись — ДОЛЯ навыка от общего
  // числа упоминаний, в процентах (абсолютные числа не выводим). Показываем
  // все навыки: контейнер прокручивается, если строки не помещаются.
  const rows = summary.all
    .map((item) => {
      const width = Math.max(4, Math.min(item.share, 100));
      return `
        <div class="skill-bar-row">
          <span class="skill-bar-row__label" title="${escapeHtml(item.name)}">${escapeHtml(item.icon)} ${escapeHtml(item.name)}</span>
          <span class="skill-bar"><span class="skill-bar__fill" style="width:${width}%"></span></span>
          <span class="skill-bar-row__count">${item.share}%</span>
        </div>`;
    })
    .join('');
  $('#portfolio-summary').innerHTML = `
    <div class="summary-card">
      <h3>Навыки</h3>
      ${rows ? `<div class="skill-bars">${rows}</div>` : '<p class="hint-inline">пока нет подтверждённых навыков</p>'}
    </div>
    <div id="group-explorer" class="group-explorer"></div>
  `;

  renderGroupExplorer();
}

/**
 * Мастер-детейл «Навыки по группам»: слева — группы уровня 1 с их долями,
 * справа — ER-диаграмма выбранной группы (группа → темы с процентами).
 */
let selectedGroup = null;

function renderGroupExplorer() {
  const container = $('#group-explorer');
  if (!container) return;
  const skills = fullSkills();
  const breakdown = buildGroupBreakdown(skills, state.diary);

  if (breakdown.length === 0) {
    container.innerHTML =
      '<div class="summary-card summary-card--full"><h3>Навыки по группам</h3><p class="empty-hint">Заполните дневник — здесь появится разбивка навыков по группам.</p></div>';
    return;
  }

  // Выбранная группа: первая с упоминаниями или ранее выбранная.
  if (!selectedGroup || !breakdown.some((g) => g.group === selectedGroup)) {
    selectedGroup = breakdown[0].group;
  }
  const current = breakdown.find((g) => g.group === selectedGroup);
  // selectedGroup может указывать на группу без упоминаний (после сброса
  // дневника) — для диаграммы берём первую группу с данными.
  const forDiagram = current && current.skills.length > 0
    ? current
    : breakdown.find((g) => g.skills.length > 0);

  const listHtml = breakdown
    .map(
      (g) => `
      <button class="group-pill ${g.group === selectedGroup ? 'group-pill--active' : ''}"
              data-group="${escapeHtml(g.group)}" type="button" title="${escapeHtml(g.label)} — ${g.share}% упоминаний">
        <span class="group-pill__name">${escapeHtml(g.label)}</span>
        <span class="group-pill__share">${g.share}%</span>
      </button>`
    )
    .join('');

  container.innerHTML = `
    <div class="summary-card summary-card--full">
      <h3>Навыки по группам</h3>
      <div class="group-explorer__layout">
        <div class="group-explorer__list">${listHtml}</div>
        <div class="group-explorer__detail">
          ${current && current.skills.length === 0
            ? '<p class="empty-hint">Нет записей по этой группе</p>'
            : '<div id="group-diagram" class="portfolio-graph group-diagram"></div>'}
        </div>
      </div>
    </div>
  `;

  renderGroupDetail(forDiagram);
}

function renderGroupDetail(groupInfo) {
  const container = $('#group-diagram');
  if (!groupInfo || !container) return;

  const elements = buildGroupDiagramElements(groupInfo);
  container.innerHTML = '';
  renderGroupDiagram(container, elements);
}

/** Клик по группе слева — перерисовать диаграмму справа. */
function selectGroup(group) {
  selectedGroup = group;
  renderGroupExplorer();
}

/**
 * Отрисовать вкладку «Портфолио». Граф требует Cytoscape.js с CDN: библиотека
 * грузится лениво при первом открытии вкладки; при недоступности CDN показываем
 * ошибку в этой вкладке, а остальное приложение продолжает работать.
 */
async function renderPortfolio() {
  const container = $('#portfolio-graph');
  const errorBox = $('#portfolio-error');
  errorBox.hidden = true;
  if (graphHandle) {
    graphHandle.destroy(); // прежний экземпляр графа: обработчики и DOM внутрь
    graphHandle = null;
  }

  const counts = computeSkillCounts(state.diary);
  if (Object.keys(counts).length === 0) {
    renderPortfolioSummary(); // пустые состояния гистограммы и групп
    container.innerHTML =
      '<p class="empty-hint">Заполните дневник, и здесь появится ваш граф навыков</p>';
    return;
  }

  // Cytoscape.js грузится с CDN до построения сводки: мастер-детейл групп
  // строит диаграмму тем, поэтому библиотека должна быть уже на странице.
  try {
    await loadCytoscape();
  } catch (err) {
    console.error(err);
    renderPortfolioSummary(); // гистограмма работает и без CDN
    errorBox.textContent =
      'Не удалось загрузить библиотеку графа (Cytoscape.js с CDN). Проверьте подключение к интернету — остальное приложение работает без неё.';
    errorBox.hidden = false;
    return;
  }

  renderPortfolioSummary();

  const { nodes, edges } = buildGraphElements(fullSkills(), state.skillLinks, counts);
  container.innerHTML = '';
  graphHandle = renderSkillGraph(container, { nodes, edges });
}

function exportPortfolio() {
  downloadTextFile(
    buildPortfolioMarkdown({
      skills: fullSkills(),
      entries: state.diary,
      links: state.skillLinks,
      generatedAt: new Date(),
    }),
    'PORTFOLIO.md',
    'text/markdown;charset=utf-8'
  );
  showToast('PORTFOLIO.md скачан');
}

function setupDiaryActions() {
  $('#add-entry-btn').addEventListener('click', () => openDiaryDialog(null));
  $('#diary-csv-btn').addEventListener('click', () => {
    if (state.diary.length === 0) {
      showToast('Дневник пуст — выгружать нечего', true);
      return;
    }
    downloadTextFile(buildDiaryCsv(state.diary, topicTitleById), `diary-${todayKey()}.csv`, 'text/csv;charset=utf-8');
    showToast('CSV дневника скачан');
  });
  $('#diary-search').addEventListener('input', renderDiary);

  $('#diary-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const { action, id, tag } = button.dataset;
    if (action === 'diary-edit') openDiaryDialog(id);
    else if (action === 'diary-delete') deleteDiaryEntry(id);
    else if (action === 'diary-tag-filter') {
      // Клик по тегу в списке записей подставляет его в поиск.
      $('#diary-search').value = tag;
      renderDiary();
    }
  });

  $('#diary-form').addEventListener('submit', handleDiaryFormSubmit);
  $('#diary-cancel').addEventListener('click', closeDiaryDialog);
  $('#diary-tags').addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const tag = button.dataset.tag;
    if (button.dataset.action === 'diary-tag-confirm') draftTags.add(tag);
    else if (button.dataset.action === 'diary-tag-remove') draftTags.delete(tag);
    renderTagEditor();
  });
  // Пересканирование текста на подсказки: 'input' покрывает набор с клавиатуры
  // и вставку, 'paste' плюс таймаут гарантируют мгновенный пересчёт сразу
  // после вставки длинного текста (до срабатывания debounce).
  $('#diary-text').addEventListener('input', debounce(renderTagEditor, 250));
  $('#diary-text').addEventListener('paste', () => setTimeout(renderTagEditor, 0));

  $('#add-skill-btn').addEventListener('click', openSkillDialog);
  $('#skill-form').addEventListener('submit', handleSkillFormSubmit);
  $('#skill-cancel').addEventListener('click', () => $('#skill-dialog').close());

  $('#merge-btn').addEventListener('click', openMergeDialog);
  $('#merge-cancel').addEventListener('click', () => $('#merge-dialog').close());
  $('#merge-download-btn').addEventListener('click', downloadMergedSkills);
}

function setupPortfolioActions() {
  $('#portfolio-export-btn').addEventListener('click', exportPortfolio);
  // Мастер-детейл групп: клик по группе слева меняет диаграмму справа.
  // Делегирование на постоянном родителе #portfolio-summary — его содержимое
  // перерисовывается, а сам элемент и обработчик живут всё время сессии.
  $('#portfolio-summary').addEventListener('click', (event) => {
    const button = event.target.closest('[data-group]');
    if (!button) return;
    selectGroup(button.dataset.group);
  });
}

/** Задержка вызова: используется для подсказок тегов при вводе текста. */
function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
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
  // от текущего времени, у портфолио граф строится по актуальным данным.
  if (tab === 'schedule') renderSchedule();
  if (tab === 'journal') renderJournal();
  if (tab === 'diary') renderDiary();
  if (tab === 'portfolio') renderPortfolio();
}

// --- Общая перерисовка и инициализация ------------------------------------------------------

function renderAll() {
  renderBoard();
  renderSchedule();
  renderJournal();
  renderDiary();
}

async function init() {
  if (!storage.isAvailable()) {
    $('#storage-warning').hidden = false;
  }

  state = await loadInitialState();
  baseSkills = await loadBaseSkills();
  // Фиксируем миграцию сразу после первого запуска новой версии: на диске
  // должна оказаться схема v2 (с дозаполненными дневником, навыками и связями),
  // а не только состояние вкладки в памяти.
  if (storage.load()?.version !== 2) persist();

  initTheme();
  setupBoardActions();
  setupBoardDnd();
  setupScheduleActions();
  setupJournalActions();
  setupDiaryActions();
  setupPortfolioActions();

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
