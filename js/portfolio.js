/**
 * Портфолио навыков: агрегация данных дневника, граф на Cytoscape.js
 * и генерация PORTFOLIO.md для GitHub.
 *
 * Чистые функции (сводка, элементы графа, markdown) отделены от DOM —
 * их можно проверить автотестами в Node без браузера.
 *
 * Cytoscape.js — единственная внешняя зависимость, подключается через CDN
 * по явному согласованию в ТЗ (TASKS-2, разделы 3 и 6). Загрузка ленивая:
 * скрипт CDN запрашивается только при первом открытии вкладки, поэтому
 * недоступность сети не мешает остальным разделам приложения.
 */

import {
  SKILL_GROUPS,
  SKILL_GROUP_COLORS,
  computeSkillCounts,
  hashtagOf,
} from './skills.js';
import { formatDateFull, todayKey } from './scheduler.js';

// --- Агрегация (чистые функции) -------------------------------------------------

/**
 * Сводка портфолио: список навыков по убыванию числа записей с ДОЛЕЙ
 * каждого навыка в процентах от общего числа упоминаний (для гистограммы)
 * и топ-5 для PORTFOLIO.md.
 */
export function buildPortfolioSummary(skills, entries, links) {
  const counts = {};
  for (const entry of entries || []) {
    for (const tag of new Set(entry.tags || [])) {
      counts[tag] = (counts[tag] || 0) + 1;
    }
  }
  const linkEntries = Object.entries(links || {});
  const totalMentions = Object.values(counts).reduce((acc, n) => acc + n, 0);

  const describeSkill = (id, count) => {
    // Основные связи навыка — пары, где он участвует, по убыванию веса.
    const ownLinks = linkEntries
      .filter(([key]) => key.split('|').includes(id))
      .map(([key, weight]) => {
        const [a, b] = key.split('|');
        return { other: a === id ? b : a, weight };
      })
      .sort((x, y) => y.weight - x.weight)
      .slice(0, 3);
    const skill = skills[id] || { icon: '🧩', group: 'tools' };
    return {
      id,
      count,
      // Доля навыка от общего числа упоминаний, целые проценты.
      share: totalMentions ? Math.round((count / totalMentions) * 100) : 0,
      // Человекочитаемое название — для подписей и тултипов.
      name: skill.name || id,
      icon: skill.icon,
      group: skill.group,
      links: ownLinks,
    };
  };

  const all = Object.entries(counts)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([id, count]) => describeSkill(id, count));

  return {
    skillsCount: Object.keys(counts).length,
    entriesCount: (entries || []).length,
    linksCount: linkEntries.length,
    all,
    top5: all.slice(0, 5),
  };
}

/**
 * Разбивка упоминаний по группам уровня 1 (math, ml, data, tools, ai, eng):
 * доля группы от общего числа упоминаний и доли тем внутри группы
 * (сумма по темам группы — 100%). Для мастер-детейл «Навыки по группам».
 */
export function buildGroupBreakdown(skills, entries) {
  const counts = computeSkillCounts(entries);
  const totalMentions = Object.values(counts).reduce((acc, n) => acc + n, 0);

  const byGroup = {};
  for (const [id, count] of Object.entries(counts)) {
    const skill = skills[id] || { icon: '🧩', group: 'tools', name: id };
    const group = SKILL_GROUPS[skill.group] ? skill.group : 'tools';
    (byGroup[group] ||= []).push({
      id,
      count,
      name: skill.name || id,
      icon: skill.icon,
    });
  }

  return Object.entries(byGroup)
    .map(([group, items]) => {
      const groupSum = items.reduce((acc, s) => acc + s.count, 0);
      return {
        group,
        label: SKILL_GROUPS[group] || group,
        color: SKILL_GROUP_COLORS[group],
        count: groupSum,
        // Доля группы от общего числа упоминаний, целые проценты.
        share: totalMentions ? Math.round((groupSum / totalMentions) * 100) : 0,
        // Темы внутри группы: доля каждой от суммы группы (сумма — 100%).
        skills: items
          .map((s) => ({ ...s, share: Math.round((s.count / groupSum) * 100) }))
          .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
      };
    })
    .sort((a, b) => b.count - a.count || a.group.localeCompare(b.group));
}

