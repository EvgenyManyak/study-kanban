/**
 * Генератор расписания на день.
 *
 * Модуль полностью «чистый»: на входе — данные (состояние приложения),
 * на выходе — новый план дня. Никакого доступа к DOM и localStorage, поэтому
 * логику можно проверять автотестами в Node и переносить на будущий бэкенд
 * без изменений.
 *
 * Правила генерации (см. TASKS.md):
 *   1. Сначала в план попадают перенесённые незакрытые занятия со прошлых
 *      дней — независимо от группы их темы. Перенос сохраняет длительность
 *      слота; несколько переносов упорядочиваются по дате (старые первыми).
 *   2. Затем темы приоритета A со статусом «В процессе».
 *   3. Потом добор из B и C («В процессе»), при нехватке — из «Не начат»
 *      в порядке приоритета A → B → C.
 *   Минимальное наполнение дня: 2 темы из приоритета A + 2 из остальных
 *   групп (если такие темы вообще есть в библиотеке).
 *   Темы со статусом «Завершён» в генерации не участвуют никогда.
 */

// --- Константы дневного плана -------------------------------------------------

export const DAY_BUDGET_MIN = 480;        // на день закладывается 8 часов занятий
export const DAY_START_MIN = 9 * 60;      // первый слот начинается в 09:00
export const SHORT_BREAK_MIN = 15;        // короткий перерыв между блоками
export const LUNCH_BOUND_MIN = 12 * 60;   // если блок закончился в полдень или позже — дальше обед
export const LUNCH_END_MIN = 13 * 60 + 15; // после обеда занятия продолжаются в 13:15
export const DUR_PRIORITY_A_MIN = 120;    // блок темы приоритета A — 2 часа
export const DUR_OTHER_MIN = 60;          // блок тем B и C — 1 час
export const MIN_PLAN_SLOTS = 4;          // минимальное наполнение: 2 из A + 2 из B/C

export const PRIORITIES = ['A', 'B', 'C'];

export const STATUS_LABELS = {
  not_started: 'Не начат',
  in_progress: 'В процессе',
  done: 'Завершён',
};

// --- Работа со временем -------------------------------------------------------

