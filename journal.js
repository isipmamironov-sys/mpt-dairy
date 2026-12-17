const { load } = require("cheerio");

const ORIGIN = "https://mpt.rea.ru";
const JOURNAL = `${ORIGIN}/student/progress/journal`;
const JOURNAL_PATH = new URL(JOURNAL).pathname;
const GROUP_SCHEDULE = `${ORIGIN}/student/raspisanie/index?spec=2&group=415`;
const FILTER = "ProgressAttendanceSearch";
const DAY = 86_400_000;

const clean = value => String(value ?? "").replace(/\s+/g, " ").trim();
const iso = ms => new Date(ms).toISOString().slice(0, 10);

function dateMs(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? "")) return NaN;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && iso(ms) === value ? ms : NaN;
}

function monday(ms) {
  return ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY;
}

function fromPortalDate(value) {
  const parts = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value);
  if (!parts) return null;
  const date = `${parts[3]}-${parts[2]}-${parts[1]}`;
  return Number.isFinite(dateMs(date)) ? date : null;
}

async function getHtml(client, url) {
  const response = await client.get(url, {
    timeout: 12_000,
    maxRedirects: 0
  });

  try {
    if (!response.ok()) {
      throw new Error(`МПТ вернул HTTP ${response.status()}.`);
    }

    const $ = load(await response.text());
    if ($("#login-form").length ||
        !$(".header__user-menu a[href$='/~exit']").length) {
      throw new Error("МПТ не подтвердил доступ к разделу.");
    }

    return $;
  } finally {
    await response.dispose().catch(() => {});
  }
}

function parseJournalPage($) {
  const content = $(".page__content");
  const days = new Map();

  if (!content.find("#progressattendancesearch-year").length) {
    throw new Error("Не найдена форма журнала.");
  }

  const tables = content.find(".block-table table").toArray();
  if (!tables.length) return days;

  const journals = tables.filter(table => $(table).find("a.btnStudent").length);
  if (journals.length !== 1) {
    throw new Error("Таблица личного журнала не распознана.");
  }

  const rows = $(journals[0]).find("tr").toArray();
  const students = rows.filter(row => $(row).find("a.btnStudent").length);
  if (students.length !== 1) {
    throw new Error("Не распознана единственная строка студента.");
  }

  const studentRow = students[0];
  const student = rows.indexOf(studentRow);
  const cells = row => $(row).children("td, th").toArray();
  const text = cell => clean(cell ? $(cell).text() : "");
  const headers = rows.slice(0, student);
  const studentCells = cells(studentRow);
  const subjectSelector = "a[data-id][title]";

  const dateRow = headers.findIndex(row =>
    cells(row).some(cell => fromPortalDate(text(cell)))
  );
  const subjectRow = headers.findIndex((row, index) =>
    index < dateRow && $(row).find(subjectSelector).length > 0
  );

  if (dateRow === -1) {
    const hasSubjectHeaders = headers.some(row =>
      $(row).find(subjectSelector).length > 0
    );
    const hasLessonCells = $(studentRow).find("[id^='log-'], .td-wi").length > 0;

    const hasStudentPrefix =
      studentCells.length >= 2 &&
      /^\d+$/.test(text(studentCells[0])) &&
      $(studentCells[1]).find("a.btnStudent").length === 1;

    const hasTotalsHeader = headers.some(row =>
      cells(row).some(cell => {
        const label = clean($(cell).attr("title") || text(cell));
        return Number($(cell).attr("colspan")) === 4 &&
          /^итого(?:\s|:|$)/i.test(label);
      })
    );

    const totals = studentCells.slice(2);
    const onlyCounters = totals.length === 4 && totals.every(cell =>
      Number($(cell).attr("colspan") ?? 1) === 1 &&
      !$(cell).find("a, input, button, select").length &&
      /^(?:\d+|[-–—])?$/.test(text(cell))
    );

    if (hasStudentPrefix && !hasSubjectHeaders && !hasLessonCells &&
        (totals.length === 0 || (hasTotalsHeader && onlyCounters))) {
      return days;
    }

    throw new Error(
      `Не найдены даты журнала. Ячеек: ${studentCells.length}; ` +
      `заголовок итогов: ${hasTotalsHeader ? "есть" : "нет"}; ` +
      `четыре счётчика: ${onlyCounters ? "да" : "нет"}.`
    );
  }

  if (subjectRow === -1) {
    throw new Error("Даты журнала найдены, но не распознаны заголовки предметов.");
  }

  const grid = rows.map(() => []);

  function span(cell, name, max) {
    const value = Number($(cell).attr(name) ?? 1);
    if (!Number.isInteger(value) || value < 1 || value > max) {
      throw new Error("Неожиданный размер ячейки журнала.");
    }
    return value;
  }

  for (let row = 0; row < rows.length; row++) {
    let col = 0;

    for (const cell of cells(rows[row])) {
      while (grid[row][col]) col++;
      const width = span(cell, "colspan", 300);
      const height = $(cell).attr("rowspan") === "0"
        ? rows.length - row
        : span(cell, "rowspan", rows.length - row);

      for (let y = row; y < row + height; y++) {
        for (let x = col; x < col + width; x++) {
          if (grid[y][x]) throw new Error("Ячейки журнала перекрываются.");
          grid[y][x] = cell;
        }
      }
      col += width;
    }
  }

  const used = new Set();

  for (let col = 0; col < grid[dateRow].length; col++) {
    const date = fromPortalDate(text(grid[dateRow][col]));
    if (!date) continue;

    const cell = grid[student][col];
    if (!cell || cell.parent !== studentRow ||
        span(cell, "colspan", 300) !== 1 || used.has(cell)) {
      throw new Error("Не удалось сопоставить отметку с колонкой журнала.");
    }
    used.add(cell);

    const header = $(grid[subjectRow][col]).find(subjectSelector).first();
    const subject = clean(header.attr("title"));
    const headerSlot = clean(header.attr("data-id"));
    const cellSlot = /^log-(?:attendance|grade)-([^-]+)-/.exec(
      $(cell).attr("id") ?? ""
    )?.[1] ?? "";
    const value = text(cell);
    const conflict = Boolean(headerSlot && cellSlot && headerSlot !== cellSlot);

    if (value && !subject) {
      throw new Error("Найдена отметка без названия предмета.");
    }
    if (value && conflict) {
      throw new Error("Отметка и заголовок относятся к разным занятиям.");
    }

    const slot = headerSlot || cellSlot;
    if (!days.has(date)) days.set(date, []);
    days.get(date).push({
      subject,
      slot,
      value,
      conflict,
      padding: !subject && !slot && !value
    });
  }

  if (!used.size) throw new Error("В таблице не найдены ячейки занятий.");
  return days;
}

