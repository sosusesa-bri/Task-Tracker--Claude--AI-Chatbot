/*
 * Donezo: a daily task tracker. No dependencies, no network requests.
 *
 *  1 Configuration    5 Queries (filter, sort, count)   9 Dialogs
 *  2 Dates            6 Rendering                      10 Navigation and theme
 *  3 Task model       7 Toast and notice               11 Start
 *  4 Storage          8 Task actions and menu
 *
 * Every change follows one path: action -> commit() -> save -> render.
 * User text reaches the page through textContent only.
 */
(() => {
  'use strict';

  /* 1 Configuration ======================================================= */

  const TASKS_KEY = 'donezo.tasks';
  const THEME_KEY = 'donezo.theme';
  const BACKUP_PREFIX = 'donezo.tasks.backup-';
  const SCHEMA_VERSION = 1;

  const TITLE_MAX = 120;
  const DESCRIPTION_MAX = 1000;
  const DATE_MIN = '2000-01-01';
  const DATE_MAX = '2100-12-31';

  const CATEGORIES = [
    'Personal',
    'Work',
    'Study',
    'Health',
    'Finance',
    'Shopping',
    'Entertainment',
    'Other'];
  const PRIORITY = {
    low: { label: 'Low', rank: 1 },
    medium: { label: 'Medium', rank: 2 },
    high: { label: 'High', rank: 3 },
  };

  const DATE_FILTERS = {
    all: 'All dates',
    today: 'Today',
    tomorrow: 'Tomorrow',
    week: 'This week',
    overdue: 'Overdue',
    none: 'No date',
    custom: 'Custom date',
  };

  const SORTS = {
    'completed-desc': 'Recently completed',
    'due-asc': 'Due date, earliest',
    'due-desc': 'Due date, latest',
    'priority-desc': 'Priority, highest',
    'priority-asc': 'Priority, lowest',
    'created-desc': 'Newest first',
    'created-asc': 'Oldest first',
    'az': 'Alphabetical (A-Z)',
    'za': 'Alphabetical (Z-A)',
  };

  // Each view lists only the filters that can change its result.
  const VIEWS = {
    all: { title: 'All tasks', dates: ['all', 'today', 'tomorrow', 'week', 'overdue', 'none', 'custom'] },
    today: { title: 'Today', dates: [] },
    upcoming: { title: 'Upcoming', dates: ['all', 'tomorrow', 'week', 'custom'] },
    completed: { title: 'Completed', dates: ['all', 'today', 'tomorrow', 'week', 'none', 'custom'] },
  };

  const NO_FILTERS = { search: '', status: 'all', date: 'all', customDate: '', category: 'all', priority: 'all' };

  const state = {
    tasks: [],
    view: 'all',
    filters: { ...NO_FILTERS },
    sort: 'due-asc',
    completedSort: 'completed-desc',
    today: '',
  };

  /* 2 Dates =============================================================== */
  // Due dates are local calendar days stored as YYYY-MM-DD. They are never
  // parsed or produced as UTC, which would shift the day in most time zones.
  // The format also sorts and compares correctly as plain text.

  const pad = (number, length = 2) => String(number).padStart(length, '0');

  const toDay = (date) => `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

  function fromDay(day) {
    const [year, month, date] = day.split('-').map(Number);
    return new Date(year, month - 1, date);
  }

  function addDays(day, amount) {
    const date = fromDay(day);
    date.setDate(date.getDate() + amount);
    return toDay(date);
  }

  function isValidDay(value) {
    return typeof value === 'string'
      && /^\d{4}-\d{2}-\d{2}$/.test(value)
      && value >= DATE_MIN && value <= DATE_MAX
      && toDay(fromDay(value)) === value; // rejects days such as 30 February
  }

  /** Monday to Sunday of the week that contains the given day. */
  function weekOf(day) {
    const daysSinceMonday = (fromDay(day).getDay() + 6) % 7;
    const start = addDays(day, -daysSinceMonday);
    return { start, end: addDays(start, 6) };
  }

  const shortDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
  const shortDateYear = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const longDate = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });

  function dayLabel(day) {
    if (day === state.today) return 'Today';
    if (day === addDays(state.today, 1)) return 'Tomorrow';
    if (day === addDays(state.today, -1)) return 'Yesterday';
    return numericLabel(day);
  }

  function numericLabel(day) {
    const sameYear = day.slice(0, 4) === state.today.slice(0, 4);
    return (sameYear ? shortDate : shortDateYear).format(fromDay(day));
  }

  /* 3 Task model ========================================================== */

  function createId() {
    if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  const cleanTitle = (value) => value.replace(/\s+/g, ' ').trim();

  /** Checks form values. Returns { values, errors }; errors is empty when valid. */
  function validateTask(input) {
    const values = { ...input, title: cleanTitle(input.title), description: input.description.trim() };
    const errors = {};
    if (!values.title) errors.title = 'Enter a title.';
    else if (values.title.length > TITLE_MAX) errors.title = `Use ${TITLE_MAX} characters or fewer.`;
    if (values.description.length > DESCRIPTION_MAX) errors.description = `Use ${DESCRIPTION_MAX} characters or fewer.`;
    if (input.incompleteDate) errors.due = 'Enter a complete date, or clear it.';
    else if (values.dueDate && !isValidDay(values.dueDate)) errors.due = 'Enter a date between 2000 and 2100.';
    if (!CATEGORIES.includes(values.category)) values.category = 'Other';
    if (!Object.hasOwn(PRIORITY, values.priority)) values.priority = 'medium';
    return { values, errors };
  }

  /**
   * Rebuilds a task from stored data, which may have been altered outside the
   * app. Returns null when there is no usable title. `repaired` is true when
   * anything had to be changed.
   */
  function restoreTask(raw, usedIds) {
    if (!raw || typeof raw !== 'object' || typeof raw.title !== 'string') return null;
    const title = cleanTitle(raw.title).slice(0, TITLE_MAX);
    if (!title) return null;

    const isTime = (value) => Number.isFinite(value) && value > 0;
    const completed = raw.completed === true;
    const createdAt = isTime(raw.createdAt) ? raw.createdAt : Date.now();
    const updatedAt = isTime(raw.updatedAt) ? raw.updatedAt : createdAt;
    const task = {
      id: typeof raw.id === 'string' && raw.id && !usedIds.has(raw.id) ? raw.id : createId(),
      title,
      description: typeof raw.description === 'string' ? raw.description.slice(0, DESCRIPTION_MAX) : '',
      dueDate: isValidDay(raw.dueDate) ? raw.dueDate : null,
      category: CATEGORIES.includes(raw.category) ? raw.category : 'Other',
      priority: Object.hasOwn(PRIORITY, raw.priority) ? raw.priority : 'medium',
      completed,
      createdAt,
      updatedAt,
      completedAt: completed ? (isTime(raw.completedAt) ? raw.completedAt : updatedAt) : null,
    };
    usedIds.add(task.id);
    const repaired = Object.keys(task).some((key) => task[key] !== raw[key]);
    return { task, repaired };
  }

  const isOverdue = (task) => !task.completed && task.dueDate !== null && task.dueDate < state.today;

  /* 4 Storage ============================================================= */

  // When false, the stored value could not be backed up, so it must not be
  // overwritten. The app then works in memory only.
  let mayOverwrite = true;
  let hasUnsavedChanges = false;

  /**
   * Reads saved tasks. If anything is unreadable or had to be repaired, the
   * original text is copied to a backup key before the app can overwrite it.
   */
  function readTasks() {
    let raw;
    try {
      raw = localStorage.getItem(TASKS_KEY);
    } catch {
      return { status: 'unavailable', tasks: [] };
    }
    if (raw === null) return { status: 'ok', tasks: [] };

    let data = null;
    try { data = JSON.parse(raw); } catch { /* handled as unreadable below */ }

    const readable = data !== null && data.version === SCHEMA_VERSION && Array.isArray(data.tasks);
    const usedIds = new Set();
    const restored = readable ? data.tasks.map((item) => restoreTask(item, usedIds)) : [];
    const tasks = restored.filter(Boolean).map((item) => item.task);
    if (readable && restored.every((item) => item && !item.repaired)) return { status: 'ok', tasks };

    const backupKey = BACKUP_PREFIX + Date.now();
    try {
      localStorage.setItem(backupKey, raw);
    } catch {
      return { status: 'locked', tasks };
    }
    return { status: readable ? 'repaired' : 'unreadable', tasks, backupKey, lost: restored.length - tasks.length };
  }

  function saveTasks() {
    if (!mayOverwrite) {
      hasUnsavedChanges = true;
      return;
    }
    try {
      localStorage.setItem(TASKS_KEY, JSON.stringify({ version: SCHEMA_VERSION, tasks: state.tasks }));
      if (hasUnsavedChanges) hideNotice();
      hasUnsavedChanges = false;
    } catch {
      hasUnsavedChanges = true;
      showNotice('Changes aren’t being saved because browser storage is full or turned off. '
        + 'Keep this tab open, then free up space or allow storage. Donezo tries again with your next change.', false);
    }
  }

  function loadTasks() {
    const result = readTasks();
    state.tasks = result.tasks;
    reportLoad(result);
  }

  function reportLoad(result) {
    if (result.status === 'unavailable') {
      showNotice('Browser storage is turned off, so tasks will be lost when you close this tab. '
        + 'Allow storage for this page to keep them.', false);
    } else if (result.status === 'locked') {
      mayOverwrite = false;
      showNotice('Some saved data is damaged and there’s no space to back it up. '
        + 'It has been left untouched, so changes in this tab won’t be saved. Free up browser storage, then reload.', false);
    } else if (result.status === 'unreadable') {
      saveTasks();
      showNotice(`Saved tasks couldn’t be read, so the list starts empty. The original data is kept in browser storage as “${result.backupKey}”.`);
    } else if (result.status === 'repaired') {
      saveTasks();
      const what = result.lost > 0
        ? `${plural(result.lost, 'saved task')} couldn’t be read. The rest are here.`
        : 'Some saved tasks had invalid details, which were corrected.';
      showNotice(`${what} The original data is kept in browser storage as “${result.backupKey}”.`);
    }
  }

  /** Picks up changes made in another tab. */
  function syncFromOtherTab(event) {
    if (event.key === THEME_KEY) { applyTheme(preferredTheme()); return; }
    if (event.key !== TASKS_KEY && event.key !== null) return;
    if (!mayOverwrite) return;
    const result = readTasks();
    // Damaged data from elsewhere must not replace the good copy in this tab.
    if (result.status !== 'unreadable') state.tasks = result.tasks;
    reportLoad(result);
    render();
  }

  /* 5 Queries ============================================================= */

  function inView(task, view = state.view) {
    switch (view) {
      case 'today': return !task.completed && task.dueDate === state.today;
      case 'upcoming': return !task.completed && task.dueDate !== null && task.dueDate > state.today;
      case 'completed': return task.completed;
      default: return true;
    }
  }

  function matchesDate(task, filters) {
    const { dueDate } = task;
    switch (filters.date) {
      case 'today': return dueDate === state.today;
      case 'tomorrow': return dueDate === addDays(state.today, 1);
      case 'week': {
        const week = weekOf(state.today);
        return dueDate !== null && dueDate >= week.start && dueDate <= week.end;
      }
      case 'overdue': return isOverdue(task);
      case 'none': return dueDate === null;
      case 'custom': return !filters.customDate || dueDate === filters.customDate;
      default: return true;
    }
  }

  function matchesFilters(task, filters = state.filters) {
    if (filters.status !== 'all' && task.completed !== (filters.status === 'completed')) return false;
    if (filters.category !== 'all' && task.category !== filters.category) return false;
    if (filters.priority !== 'all' && task.priority !== filters.priority) return false;
    if (!matchesDate(task, filters)) return false;
    const query = filters.search.trim().toLowerCase();
    return !query || task.title.toLowerCase().includes(query) || task.description.toLowerCase().includes(query);
  }

  const currentSort = () => (state.view === 'completed' ? state.completedSort : state.sort);

  // Tasks without a date always come last when sorting by date.
  function compareDue(a, b, direction) {
    if (a.dueDate === b.dueDate) return 0;
    if (a.dueDate === null) return 1;
    if (b.dueDate === null) return -1;
    return (a.dueDate < b.dueDate ? -1 : 1) * direction;
  }

  const comparePriority = (a, b) => PRIORITY[b.priority].rank - PRIORITY[a.priority].rank;
  const compareNewest = (a, b) => b.createdAt - a.createdAt;

  const byTitle = new Intl.Collator('en', {
  sensitivity: 'base',
  numeric: true
  });

  const COMPARE = {
    'completed-desc': (a, b) => b.completedAt - a.completedAt,
    'due-asc': (a, b) => compareDue(a, b, 1) || comparePriority(a, b),
    'due-desc': (a, b) => compareDue(a, b, -1) || comparePriority(a, b),
    'priority-desc': (a, b) => comparePriority(a, b) || compareDue(a, b, 1),
    'priority-asc': (a, b) => comparePriority(b, a) || compareDue(a, b, 1),
    'created-desc': compareNewest,
    'created-asc': (a, b) => compareNewest(b, a),
    'az': (a, b) => byTitle.compare(a.title, b.title),
    'za': (a, b) => byTitle.compare(b.title, a.title),
  };

  function visibleTasks() {
    const compare = COMPARE[currentSort()];
    return state.tasks
      .filter((task) => inView(task) && matchesFilters(task))
      .sort((a, b) => compare(a, b) || compareNewest(a, b));
  }

  /** Splits the sorted list into the headed groups the current view shows. */
  function groupTasks(tasks) {
    if (state.view === 'all') {
      return [
        { title: 'Active', tasks: tasks.filter((task) => !task.completed) },
        { title: 'Completed', tasks: tasks.filter((task) => task.completed) },
      ].filter((group) => group.tasks.length > 0);
    }
    if (state.view === 'upcoming' && currentSort().startsWith('due')) {
      const groups = new Map();
      for (const task of tasks) {
        if (!groups.has(task.dueDate)) groups.set(task.dueDate, { title: groupDateTitle(task.dueDate), tasks: [] });
        groups.get(task.dueDate).tasks.push(task);
      }
      return [...groups.values()];
    }
    return tasks.length > 0 ? [{ title: '', tasks }] : [];
  }

  function groupDateTitle(day) {
    if (day === addDays(state.today, 1)) return 'Tomorrow';
    const year = day.slice(0, 4) === state.today.slice(0, 4) ? '' : ` ${day.slice(0, 4)}`;
    return longDate.format(fromDay(day)) + year;
  }

  function countTasks() {
    const counts = { all: state.tasks.length, today: 0, upcoming: 0, completed: 0, overdue: 0 };
    for (const task of state.tasks) {
      if (inView(task, 'completed')) counts.completed += 1;
      else if (inView(task, 'today')) counts.today += 1;
      else if (inView(task, 'upcoming')) counts.upcoming += 1;
      else if (isOverdue(task)) counts.overdue += 1;
    }
    counts.active = counts.all - counts.completed;
    return counts;
  }

  function activeFilterCount() {
    const { search, status, date, category, priority } = state.filters;
    return [status, date, category, priority].filter((value) => value !== 'all').length + (search.trim() ? 1 : 0);
  }

  /* 6 Rendering =========================================================== */

  const $ = (id) => document.getElementById(id);
  const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', `#i-${name}`);
    svg.append(use);
    return svg;
  }

  function fillSelect(select, entries) {
    select.replaceChildren(...entries.map(([value, label]) => {
      const option = el('option', '', label);
      option.value = value;
      return option;
    }));
  }

  // Rows are kept between renders and rebuilt only when what they show changes.
  const rowCache = new Map();

  function taskRow(task) {
    const key = [task.title, task.description, task.dueDate, task.category, task.priority, task.completed, state.today].join('\u0000');
    const cached = rowCache.get(task.id);
    if (cached && cached.key === key) {
      cached.row.querySelector('.checkbox').checked = task.completed;
      return cached.row;
    }
    const row = buildRow(task);
    rowCache.set(task.id, { key, row });
    return row;
  }

  function buildRow(task) {
    const row = el('li', task.completed ? 'task task--done' : 'task');
    row.dataset.id = task.id;

    const checkArea = el('label', 'task__check');
    const checkbox = el('input', 'checkbox');
    checkbox.type = 'checkbox';
    checkbox.checked = task.completed;
    checkbox.dataset.role = 'check';
    checkbox.setAttribute('aria-label', `Completed: ${task.title}`);
    checkArea.append(checkbox);

    const main = el('div', 'task__main');
    const title = el('button', 'task__title', task.title);
    title.type = 'button';
    title.dataset.role = 'title';
    title.title = 'Edit task';
    main.append(title);
    if (task.description) main.append(el('p', 'task__description', task.description));

    const meta = el('div', 'task__meta');
    const priority = el('span', 'task__priority');
    const level = el('i', `level level--${task.priority}`);
    level.setAttribute('aria-hidden', 'true');
    priority.append(level, PRIORITY[task.priority].label, el('span', 'sr-only', ' priority'));
    const category = el(
      'span',
      `task-category category-${task.category.toLowerCase()}`,
      task.category
    );
    meta.append(category, priority, dateCell(task));

    const menu = el('button', 'icon-button task__menu');
    menu.type = 'button';
    menu.dataset.role = 'menu';
    menu.setAttribute('aria-label', `Actions for ${task.title}`);
    menu.setAttribute('aria-haspopup', 'menu');
    menu.setAttribute('aria-expanded', 'false');
    menu.append(icon('more'));

    row.append(checkArea, main, meta, menu);
    return row;
  }

  function dateCell(task) {
    if (!task.dueDate) return el('span', 'task__date', 'No date');
    if (isOverdue(task)) return el('span', 'task__date task__date--overdue', `Overdue, ${numericLabel(task.dueDate)}`);
    const isToday = !task.completed && task.dueDate === state.today;
    return el('span', isToday ? 'task__date task__date--today' : 'task__date', dayLabel(task.dueDate));
  }

  function renderList() {
    clearTimeout(listTimer);
    closeMenu();
    const list = $('task-list');
    const focus = captureListFocus(list);
    const tasks = visibleTasks();

    list.replaceChildren(...groupTasks(tasks).map((group) => {
      const section = el('section', group.title ? 'group' : 'group group--plain');
      if (group.title) {
        const heading = el('h2', 'group__title', group.title);
        heading.append(el('span', '', String(group.tasks.length)));
        section.append(heading);
      }
      const items = el('ul');
      items.setAttribute('role', 'list');
      items.append(...group.tasks.map(taskRow));
      section.append(items);
      return section;
    }));

    const inViewCount = state.tasks.filter((task) => inView(task)).length;
    const filtered = activeFilterCount() > 0;
    $('result-count').textContent = filtered ? `${tasks.length} of ${plural(inViewCount, 'task')}` : plural(tasks.length, 'task');
    $('result-count').parentElement.hidden = inViewCount === 0 && !filtered;
    renderEmpty(tasks.length === 0, filtered && inViewCount > 0);
    restoreListFocus(list, focus);
  }

  // Lets the tick finish before a row moves. Any other render happens at once.
  let listTimer = 0;
  function renderListSoon() {
    clearTimeout(listTimer);
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    listTimer = setTimeout(renderList, reduced ? 0 : 260);
  }

  /** Remembers which control had focus, because rebuilding the list drops it. */
  function captureListFocus(list) {
    const active = document.activeElement;
    if (!list.contains(active)) return null;
    const row = active.closest('.task');
    return row && { id: row.dataset.id, role: active.dataset.role, index: [...list.querySelectorAll('.task')].indexOf(row) };
  }

  function restoreListFocus(list, focus) {
    if (!focus) return;
    const rows = [...list.querySelectorAll('.task')];
    const row = rows.find((item) => item.dataset.id === focus.id) || rows[Math.min(focus.index, rows.length - 1)];
    const target = row ? row.querySelector(`[data-role="${focus.role}"]`) : $('view-title');
    target.focus({ preventScroll: true });
  }

  function renderEmpty(isEmpty, isFiltered) {
    $('empty').hidden = !isEmpty;
    if (!isEmpty) return;
    const messages = {
      all: ['No tasks yet', 'Add your first task, then give it a due date and priority so you know what comes next.'],
      today: ['Nothing due today', `Tasks due ${longDate.format(fromDay(state.today))} appear here.`],
      upcoming: ['Nothing coming up', 'Tasks due after today appear here, grouped by day.'],
      completed: ['No completed tasks', 'Tick off a task and it moves here.'],
    };
    const [title, text] = isFiltered
      ? ['No matching tasks', 'No task in this view fits your search and filters.']
      : messages[state.view];
    $('empty-title').textContent = title;
    $('empty-text').textContent = text;

    const action = $('empty-action');
    action.dataset.action = isFiltered ? 'reset' : 'add';
    action.textContent = isFiltered ? 'Reset filters' : 'Add task';
    action.hidden = !isFiltered && state.tasks.length > 0;
  }

  function renderSummary() {
    const counts = countTasks();
    const percent = counts.all === 0 ? 0 : Math.floor((counts.completed / counts.all) * 100);

    document.querySelectorAll('[data-count]').forEach((node) => { node.textContent = counts[node.dataset.count]; });
    $('progress-percent').textContent = `${percent}%`;
    $('progress-bar').setAttribute('aria-valuenow', percent);
    $('progress-fill').style.transform = `scaleX(${percent / 100})`;
    $('progress-text').textContent = counts.all === 0 ? 'No tasks yet' : `${counts.completed} of ${plural(counts.all, 'task')} completed`;

    const subtitles = {
      all: counts.all === 0 ? 'Everything you need to do, in one list' : `${counts.active} active, ${counts.completed} completed`,
      today: longDate.format(fromDay(state.today)),
      upcoming: 'Active tasks due after today',
      completed: 'Finished tasks stay here until you delete them',
    };
    $('view-subtitle').textContent = subtitles[state.view];
    const overdue = $('overdue-link');
    overdue.hidden = state.view !== 'all' || counts.overdue === 0;
    overdue.textContent = `Show ${counts.overdue} overdue`;
  }

  function renderControls() {
    const { filters } = state;
    const view = VIEWS[state.view];

    $('view-title').textContent = view.title;
    document.title = `${view.title} | Donezo`;
    document.querySelectorAll('[data-view]').forEach((button) => {
      if (button.dataset.view === state.view) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });

    $('status-wrap').hidden = state.view !== 'all';
    $('date-wrap').hidden = view.dates.length === 0;
    $('custom-date-wrap').hidden = filters.date !== 'custom';
    $('filter-custom-date').value = filters.customDate;
    if ($('search').value !== filters.search) $('search').value = filters.search;

    for (const name of ['status', 'date', 'category', 'priority']) {
      const select = $(`filter-${name}`);
      select.value = filters[name];
      select.classList.toggle('is-set', filters[name] !== 'all');
    }
    $('sort').value = currentSort();

    const count = activeFilterCount();
    $('reset-filters').disabled = count === 0;
    const inPanel = count - (filters.search.trim() ? 1 : 0);
    $('filters-toggle-text').textContent = inPanel > 0 ? `Filters (${inPanel})` : 'Filters';
  }

  /** Options depend on the view, so they are refilled when the view changes. */
  function renderViewOptions() {
    fillSelect($('filter-date'), VIEWS[state.view].dates.map((value) => [value, DATE_FILTERS[value]]));
    fillSelect($('sort'), Object.entries(SORTS).filter(([value]) => state.view === 'completed' || value !== 'completed-desc'));
  }

  function render() {
    renderControls();
    renderSummary();
    renderList();
  }

  /* 7 Toast and notice ==================================================== */

  let toastTimer = 0;
  let toastUndo = null;

  function showToast(text, undo = null) {
    clearTimeout(toastTimer);
    toastUndo = undo;
    $('toast-text').textContent = text;
    $('toast-action').hidden = !undo;
    $('toast').hidden = false;
    startToastTimer();
  }

  function startToastTimer() {
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, toastUndo ? 7000 : 4000);
  }

  function hideToast() {
    clearTimeout(toastTimer);
    $('toast').hidden = true;
    toastUndo = null;
  }

  function runUndo() {
    const undo = toastUndo;
    hideToast();
    if (undo) undo();
    $('view-title').focus({ preventScroll: true });
  }

  function showNotice(text, dismissible = true) {
    $('notice-text').textContent = text;
    $('notice-close').hidden = !dismissible;
    $('notice').hidden = false;
  }

  function hideNotice() {
    $('notice').hidden = true;
  }

  /* 8 Task actions and menu =============================================== */

  const findTask = (id) => state.tasks.find((task) => task.id === id);

  function commit() {
    saveTasks();
    render();
  }

  function addTask(values) {
    const now = Date.now();
    const task = { id: createId(), ...values, completed: false, createdAt: now, updatedAt: now, completedAt: null };
    state.tasks.push(task);
    commit();
    showToast(inView(task) && matchesFilters(task) ? 'Task added' : 'Task added. It isn’t shown in this view.');
  }

  function updateTask(task, values) {
    Object.assign(task, values, { updatedAt: Date.now() });
    commit();
    showToast(inView(task) && matchesFilters(task) ? 'Task saved' : 'Task saved. It isn’t shown in this view.');
  }

  function deleteTask(id) {
    state.tasks = state.tasks.filter((task) => task.id !== id);
    rowCache.delete(id);
    commit();
    showToast('Task deleted');
  }

  function setCompleted(id, completed) {
    const task = findTask(id);
    if (!task || task.completed === completed) return;
    const { completed: wasCompleted, completedAt, updatedAt } = task;
    const now = Date.now();
    Object.assign(task, { completed, completedAt: completed ? now : null, updatedAt: now });
    saveTasks();
    renderSummary();
    renderListSoon();
    showToast(completed ? 'Task completed' : 'Task reopened', () => {
      const current = findTask(id);
      if (!current) return;
      Object.assign(current, { completed: wasCompleted, completedAt, updatedAt });
      commit();
    });
  }

  let menuButton = null;

  function openMenu(button) {
    closeMenu();
    const menu = $('task-menu');
    const task = findTask(button.closest('.task').dataset.id);
    if (!task) return;
    menuButton = button;
    button.setAttribute('aria-expanded', 'true');
    $('menu-toggle-text').textContent = task.completed ? 'Mark active' : 'Mark complete';
    $('menu-toggle-icon').setAttribute('href', task.completed ? '#i-reopen' : '#i-check');
    menu.hidden = false;

    const anchor = button.getBoundingClientRect();
    const box = menu.getBoundingClientRect();
    const fitsBelow = anchor.bottom + box.height + 8 <= window.innerHeight;
    menu.style.top = `${Math.max(8, fitsBelow ? anchor.bottom + 2 : anchor.top - box.height - 2)}px`;
    menu.style.left = `${Math.max(8, anchor.right - box.width)}px`;
    menu.querySelector('[role="menuitem"]').focus({ preventScroll: true });
  }

  function closeMenu(returnFocus = false) {
    if (!menuButton) return;
    const button = menuButton;
    menuButton = null;
    $('task-menu').hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (returnFocus) button.focus({ preventScroll: true });
  }

  function onMenuKeydown(event) {
    const items = [...$('task-menu').querySelectorAll('[role="menuitem"]')];
    const index = items.indexOf(document.activeElement);
    const targets = { ArrowDown: index + 1, ArrowUp: index - 1 + items.length, Home: 0, End: items.length - 1 };
    if (event.key in targets) {
      event.preventDefault();
      items[targets[event.key] % items.length].focus();
    } else if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      closeMenu(true);
    }
  }

  function onMenuClick(event) {
    const item = event.target.closest('[data-action]');
    if (!item || !menuButton) return;
    const { id } = menuButton.closest('.task').dataset;
    closeMenu(true);
    const task = findTask(id);
    if (!task) return;
    if (item.dataset.action === 'toggle') { setCompleted(id, !task.completed); renderList(); }
    if (item.dataset.action === 'edit') openTaskDialog(task);
    if (item.dataset.action === 'delete') openDeleteDialog(task);
  }

  /* 9 Dialogs ============================================================= */

  let editingId = null;
  let deletingId = null;
  let returnFocus = null;

  /** Opens a dialog and remembers where focus goes when it closes. */
  function openDialog(dialog) {
    const active = document.activeElement;
    const row = active.closest('.task');
    returnFocus = {
      element: active,
      list: row && { id: row.dataset.id, role: active.dataset.role, index: [...document.querySelectorAll('.task')].indexOf(row) },
    };
    dialog.showModal();
  }

  function onDialogClose() {
    if (!returnFocus) return;
    const { element, list } = returnFocus;
    returnFocus = null;
    if (list) restoreListFocus($('task-list'), list);
    else if (element.isConnected && element.offsetParent !== null) element.focus();
    else $('add-task').focus();
  }

  function openTaskDialog(task = null) {
    editingId = task ? task.id : null;
    const defaultDue = { today: state.today, upcoming: addDays(state.today, 1) }[state.view] || '';
    $('task-dialog-title').textContent = task ? 'Edit task' : 'Add task';
    $('task-submit').textContent = task ? 'Save changes' : 'Add task';
    $('task-form').reset();
    $('task-title').value = task ? task.title : '';
    $('task-description').value = task ? task.description : '';
    $('task-due').value = task ? task.dueDate || '' : defaultDue;
    $('task-category').value = task ? task.category : CATEGORIES[0];
    document.querySelector(`[name="priority"][value="${task ? task.priority : 'medium'}"]`).checked = true;
    showErrors({});
    updateFormHints();
    openDialog($('task-dialog'));
    $('task-title').focus();
  }

  function updateFormHints() {
    $('title-counter').textContent = `${$('task-title').value.length}/${TITLE_MAX}`;
    $('description-counter').textContent = `${$('task-description').value.length}/${DESCRIPTION_MAX}`;
    $('clear-due').hidden = !$('task-due').value && !$('task-due').validity.badInput;
  }

  function showErrors(errors) {
    let firstInvalid = null;
    for (const name of ['title', 'description', 'due']) {
      const field = $(`task-${name}`);
      const message = $(`${name}-error`);
      message.textContent = errors[name] || '';
      message.hidden = !errors[name];
      if (errors[name]) {
        field.setAttribute('aria-invalid', 'true');
        firstInvalid = firstInvalid || field;
      } else {
        field.removeAttribute('aria-invalid');
      }
    }
    if (firstInvalid) firstInvalid.focus();
  }

  function onTaskSubmit(event) {
    event.preventDefault();
    if (!$('task-dialog').open) return; // ignores a repeated submit
    const { values, errors } = validateTask({
      title: $('task-title').value,
      description: $('task-description').value,
      dueDate: $('task-due').value || null,
      incompleteDate: $('task-due').validity.badInput,
      category: $('task-category').value,
      priority: document.querySelector('[name="priority"]:checked').value,
    });
    showErrors(errors);
    updateFormHints(); // a half-typed date fires no input event, so Clear is offered here
    if (Object.keys(errors).length > 0) return;
    delete values.incompleteDate;

    // The task may have been deleted in another tab; then the text is kept as a new task.
    const task = editingId && findTask(editingId);
    if (task) updateTask(task, values);
    else addTask(values);
    $('task-dialog').close();
  }

  function openDeleteDialog(task) {
    deletingId = task.id;
    $('delete-text').textContent = `“${task.title}” will be removed permanently.`;
    openDialog($('delete-dialog'));
    $('delete-cancel').focus();
  }

  function onDeleteConfirm() {
    if (deletingId) deleteTask(deletingId);
    deletingId = null;
    $('delete-dialog').close();
  }

  /* 10 Navigation and theme =============================================== */

  function setView(view) {
    state.view = view;
    // Drop filters this view does not offer, so no hidden filter is ever active.
    if (view !== 'all') state.filters.status = 'all';
    if (!VIEWS[view].dates.includes(state.filters.date)) Object.assign(state.filters, { date: 'all', customDate: '' });
    renderViewOptions();
    render();
    window.scrollTo(0, 0);
    if (isDrawerOpen()) {
      setDrawer(false);
      $('view-title').focus({ preventScroll: true });
    }
  }

  function setFilter(name, value) {
    state.filters[name] = value;
    if (name === 'date') state.filters.customDate = value === 'custom' ? state.today : '';
    renderControls();
    renderList();
  }

  function resetFilters() {
    clearTimeout(searchTimer);
    state.filters = { ...NO_FILTERS };
    render();
    $('search').focus();
  }

  let searchTimer = 0;
  function onSearch(event) {
    const { value } = event.target;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => setFilter('search', value), 80);
  }

  const isDrawerOpen = () => $('sidebar').classList.contains('is-open');

  function setDrawer(open) {
    $('sidebar').classList.toggle('is-open', open);
    $('scrim').hidden = !open;
    $('main').inert = open;
    $('sidebar-open').setAttribute('aria-expanded', String(open));
    (open ? $('sidebar-close') : $('sidebar-open')).focus({ preventScroll: true });
  }

  function savedTheme() {
    try {
      const theme = localStorage.getItem(THEME_KEY);
      return theme === 'dark' || theme === 'light' ? theme : null;
    } catch {
      return null;
    }
  }

  const systemTheme = () => (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const preferredTheme = () => savedTheme() || systemTheme();

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#18181B' : '#FFFFFF';
    const toggle = $('theme-toggle');
    if (toggle) toggle.setAttribute('aria-checked', String(theme === 'dark'));
  }

  function toggleTheme() {
    const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(theme);
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* the choice lasts for this visit */ }
  }

  /** Keeps Today, Upcoming and overdue correct while the page stays open. */
  function refreshToday() {
    const today = toDay(new Date());
    if (today === state.today) return;
    state.today = today;
    render();
  }

  function scheduleMidnight() {
    const now = new Date();
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    setTimeout(() => { refreshToday(); scheduleMidnight(); }, midnight - now + 500);
  }

  /* 11 Start ============================================================== */

  // Listeners are attached once, to fixed elements. Rows use delegation.
  function bindEvents() {
    const on = (id, type, handler) => $(id).addEventListener(type, handler);

    on('nav', 'click', (event) => {
      const button = event.target.closest('[data-view]');
      if (button) setView(button.dataset.view);
    });
    on('theme-toggle', 'click', toggleTheme);
    on('sidebar-open', 'click', () => setDrawer(true));
    on('sidebar-close', 'click', () => setDrawer(false));
    on('scrim', 'click', () => setDrawer(false));
    on('notice-close', 'click', () => { hideNotice(); $('view-title').focus(); });

    on('search', 'input', onSearch);
    for (const name of ['status', 'date', 'category', 'priority']) {
      on(`filter-${name}`, 'change', (event) => setFilter(name, event.target.value));
    }
    on('filter-custom-date', 'change', (event) => setFilter('customDate', event.target.value));
    on('reset-filters', 'click', resetFilters);
    on('filters-toggle', 'click', () => {
      const open = $('filters').classList.toggle('is-open');
      $('filters-toggle').setAttribute('aria-expanded', String(open));
    });
    on('sort', 'change', (event) => {
      state[state.view === 'completed' ? 'completedSort' : 'sort'] = event.target.value;
      renderList();
    });
    on('overdue-link', 'click', () => {
      state.filters = { ...NO_FILTERS, date: 'overdue' };
      render();
    });

    on('task-list', 'change', (event) => {
      if (event.target.dataset.role === 'check') setCompleted(event.target.closest('.task').dataset.id, event.target.checked);
    });
    on('task-list', 'click', (event) => {
      const button = event.target.closest('button[data-role]');
      if (!button) return;
      if (button.dataset.role === 'menu') {
        if (button === menuButton) closeMenu(true);
        else openMenu(button);
      } else {
        const task = findTask(button.closest('.task').dataset.id);
        if (task) openTaskDialog(task);
      }
    });
    on('empty-action', 'click', (event) => (event.currentTarget.dataset.action === 'reset' ? resetFilters() : openTaskDialog()));

    on('task-menu', 'keydown', onMenuKeydown);
    on('task-menu', 'click', onMenuClick);

    on('add-task', 'click', () => openTaskDialog());
    on('task-form', 'submit', onTaskSubmit);
    on('task-form', 'input', updateFormHints);
    on('task-cancel', 'click', () => $('task-dialog').close());
    on('task-dialog-close', 'click', () => $('task-dialog').close());
    on('task-dialog', 'close', onDialogClose);
    on('clear-due', 'click', () => { $('task-due').value = ''; updateFormHints(); $('task-due').focus(); });
    on('delete-cancel', 'click', () => $('delete-dialog').close());
    on('delete-confirm', 'click', onDeleteConfirm);
    on('delete-dialog', 'close', onDialogClose);

    on('toast-action', 'click', runUndo);
    on('toast', 'mouseenter', () => clearTimeout(toastTimer));
    on('toast', 'mouseleave', startToastTimer);
    on('toast', 'focusin', () => clearTimeout(toastTimer));
    on('toast', 'focusout', startToastTimer);

    document.addEventListener('pointerdown', (event) => {
      if (menuButton && !$('task-menu').contains(event.target) && !menuButton.contains(event.target)) closeMenu();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && isDrawerOpen()) setDrawer(false);
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshToday(); });
    window.addEventListener('scroll', () => closeMenu(), { passive: true });
    window.addEventListener('resize', () => closeMenu());
    window.addEventListener('storage', syncFromOtherTab);
    window.addEventListener('beforeunload', (event) => { if (hasUnsavedChanges) event.preventDefault(); });
    matchMedia('(min-width: 769px)').addEventListener('change', (event) => {
      if (event.matches && isDrawerOpen()) setDrawer(false);
    });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(preferredTheme()));
  }

  function start() {
    applyTheme(preferredTheme());
    state.today = toDay(new Date());
    const categories = CATEGORIES.map((name) => [name, name]);
    fillSelect($('task-category'), categories);
    fillSelect($('filter-category'), [['all', 'All categories'], ...categories]);
    bindEvents();
    loadTasks();
    renderViewOptions();
    render();
    scheduleMidnight();
  }

  applyTheme(preferredTheme());
  document.addEventListener('DOMContentLoaded', start);
})();
