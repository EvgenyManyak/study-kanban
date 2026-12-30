/**
 * Словарь навыков и разбор тегов дневника.
 *
 * Принцип «человек-в-цикле»: система только ПРЕДЛАГАЕТ навыки, найденные
 * в тексте записи по словарю (data/skills.json + пользовательские навыки).
 * Тег становится тегом записи лишь после явного подтверждения кликом —
 * автодобавление запрещено (см. TASKS-2, раздел 2).
 *
 * Навык определяется по ПОЛЮ triggers (ключевые слова и фразы темы, включая
 * синонимы и словоформы) плюс по названию и синонимам — матчинг идёт по
 * всему тексту записи без учёта регистра, с минимальной нормализацией
 * русских слов (обрезка окончаний / поиск по корню).
 *
 * Модуль чистый: без DOM и localStorage, поэтому разбор текста, слияние
 * словарей и агрегации проверяются автотестами в Node.
 */

/**
 * Группы навыков уровня 1 (улучшение «мастер-детейл») — русские подписи
 * для списка групп и диаграмм.
 */
export const SKILL_GROUPS = {
  math: 'Математика',
  ml: 'Машинное обучение',
  data: 'Данные и аналитика',
  tools: 'Инструменты',
  ai: 'AI-инструменты',
  eng: 'Инженерия',
};

/** Приглушённая палитра групп — единая для графов светлой и тёмной темы. */
export const SKILL_GROUP_COLORS = {
  math: '#6c8cff',
  ml: '#e8a13c',
  data: '#56b38c',
  tools: '#9b8ce0',
  ai: '#e08a8a',
  eng: '#8a9fb5',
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

// --- Нормализация и матчинг ---------------------------------------------------

/**
 * Минимальная нормализация русского слова: срезаем частые окончания
 * (самые длинные — первыми), чтобы «производные», «производная» и
 * «производную» сводились к одному корню. Короткие слова (≤ 3 символов)
 * не трогаем: «py», «sql», «ml» должны матчиться только целиком.
 */
const RU_ENDINGS = [
  'иями', 'ями', 'ами', 'иях', 'ях', 'ах', 'ов', 'ев', 'ей',
  'ой', 'ый', 'ий', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ому', 'ему',
  'ыми', 'ими', 'ую', 'ою', 'ью', 'ом', 'ем', 'ек', 'ок', 'ик',
  'у', 'ю', 'а', 'я', 'о', 'е', 'ы', 'и', 'й', 'ь',
];

export function stemRu(word) {
  const w = String(word || '');
  if (w.length <= 3) return w;
  for (const ending of RU_ENDINGS) {
    if (w.length - ending.length >= 3 && w.endsWith(ending)) {
      return w.slice(0, -ending.length);
    }
  }
  return w;
}

/** Корни слов текста/кандидата (для сводимости словоформ). */
function stemsOf(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map(stemRu);
}

/**
 * Точное вхождение фразы/слова с границами: символы вокруг вхождения —
 * не буквы (\\p{L}), иначе «sql» внутри «sqlalchemy» давало бы ложное
 * срабатывание. \\b не используется — в JS он не работает для кириллицы.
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

/** Вхождение кандидата в текст целой фразой/словом с границами. */
function containsWord(lowerText, needle) {
  return Boolean(needle) && exactContains(lowerText, String(needle).toLowerCase());
}

/**
 * Совместимость по корню: либо корни равны (любая длина — так «py»
 * матчится целиком), либо один корень — префикс другого и короткий кусок
 * не короче 4 символов (так «производн» матчится с «производных», а
 * «sql» не расползается на «sqlalchemy», и «матанализ» не матчится
 * с «математический»).
 */
function rootsCompatible(a, b) {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short);
}

/**
 * Совпадение кандидата (слово или фраза) с текстом: точное вхождение фразы
 * с границами ИЛИ каждый корень слов кандидата найтись среди корней текста.
 * Для фраз порядок слов не важен — важно наличие всех ключевых слов темы.
 */
function candidateMatches(candidate, textStems, lowerText) {
  if (containsWord(lowerText, candidate)) return true;
  const words = String(candidate || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.length === 0) return false;
  return words
    .map(stemRu)
    .every((root) => textStems.some((t) => rootsCompatible(t, root)));
}

/**
 * Разбор текста записи: какие навыки словаря в нём встречаются.
 * Кандидаты навыка — название, синонимы и триггеры (ключевые слова темы).
 * Возвращает массив идентификаторов без дубликатов, в порядке словаря
 * (стабильно для интерфейса).
 */
export function findSkillsInText(text, skills) {
  const lower = String(text || '').toLowerCase();
  const textStems = stemsOf(text);
  const found = [];
  for (const [id, skill] of Object.entries(skills)) {
    const candidates = [
      skill?.name,
      ...(skill?.synonyms || []),
      ...(skill?.triggers || []),
    ].filter(Boolean);
    if (candidates.length === 0) continue;
    const unique = [...new Set(candidates.map((c) => String(c).toLowerCase()))];
    if (unique.some((c) => candidateMatches(c, textStems, lower))) {
      found.push(id);
    }
  }
  return found;
}

// --- Агрегации -----------------------------------------------------------------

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
 * Хештег навыка: последний сегмент таксономии (math.multivariate.gradient
 * → #gradient), для плоских id — сам id (math_analiz → #math_analiz).
 * Единый стиль для карточки записи, CSV и PORTFOLIO.md.
 */
export function hashtagOf(id) {
  return String(id || '').split('.').pop();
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
    .replace(/[\s_.]+/g, '-')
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
 * распознаются по id, названию или любому синониму/триггеру без учёта
 * регистра. Возвращает готовое содержимое файла (merged) и список
 * пропущенных дубликатов из localStorage (skippedIds) — их после слияния
 * можно безопасно очистить.
 */
export function mergeSkillDictionary(base, custom) {
  const merged = { ...base };
  const skippedIds = [];

  // Индекс занятых имён: id, названия, синонимы и триггеры базовых навыков.
  const known = new Set();
  const collect = (id, skill) => {
    known.add(String(id).toLowerCase());
    if (skill?.name) known.add(String(skill.name).toLowerCase());
    [...(skill?.synonyms || []), ...(skill?.triggers || [])]
      .forEach((s) => known.add(String(s).toLowerCase()));
  };
  for (const [id, skill] of Object.entries(base || {})) collect(id, skill);

  for (const [id, skill] of Object.entries(custom || {})) {
    const keys = [id, skill?.name, ...(skill?.synonyms || []), ...(skill?.triggers || [])]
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