function nextJournalPage($, url, page) {
  const content = $(".page__content");
  let link = content.find(".pagination li.next:not(.disabled) a[href]").first();

  if (!link.length) {
    link = content.find(".block-table table a[href]")
      .filter((_, element) => $(element).find(".fa-angle-right").length > 0)
      .first();
  }

  if (!link.length) return null;

  const target = new URL(link.attr("href"), url);
  if (target.origin !== ORIGIN ||
      target.pathname !== JOURNAL_PATH ||
      Number(target.searchParams.get("page")) !== page + 1) {
    throw new Error("Не распознана следующая страница журнала.");
  }

  const next = new URL(url.href);
  next.searchParams.set("page", String(page + 1));
  const perPage = target.searchParams.get("per-page");
  if (perPage && /^[1-9]\d{0,2}$/.test(perPage)) {
    next.searchParams.set("per-page", perPage);
  }
  return next;
}

function collectMarks(notes, days, mode) {
  for (const [date, columns] of days) {
    // Убираем только пустые колонки в конце дня.
    // Занятие с названием, но без оценки, остаётся в списке.
    let count = columns.length;
    while (count && columns[count - 1].padding) count--;

    const lessons = columns.slice(0, count);
    const hasOrder = lessons.length > 0 &&
      lessons.every(item => item.subject && item.slot && !item.conflict) &&
      new Set(lessons.map(item => item.slot)).size === lessons.length;
    const daySubjects = hasOrder ? lessons.map(item => item.subject) : null;

    for (let index = 0; index < lessons.length; index++) {
      const { subject, slot, value } = lessons[index];
      if (!value) continue;

      const normalized = value.toLowerCase();
      const kind = normalized === "нб" ? "absence"
        : normalized === "оп" ? "late"
        : mode === "1" ? "grade" : "attendance";

      const key = JSON.stringify([date, subject, slot, kind, value]);
      const mark = {
        date, subject, slot, value, kind, daySubjects,
        dayIndex: hasOrder ? index : null
      };

      const previous = notes.get(key);
      if (!previous || (!previous.daySubjects && mark.daySubjects)) {
        notes.set(key, mark);
      }
    }
  }
}

