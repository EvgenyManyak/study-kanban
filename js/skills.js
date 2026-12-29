/**
 * Словарь навыков и разбор тегов дневника.
 *
 * Принцип «человек-в-цикле»: система только ПРЕДЛАГАЕТ навыки, найденные
 * в тексте записи по словарю (data/skills.json + пользовательские навыки).
 * Тег становится тегом записи лишь после явного подтверждения кликом —
 * автодобавление запрещено (см. TASKS-2, раздел 2).
 *
 * Модуль чистый: без DOM и localStorage, поэтому разбор текста и агрегация
 * связей проверяются автотестами в Node.
 */

/** Группы навыков (TASKS-2, раздел 2) — подписи для интерфейса. */
export const SKILL_GROUPS = {
  languages: 'Языки и библиотеки',
  ml: 'Machine Learning',
  bi: 'BI и визуализация',
  databases: 'Базы данных',
  math: 'Математика и статистика',
  other: 'Другое',
};

/** Цвета групп для графа портфолио — едины для светлой и тёмной темы. */
export const SKILL_GROUP_COLORS = {
  languages: '#4f8ef7',
  ml: '#e8710a',
  bi: '#2e9e5b',
  databases: '#8e6bd6',
  math: '#d64545',
  other: '#667085',
};

/**
 * Загрузить базовый словарь из data/skills.json.
 * При недоступности файла приложение продолжает работать: просто не будет
 * предложений тегов от базового словаря (пользовательские навыки сохраняются).
 */
export async function loadBaseSkills() {
  try {
    const resp = await fetch('./data/skills.json');
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  } catch (err) {
    console.error('Не удалось загрузить data/skills.json:', err);
    return {};
  }
}

/**
 * Полный словарь = базовый (data/skills.json) + пользовательские навыки,
 * добавленные из интерфейса и хранящиеся в localStorage (state.skills).
 * localStorage — надстройка поверх файла: конфликты по id разрешаются
 * в пользу localStorage.
 */
export function mergeSkills(base, custom) {
  return { ...base, ...custom };
}

/**
 * Сопоставление словарного кандидата с текстом записи.
 *
 * Стандартный \\b тут не подходит: в JS регулярках \\b опирается на ASCII,
 * и для кириллицы граница слова не срабатывает. Поэтому проверяем границы
 * вручную и применяем два механизма:
 *
 * 1. Точное вхождение кандидата (в том числе многословного, например
 *    «машинное обучение» или «abc-анализ») с не-буквенными символами
 *    по краям — проверка через Unicode-класс букв \\p{L}. Сравнение
 *    регистронезависимое: текст и кандидаты приводятся к нижнему регистру.
 * 2. Фазз-префикс для русских словоформ по последнему слову кандидата:
 *    «статистика»→«статистику», «гипотезы»→«гипотеза», «матанализ»→«матанализу».
 *    Слово текста и кандидат должны начинаться одинаково и расходиться
 *    не более чем на 2 символа (окончание). Фазз разрешён только хвостам
 *    длиной ≥ 4, чтобы короткие «py», «sql», «ml» не давали ложных
 *    срабатываний («sqlalchemy» для «sql»).
 */
function exactContains(lowerText, needle) {
  let pos = 0;
  const isLetter = (ch) => /\p{L}/u.test(ch);
  while ((pos = lowerText.indexOf(needle, pos)) !== -1) {
    const before = pos > 0 ? lowerText[pos - 1] : '';
    const after = pos + needle.length < lowerText.length ? lowerText[pos + needle.length] : '';
    if (!isLetter(before) && !isLetter(after)) return true;
    pos += 1;
  }
  return false;
}

function fuzzyPrefixMatches(word, candidate) {
  const shorter = Math.min(word.length, candidate.length);
  if (word.startsWith(candidate) && word.length === candidate.length) return true;
  let common = 0;
  while (common < shorter && word[common] === candidate[common]) common += 1;
  // Расхождение допускается только в окончании, но общее начало всегда
  // должно быть не короче 3 символов: иначе короткие слова текста («с», «и»)
  // дают ложные срабатывания на все кандидаты сразу.
  return common >= Math.max(3, shorter - 2);
}

function containsWord(lowerText, needle) {
  if (!needle) return false;
  // 1) Точное вхождение целым кандидатом (границы — не буквы).
  if (exactContains(lowerText, needle)) return true;
  // 2) Фазз-окончание: по последнему слову кандидата.
  const tail = needle.split(/[^\p{L}\p{N}]+/u).pop();
  if (tail && tail.length >= 4) {
    return lowerText
      .split(/[^\p{L}\p{N}]+/u)
      .some((word) => fuzzyPrefixMatches(word, tail));
  }
  return false;
}