/**
 * Элементы графа для Cytoscape: узлы — навыки, рёбра — совместные упоминания.
 * Размер узла растёт с числом записей, толщина и непрозрачность ребра —
 * с весом связи (TASKS-2, раздел 3).
 */
export function buildGraphElements(skills, links, counts) {
  const nodes = Object.keys(counts).map((id) => {
    const skill = skills[id] || { icon: '🧩', group: 'tools' };
    const count = counts[id];
    return {
      data: {
        id,
        // Подпись узла: иконка из словаря + название навыка.
        label: `${skill.icon} ${id}`,
        group: skill.group,
        color: SKILL_GROUP_COLORS[skill.group] || SKILL_GROUP_COLORS.tools,
        // Размер: от 26 px при одной записи до 72 px при 10+ записях.
        size: Math.min(26 + count * 6, 72),
        count,
      },
    };
  });

  const edges = Object.entries(links || {}).map(([key, weight]) => {
    const [source, target] = key.split('|');
    return {
      data: {
        id: key,
        source,
        target,
        weight,
        // Толщина: 1.5 px за первое совместное упоминание, далее +1.5 px.
        width: 1.5 + Math.min(weight, 10) * 1.5,
        opacity: Math.min(0.35 + weight * 0.12, 1),
      },
    };
  });

  return { nodes, edges };
}

/**
 * PORTFOLIO.md — валидный GitHub Markdown: заголовок и дата, сводка,
 * таблица навыков с основными связями, раздел связей и последние 10 записей.
 */
export function buildPortfolioMarkdown({ skills, entries, links, generatedAt }) {
  // generatedAt — Date; для отображения нужна строка 'YYYY-MM-DD'.
  const dateKey = generatedAt instanceof Date ? todayKey(generatedAt) : String(generatedAt || '');
  const summary = buildPortfolioSummary(skills, entries, links);

  // В markdown-таблице вертикальная черта в тексте разорвала бы колонку.
  const escapeCell = (s) => String(s).replaceAll('|', '\\|').replaceAll('\n', ' ');

  const lines = [];
  lines.push('# Портфолио навыков', '');
  lines.push(`*Дата генерации: ${formatDateFull(dateKey)}*`, '');
  lines.push('## Сводка', '');
  lines.push(`- Навыков: ${summary.skillsCount}`);
  lines.push(`- Записей дневника: ${summary.entriesCount}`);
  lines.push(`- Связей навыков: ${summary.linksCount}`, '');
  lines.push('## Навыки', '');
  lines.push('| Навык | Группа | Упоминаний | Основные связи |');
  lines.push('|---|---|---|---|');
  for (const item of summary.top5) {
    const groupLabel = SKILL_GROUPS[item.group] || SKILL_GROUPS.tools;
    const linksText =
      item.links.map((l) => `${l.other} (${l.weight})`).join(', ') || '—';
    lines.push(
      `| ${item.icon} ${escapeCell(item.name)} | ${escapeCell(groupLabel)} | ${item.count} | ${escapeCell(linksText)} |`
    );
  }
  lines.push('');
  lines.push('## Связи навыков', '');
  const sortedLinks = Object.entries(links || {}).sort((a, b) => b[1] - a[1]);
  if (sortedLinks.length === 0) {
    lines.push('Связей пока нет — подтвердите два и более навыков в одной записи.', '');
  } else {
    for (const [key, weight] of sortedLinks) {
      const [a, b] = key.split('|');
      lines.push(`- ${a} — ${b}: ${weight} совместных упоминания`);
    }
    lines.push('');
  }
  lines.push('## Последние записи дневника', '');
  const lastEntries = (entries || [])
    .slice()
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, 10);
  if (lastEntries.length === 0) {
    lines.push('Записей пока нет.');
  } else {
    for (const entry of lastEntries) {
      // Теги в едином хештег-стиле: последний сегмент таксономии.
      const tags = (entry.tags || []).map((t) => `#${hashtagOf(t)}`).join(' ');
      lines.push(`**${formatDateFull(entry.date)}**${tags ? ` — ${tags}` : ''}`);
      lines.push(`> ${escapeCell(entry.text)}`, '');
    }
  }
  return lines.join('\n');
}

