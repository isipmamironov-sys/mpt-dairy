const { load } = require("cheerio");

const days = [
  "понедельник", "вторник", "среда", "четверг",
  "пятница", "суббота", "воскресенье"
];

function normalize(value) {
  return value.replace(/\s+/g, " ").trim();
}

function parseSchedule(html) {
  const $ = load(html);
  const root = $(".schedule-by-days").first();
  const blocks = root.find(".day-schedule").toArray();

  if (!blocks.length) {
    throw new Error("В HTML не найдены блоки личного расписания.");
  }

  const rows = [];
  const text = node => normalize($(node).text());
  const isSplit = cell => $(cell).find(".week-1, .week-2").length > 0;

  function cellText(cell, week) {
    if (!week || !isSplit(cell)) return text(cell);

    return $(cell).find(`.week-${week}`).toArray()
      .map(text)
      .filter(Boolean)
      .join(" / ");
  }

  for (const block of blocks) {
    const title = text($(block).find(".day-title").first()).toLowerCase();
    const day = days.findIndex(name => title.includes(name));

    if (day < 0) {
      throw new Error("Не удалось распознать один из дней расписания.");
    }

    for (const tr of $(block).find("table tbody tr").toArray()) {
      const cells = $(tr).children("td").toArray();
      if (cells.length !== 4) continue;

      const [pair, subject, teacher, place] = cells;
      const weeks = [subject, teacher, place].some(isSplit) ? [1, 2] : [0];

      for (const week of weeks) {
        const name = cellText(subject, week);
        if (!name) continue;

        rows.push({
          day,
          pair: text(pair),
          subject: name,
          teacher: cellText(teacher, week),
          place: cellText(place, week),
          week
        });
      }
    }
  }

  if (!rows.length) {
    throw new Error("Таблица найдена, но ни одной пары не удалось прочитать.");
  }

  const select = $("#select-period").first();
  let selected = select.find("option[selected]").first();
  if (!selected.length) selected = select.find("option").first();

  return {
    period: text(selected),
    rows
  };
}

module.exports = { parseSchedule };