/**
 * Разбор текста записи: какие навыки словаря в нём встречаются.
 * Кандидаты навыка — его идентификатор и синонимы; сравнение без учёта
 * регистра. Возвращает массив идентификаторов в порядке словаря
 * (стабильно для интерфейса).
 */
export function findSkillsInText(text, skills) {
  const lower = String(text || '').toLowerCase();
  const found = [];
  for (const [id, skill] of Object.entries(skills)) {
    const candidates = [id, ...(skill.synonyms || [])];
    if (candidates.some((c) => containsWord(lower, String(c).toLowerCase()))) {
      found.push(id);
    }
  }
  return found;
}

/**
 * Счётчики совместных упоминаний навыков (связи графа портфолио).
 *
 * Пересчитывается заново из всех записей дневника при каждом изменении —
 * это исключает расхождение счётчиков после редактирования или удаления
 * записи. Внутри одной записи теги дедуплицируются: одна запись усиливает
 * связь каждой пары ровно на 1 (TASKS-2, раздел 2).
 * Ключ связи — «a|b», идентификаторы в ключе отсортированы по алфавиту.
 */
export function computeSkillLinks(entries) {
  const links = {};
  for (const entry of entries || []) {
    const tags = [...new Set(entry.tags || [])].sort();
    for (let i = 0; i < tags.length; i++) {
      for (let j = i + 1; j < tags.length; j++) {
        const key = `${tags[i]}|${tags[j]}`;
        links[key] = (links[key] || 0) + 1;
      }
    }
  }
  return links;
}

/** Сколько записей дневника подтверждают каждый из навыков. */
export function computeSkillCounts(entries) {
  const counts = {};
  for (const entry of entries || []) {
    for (const tag of new Set(entry.tags || [])) {
      counts[tag] = (counts[tag] || 0) + 1;
    }
  }
  return counts;
}

/**
 * Транслитерация кириллицы в латиницу — для идентификаторов навыков.
 * Хештеги в дневнике строятся из id, поэтому id должен быть без пробелов
 * и кириллицы: «Математический анализ» → «matematicheskiy-analiz».
 */
const RU_TO_LAT = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh',
  щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

export function transliterate(str) {
  return String(str || '')
    .toLowerCase()
    .split('')
    .map((ch) => RU_TO_LAT[ch] ?? ch)
    .join('');
}

/**
 * Идентификатор нового навыка из названия: транслитерация в латиницу,
 * пробелы и подчёркивания → дефис, прочие символы отбрасываются.
 * Если такой id уже занят — добавляется суффикс.
 */
export function makeSkillId(name, existingIds) {
  const base = transliterate(name)
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'skill';
  let id = base;
  let n = 2;
  while (existingIds.has(id)) {
    id = `${base}-${n}`;
    n += 1;
  }
  return id;
}

/**
 * Слияние пользовательских навыков (localStorage) с содержимым файла
 * data/skills.json — для кнопки «Слить в словарь».
 *
 * Приоритет у файла: существующие записи не изменяются. Дубликаты
 * распознаются по id, названию или любому синониму без учёта регистра.
 * Возвращает готовое содержимое файла (merged) и список пропущенных
 * дубликатов из localStorage (skippedIds) — их после слияния можно
 * безопасно очистить.
 */
export function mergeSkillDictionary(base, custom) {
  const merged = { ...base };
  const skippedIds = [];

  // Индекс занятых имён: id, названия и синонимы базовых навыков.
  const known = new Set();
  const collect = (id, skill) => {
    known.add(String(id).toLowerCase());
    if (skill?.name) known.add(String(skill.name).toLowerCase());
    (skill?.synonyms || []).forEach((s) => known.add(String(s).toLowerCase()));
  };
  for (const [id, skill] of Object.entries(base || {})) collect(id, skill);

  for (const [id, skill] of Object.entries(custom || {})) {
    const keys = [id, skill?.name, ...(skill?.synonyms || [])]
      .filter(Boolean)
      .map((x) => String(x).toLowerCase());
    if (keys.some((k) => known.has(k))) {
      skippedIds.push(id);
      continue;
    }
    merged[id] = { ...skill };
    keys.forEach((k) => known.add(k));
  }

  return { merged, skippedIds };
}