// --- Граф на Cytoscape.js (DOM) --------------------------------------------------

const CYTOSCAPE_CDN = 'https://unpkg.com/cytoscape@3/dist/cytoscape.min.js';

/**
 * Ленивая загрузка Cytoscape.js с CDN: скрипт добавляется на страницу
 * один раз, промис разрешается при успешной загрузке и отклоняется при
 * ошибке сети или таймауте — вкладка «Портфолио» в этом случае показывает
 * сообщение об ошибке, а остальное приложение продолжает работать.
 */
export function loadCytoscape(timeoutMs = 15000) {
  if (window.cytoscape) return Promise.resolve(window.cytoscape);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = CYTOSCAPE_CDN;
    script.async = true;
    const timer = setTimeout(() => {
      script.remove();
      reject(new Error('CDN не отвечает (таймаут)'));
    }, timeoutMs);
    script.onload = () => {
      clearTimeout(timer);
      window.cytoscape ? resolve(window.cytoscape) : reject(new Error('Библиотека не инициализировалась'));
    };
    script.onerror = () => {
      clearTimeout(timer);
      script.remove();
      reject(new Error('Не удалось загрузить Cytoscape.js с CDN'));
    };
    document.head.appendChild(script);
  });
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * Построить граф навыков в контейнере. Возвращает объект с инстансом cytoscape
 * и функцией очистки, чтобы вызывающий код мог уничтожить его при перерисовке
 * вкладки. Тултип по наведению показывает название, число записей и связи узла.
 */
export function renderSkillGraph(container, { nodes, edges }, skills) {
  // Вес рёбер по ключу связи — для тултипа узла.
  const currentLinks = Object.fromEntries(
    edges.map((e) => [e.data.id, e.data.weight])
  );

  // Цвета подписей и рамок берём из CSS-переменных темы, чтобы граф читался
  // и в светлой, и в тёмной теме (перерисовка происходит при открытии вкладки).
  const rootStyle = getComputedStyle(document.documentElement);
  const labelColor = rootStyle.getPropertyValue('--text').trim() || '#1f2430';
  const borderColor = rootStyle.getPropertyValue('--surface').trim() || '#ffffff';

  const cy = window.cytoscape({
    container,
    elements: [...nodes, ...edges],
    layout: { name: 'cose', animate: false, padding: 24 },
    minZoom: 0.4,
    maxZoom: 2,
    style: [
      {
        selector: 'node',
        style: {
          label: 'data(label)',
          width: 'data(size)',
          height: 'data(size)',
          'background-color': 'data(color)',
          'font-size': 12,
          color: labelColor,
          'text-valign': 'bottom',
          'text-margin-y': 6,
          'border-width': 2,
          'border-color': borderColor,
        },
      },
      {
        selector: 'edge',
        style: {
          width: 'data(width)',
          'line-color': '#8ea0b5',
          opacity: 'data(opacity)',
          'curve-style': 'bezier',
        },
      },
    ],
  });

  // Тултип: один общий div внутри контейнера графа.
  const tooltip = document.createElement('div');
  tooltip.className = 'graph-tooltip';
  tooltip.hidden = true;
  container.style.position = container.style.position || 'relative';
  container.appendChild(tooltip);

  cy.on('mouseover', 'node', (event) => {
    const node = event.target;
    const id = node.id();
    const ownLinks = Object.entries(currentLinks)
      .filter(([key]) => key.split('|').includes(id))
      .map(([key, weight]) => {
        const [a, b] = key.split('|');
        return `${a === id ? b : a} (${weight})`;
      });
    tooltip.innerHTML = `
      <strong>${escapeHtml(node.data('label'))}</strong><br>
      Группа: ${SKILL_GROUPS[node.data('group')] || SKILL_GROUPS.tools}<br>
      Записей: ${node.data('count')}<br>
      Связи: ${ownLinks.length ? ownLinks.join(', ') : '—'}
    `;
    tooltip.hidden = false;
    moveTooltip(event);
  });
  cy.on('mousemove', 'node', (event) => moveTooltip(event));
  cy.on('mouseout', 'node', () => {
    tooltip.hidden = true;
  });

  function moveTooltip(event) {
    // Координаты курсора есть только у событий от реального ввода; у
    // программно вызванных (тесты) original может отсутствовать — тогда
    // тултип просто не двигается, без исключений в консоли.
    const original = event.original;
    if (!original || original.clientX == null) return;
    const rect = container.getBoundingClientRect();
    tooltip.style.left = `${original.clientX - rect.left + 14}px`;
    tooltip.style.top = `${original.clientY - rect.top + 14}px`;
  }

  // Отладочный доступ к инстансу графа — используется приёмочными тестами.
  container.__cy = cy;

  return { cy, destroy: () => { cy.destroy(); tooltip.remove(); } };
}