async function readJournal(client, selectedDate, today) {
  const selected = dateMs(selectedDate);
  const now = dateMs(today);
  if (!Number.isFinite(selected) || !Number.isFinite(now)) {
    throw new Error("Неверная дата недели.");
  }

  const start = monday(selected);
  const end = Math.min(start + 6 * DAY, now);
  if (end < start) return [];

  const $filters = await getHtml(client, JOURNAL);
  const years = new Map();

  for (const option of $filters("#progressattendancesearch-year option").toArray()) {
    const item = $filters(option);
    const match = /^(\d{4})\s*[/–—-]\s*(\d{4})$/.exec(clean(item.text()));
    if (match && item.val() && Number(match[2]) === Number(match[1]) + 1) {
      years.set(Number(match[1]), item.val());
    }
  }

  const terms = [...new Set(
    $filters("#progressattendancesearch-semestr option").toArray()
      .map(option => $filters(option).val())
      .filter(value => value === "1" || value === "2")
  )];

  if (!years.size || !terms.length) {
    throw new Error("Фильтры журнала не распознаны.");
  }

  const ranges = new Map();

  for (let ms = start; ms <= end; ms += DAY) {
    const date = new Date(ms);
    const year = date.getUTCFullYear() - (date.getUTCMonth() < 8 ? 1 : 0);
    if (!years.has(year)) continue;
    if (!ranges.has(year)) ranges.set(year, { from: iso(ms), to: iso(ms) });
    else ranges.get(year).to = iso(ms);
  }

  const notes = new Map();

  for (const [year, range] of ranges) {
    for (const term of terms) {
      for (const mode of ["1", "0"]) {
        // Не смешиваем колонки разных семестров и режимов журнала.
        const days = new Map();
        let url = new URL(JOURNAL);
        url.search = new URLSearchParams({
          short: "0",
          grade: mode,
          [`${FILTER}[year]`]: years.get(year),
          [`${FILTER}[semestr]`]: term,
          [`${FILTER}[date_from]`]: range.from,
          [`${FILTER}[date_to]`]: range.to
        }).toString();

        for (let page = 1; url; page++) {
          if (page > 20) {
            throw new Error("Слишком много страниц журнала для одной недели.");
          }

          const $ = await getHtml(client, url.href);
          const pager = $(".page__content select.jumpager[name='page']").first();

          if (pager.length && Number(pager.val()) !== page) {
            throw new Error("МПТ открыл другую страницу журнала.");
          }

          for (const [date, columns] of parseJournalPage($)) {
            if (date < range.from || date > range.to) continue;
            if (!days.has(date)) days.set(date, []);
            days.get(date).push(...columns);
          }

          url = nextJournalPage($, url, page);
        }

        collectMarks(notes, days, mode);
      }
    }
  }

  return [...notes.values()];
}

async function readCurrentWeek(client, today) {
  const source = process.env.MPT_WEEK_STATUS_URL?.trim() || GROUP_SCHEDULE;
  const url = new URL(source);

  if (url.origin !== ORIGIN ||
      url.username ||
      url.password ||
      url.pathname.replace(/\/$/, "") !== "/student/raspisanie/index") {
    return 0;
  }

  const weekBefore = monday(dateMs(today()));
  const response = await client.get(url.href, {
    timeout: 12_000,
    maxRedirects: 0
  });

  try {
    if (!response.ok()) return 0;

    const $ = load(await response.text());
    if ($("#login-form").length) return 0;

    const types = new Set();
    const badges = $("div.mb-20 > span > b.week-1, div.mb-20 > span > b.week-2");

    for (const element of badges.toArray()) {
      const badge = $(element);
      const span = badge.parent();
      const heading = span.parent().children("h3").first();

      if (!/^Расписание группы:/i.test(clean(heading.text()))) continue;

      const spanCopy = span.clone();
      spanCopy.children("b").remove();
      if (clean(spanCopy.text()).toLowerCase() !== "текущая неделя") continue;

      const label = clean(badge.text()).toLowerCase();
      if (badge.hasClass("week-1") && label === "числитель") types.add(1);
      if (badge.hasClass("week-2") && label === "знаменатель") types.add(2);
    }

    if (weekBefore !== monday(dateMs(today()))) return 0;
    return types.size === 1 ? [...types][0] : 0;
  } finally {
    await response.dispose().catch(() => {});
  }
}

module.exports = { readJournal, readCurrentWeek };