/** Локальная дата в формате YYYY-MM-DD (без привязки к UTC). */
export function todayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** «09:30» → 570 минут от начала суток. */
export function parseHHMM(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** 570 → «09:30». */
export function formatHHMM(minutes) {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** 90 → «1 ч 30 мин», 60 → «1 ч», 45 → «45 мин». */
export function formatDurationMin(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} мин`;
  return m === 0 ? `${h} ч` : `${h} ч ${m} мин`;
}

/** 'YYYY-MM-DD' → 'DD.MM'. Используется в бейдже «Перенесено с DD.MM». */
export function formatDateShort(dateKey) {
  if (!dateKey) return '';
  const [, m, d] = dateKey.split('-');
  return `${d}.${m}`;
}

/** 'YYYY-MM-DD' → 'DD.MM.YYYY'. Для заголовка плана. */
export function formatDateFull(dateKey) {
  if (!dateKey) return '';
  const [y, m, d] = dateKey.split('-');
  return `${d}.${m}.${y}`;
}

/**
 * Начало следующего слота после блока, закончившегося в prevEndMin.
 * Между блоками короткий перерыв; если блоки переходят через полдень,
 * вставляем обед — следующий блок стартует в 13:15.
 */
export function nextSlotStart(prevEndMin) {
  let next = prevEndMin + SHORT_BREAK_MIN;
  if (prevEndMin >= LUNCH_BOUND_MIN && next < LUNCH_END_MIN) {
    next = LUNCH_END_MIN;
  }
  return next;
}

/** Конец слота в минутах от начала суток. */
export function slotEndMin(slot) {
  return slot.start + slot.durationMin;
}

/**
 * Просрочен ли слот: время слота истекло, а занятие не закрыто кнопкой.
 * Занятие при этом НЕ закрывается автоматически — только визуальная метка
 * «Перенос» (см. TASKS.md, раздел 4).
 */
export function isSlotOverdue(slot, scheduleDate, now = new Date()) {
  if (slot.status === 'done') return false;
  if (scheduleDate !== todayKey(now)) return false;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  return nowMin > slotEndMin(slot);
}

// --- Отбор тем для плана ------------------------------------------------------

/**
 * Отбирает темы под дневной бюджет времени.
 *
 * Порядок очереди строго по ТЗ:
 *   ядро плана — до 2 тем из A «В процессе», затем до 2 тем из B/C «В процессе»
 *   (это гарантирует «минимум 2 A + 2 из остальных групп», когда темы есть);
 *   далее остальной добор: A «В процессе» → B/C «В процессе» →
 *   «Не начат» в порядке A → B → C.
 *
 * excludedIds — темы, уже попавшие в план через переносы/сохранённые слоты:
 * одна тема не должна занимать два слота одного дня.
 * Темы «Завершён» исключаются всегда.
 *
 * Возвращает массив { topic, durationMin }. Блок A — 2 часа, B/C — 1 час.
 */
export function selectTopics(topics, budgetMin, excludedIds = new Set()) {
  const picked = [];
  let remaining = budgetMin;
  const used = new Set(excludedIds);

  const isActive = (t) => t.status === 'in_progress';
  const isFresh = (t) => t.status === 'not_started';

  // Пул кандидатов строится в момент вызова, поэтому уже взятые темы
  // (они попадают в used) в следующие фазы не попадают.
  const pool = (predicate, ...priorities) =>
    priorities.flatMap((p) =>
      topics.filter((t) => t.priority === p && predicate(t) && !used.has(t.id))
    );

  const tryTake = (topic, duration) => {
    if (used.has(topic.id) || duration > remaining) return false;
    used.add(topic.id);
    picked.push({ topic, durationMin: duration });
    remaining -= duration;
    return true;
  };

  const takeFrom = (candidates, duration, limit = Infinity) => {
    let taken = 0;
    for (const topic of candidates) {
      if (taken >= limit) break;
      if (tryTake(topic, duration)) taken += 1;
    }
  };

  // Минимальное наполнение дня: 2 темы приоритета A + 2 из остальных групп.
  takeFrom(pool(isActive, 'A'), DUR_PRIORITY_A_MIN, 2);
  takeFrom(pool(isActive, 'B', 'C'), DUR_OTHER_MIN, 2);

  // Основной добор: сначала остальные A «В процессе», затем B и C.
  takeFrom(pool(isActive, 'A'), DUR_PRIORITY_A_MIN);
  takeFrom(pool(isActive, 'B', 'C'), DUR_OTHER_MIN);

  // «В процессе» не хватило — добираем из «Не начат» в порядке A → B → C.
  takeFrom(pool(isFresh, 'A'), DUR_PRIORITY_A_MIN);
  takeFrom(pool(isFresh, 'B', 'C'), DUR_OTHER_MIN);

  return picked;
}

// --- Генерация плана дня ------------------------------------------------------

/**
 * Собирает план дня из состояния приложения.
 *
 * Особые случаи:
 *  - Повторная генерация в течение того же дня: завершённые и начатые
 *    занятия сохраняются на своих местах (завершённые «не трогаем» по ТЗ,
 *    у начатых сохраняется время старта). Незакрытые плановые слоты
 *    перевыбираются заново по общим правилам.
 *  - Первый запуск нового дня: все незакрытые занятия старого плана
 *    становятся переносами — встают в начало очереди с бейджем
 *    «Перенесено с DD.MM».
 *  - Тема удалена или переведена в «Завершён» — её незакрытые занятия
 *    не переносятся (изучать завершённое не нужно).
 *
 * Возвращает объект schedule для хранения в state.schedule.
 */
export function generatePlan(state, now = new Date()) {
  const today = todayKey(now);
  const prev = state.schedule || null;
  const topics = state.topics || [];

  const keptSlots = [];    // завершённые/начатые занятия текущего дня — не трогаем
  const carriedSlots = []; // незакрытые занятия прошлых дней — переносы

  if (prev) {
    for (const slot of prev.slots) {
      const topic = topics.find((t) => t.id === slot.topicId);
      if (prev.date === today) {
        // Перегенерация в течение дня: сохраняем только завершённые и
        // начатые занятия. Плановые слоты перевыбираются по общим правилам.
        if (slot.status === 'done' || slot.status === 'active') {
          keptSlots.push({ ...slot });
        }
      } else if (topic && topic.status !== 'done' && slot.status !== 'done') {
        // Занятие прошлого (или более старого) дня не закрыто — перенос.
        // Сохраняем статус 'active' и время старта, если занятие уже шло.
        carriedSlots.push({
          ...slot,
          status: slot.status === 'active' ? 'active' : 'planned',
        });
      }
    }
  }

  // Переносы упорядочиваем по дате первого планирования, старые первыми.
  carriedSlots.sort((a, b) =>
    `${a.originalDate} ${a.originalStart}`.localeCompare(`${b.originalDate} ${b.originalStart}`)
  );

  const sumDuration = (list) => list.reduce((acc, s) => acc + s.durationMin, 0);
  const keptDuration = sumDuration(keptSlots);
  const carriedDuration = sumDuration(carriedSlots);

  // Бюджет дня уменьшается на всё, что уже есть в плане (сохранённые + переносы).
  const budget = Math.max(0, DAY_BUDGET_MIN - keptDuration - carriedDuration);

  // Одна тема не может занимать два слота в одном дне.
  const excluded = new Set([
    ...keptSlots.map((s) => s.topicId),
    ...carriedSlots.map((s) => s.topicId),
  ]);

  const selection =
    budget >= DUR_OTHER_MIN ? selectTopics(topics, budget, excluded) : [];

  const slots = [];
  let cursor = DAY_START_MIN;

  // Сохранённые занятия остаются на прежних временах (по возрастанию начала),
  // новые блоки планируются после последнего сохранённого.
  const keptSorted = keptSlots.slice().sort((a, b) => a.start - b.start);
  for (const kept of keptSorted) {
    slots.push({ ...kept });
    cursor = Math.max(cursor, slotEndMin(kept));
  }

  const makeSlotId = () =>
    `slot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  // Очередь плана: переносы → темы A → остальные группы. Состав уже отобран
  // правилом «минимум 2 A + 2 B/C», а в сетке времени темы A ставим первыми,
  // чтобы приоритет A занимал утренние слоты (ТЗ, раздел 3).
  const selectedA = selection.filter((s) => s.topic.priority === 'A');
  const selectedRest = selection.filter((s) => s.topic.priority !== 'A');

  for (const item of [...carriedSlots, ...selectedA, ...selectedRest]) {
    const start = cursor;
    // Перенос — это готовый слот (есть originalDate); элемент отбора —
    // просто { topic, durationMin } без даты.
    const isCarried = Boolean(item.originalDate);

    if (isCarried) {
      // Перенос: сохраняет длительность, свой id (связь с журналом) и бейдж
      // «Перенесено с DD.MM» (originalDate != сегодняшней даты).
      const src = item;
      slots.push({
        id: src.id,
        topicId: src.topicId,
        topicTitle: src.topicTitle,
        start,
        durationMin: src.durationMin,
        status: src.status,
        originalDate: src.originalDate,
        originalStart: src.originalStart,
        startedAt: src.startedAt || null,
        completedAt: null,
      });
    } else {
      const topic = item.topic;
      slots.push({
        id: makeSlotId(),
        topicId: topic.id,
        topicTitle: topic.title, // снимок названия: тема может быть переименована или удалена позже
        start,
        durationMin: item.durationMin,
        status: 'planned',
        originalDate: today,
        originalStart: start,
        startedAt: null,
        completedAt: null,
      });
    }
    cursor = nextSlotStart(slotEndMin(slots[slots.length - 1]));
  }

  // Признак «мало тем»: план не дотянули до минимального наполнения И в
  // библиотеке почти нечего добавить (мало тем не в статусе «Завершён»).
  // Если план короткий только из-за нехватки времени в дне — это не «мало тем».
  const availableTopics = new Set(
    topics.filter((t) => t.status !== 'done').map((t) => t.id)
  );
  const notice = slots.length < MIN_PLAN_SLOTS && availableTopics.size < MIN_PLAN_SLOTS;

  return {
    date: today,
    generatedAt: now.toISOString(),
    notice,
    slots,
  };
}