/**
 * Элементы ER-диаграммы группы: блок группы сверху, ниже — блоки тем
 * группы с их долями в упоминаниях группы, соединённые линиями
 * (без стрелок). Русские названия внутри блоков.
 */
export function buildGroupDiagramElements(groupInfo) {
  const nodes = [
    {
      data: {
        id: '__group',
        label: groupInfo.label,
        color: groupInfo.color,
        kind: 'group',
      },
    },
    ...groupInfo.skills.map((s) => ({
      data: {
        id: s.id,
        // Внутри блока: иконка, русское название и доля темы в группе.
        label: `${s.icon ? `${s.icon} ` : ''}${s.name}\n${s.share}%`,
        color: groupInfo.color,
        kind: 'topic',
      },
    })),
  ];
  const edges = groupInfo.skills.map((s) => ({
    data: { id: `edge-${s.id}`, source: '__group', target: s.id },
  }));
  return { nodes, edges };
}

/**
 * Диаграмма в ER-стиле для выбранной группы: приглушённая палитра,
 * round-rectangle, подписи внутри узлов, линии без стрелок.
 */
export function renderGroupDiagram(container, { nodes, edges }) {
  // Диаграмма строится только после ленивой загрузки библиотеки; если она
  // не готова (CDN недоступен) — тихо выходим, вызывающий код уже показал
  // гистограмму и предупреждение.
  if (typeof window.cytoscape !== 'function') return null;
  const rootStyle = getComputedStyle(document.documentElement);
  const labelColor = rootStyle.getPropertyValue('--text').trim() || '#1f2430';
  const borderColor = rootStyle.getPropertyValue('--surface').trim() || '#ffffff';
  const lineColor = rootStyle.getPropertyValue('--text-muted').trim() || '#8ea0b5';

  const cy = window.cytoscape({
    container,
    elements: [...nodes, ...edges],
    layout: { name: 'cose', animate: false, padding: 30 },
    minZoom: 0.4,
    maxZoom: 1.6,
    style: [
      {
        selector: 'node',
        style: {
          shape: 'round-rectangle',
          label: 'data(label)',
          'background-color': 'data(color)',
          'font-size': 13,
          color: '#ffffff',
          'text-valign': 'center',
          'text-halign': 'center',
          'text-wrap': 'wrap',
          'text-max-width': 150,
          'border-width': 2,
          'border-color': borderColor,
          // Размер узла — по содержимому (padding), «height: label» устарело.
          padding: '16px',
        },
      },
      {
        selector: 'node[kind = "group"]',
        style: {
          'font-weight': 700,
        },
      },
      {
        selector: 'edge',
        style: {
          width: 2,
          'line-color': lineColor,
          'curve-style': 'bezier',
          // Линии без стрелок — соединения «группа → тема».
          'target-arrow-shape': 'none',
        },
      },
    ],
  });

  // Отладочный доступ к инстансу диаграммы — для приёмочных тестов.
  container.__cy = cy;

  return { cy, destroy: () => cy.destroy() };
}
