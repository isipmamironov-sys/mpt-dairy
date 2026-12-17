const express = require("express");
const path = require("node:path");
const os = require("node:os");
const { chromium, request } = require("playwright");
const { load } = require("cheerio");

const { parseSchedule } = require("./schedule-parser");
const { readSession, saveSession, clearSession } = require("./session-store");
const { readJournal, readCurrentWeek } = require("./journal");

const app = express();
const port = 3000;
const origin = "https://mpt.rea.ru";
const scheduleUrl = `${origin}/student/raspisanie/group`;

const profileDir = path.join(
  process.env.LOCALAPPDATA || os.homedir(),
  "MptWebDiary",
  "mpt-browser-profile"
);

const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

let loginContext = null;
let httpSession = null;
let lastSavedState = null;
let busy = false;

app.use((req, res, next) => {
  if (!allowedHosts.has(req.headers.host)) {
    return res.sendStatus(400);
  }

  if (
    req.headers["sec-fetch-site"] === "cross-site" ||
    (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`)
  ) {
    return res.sendStatus(403);
  }

  res.set({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer"
  });

  next();
});

class DiaryError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function oneAtATime(handler) {
  return async (req, res) => {
    if (busy) {
      return res.status(409).json({
        message: "Предыдущий запрос ещё выполняется."
      });
    }

    busy = true;
    try {
      await handler(req, res);
    } catch (err) {
      if (err instanceof DiaryError) {
        return res.status(err.status).json({ message: err.message });
      }

      if (err.name === "TimeoutError") {
        return res.status(504).json({
          message: "МПТ не ответил вовремя."
        });
      }

      return res.status(502).json({
        message: "Не удалось получить расписание из МПТ."
      });
    } finally {
      busy = false;
    }
  };
}

function moscowDate() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const get = type => parts.find(part => part.type === type).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function isLoginRedirect(location) {
  if (!location) return false;

  try {
    const target = new URL(location, scheduleUrl);
    return target.origin === origin &&
      target.pathname.replace(/\/$/, "") === "/~login";
  } catch {
    return false;
  }
}

async function readSchedule(client) {
  const response = await client.get(scheduleUrl, {
    timeout: 15000,
    maxRedirects: 0
  });

  try {
    const status = response.status();
    const location = response.headers().location;

    if (
      status === 401 ||
      status === 403 ||
      (status >= 300 && status < 400 && isLoginRedirect(location))
    ) {
      throw new DiaryError(401, "МПТ не подтвердил вход.");
    }

    if (!response.ok()) {
      throw new DiaryError(502, `МПТ не отдал расписание (HTTP ${status}).`);
    }

    const html = await response.text();
    const $ = load(html);

    if ($("#login-form").length) {
      throw new DiaryError(401, "МПТ снова показал форму входа.");
    }

    if (!$(".header__user-menu a[href$='/~exit']").length) {
      throw new DiaryError(
        502,
        "Не удалось подтвердить, что открыта страница кабинета."
      );
    }

    try {
      return parseSchedule(html);
    } catch {
      throw new DiaryError(
        502,
        "Кабинет открыт, но таблицу расписания не удалось разобрать."
      );
    }
  } finally {
    await response.dispose().catch(() => {});
  }
}

async function withJournal(data, client, selectedDate) {
  const weekType = await readCurrentWeek(client, moscowDate)
    .catch(() => 0);
  const referenceDate = moscowDate();

  try {
    const marks = await readJournal(
      client,
      selectedDate ?? referenceDate,
      referenceDate
    );

    return {
      ...data,
      referenceDate,
      weekType,
      marks,
      journalStatus: "ok"
    };
  } catch {
    console.warn("Журнал МПТ не удалось загрузить или разобрать.");

    return {
      ...data,
      referenceDate,
      weekType,
      marks: [],
      journalStatus: "unavailable"
    };
  }
}

async function persistHttpSession(client) {
  try {
    const { cookies } = await client.storageState();
    const serialized = JSON.stringify(cookies);

    if (serialized === lastSavedState) return;

    saveSession({ cookies });
    lastSavedState = serialized;
  } catch {
    console.warn("Сессия работает, но сохранить её для перезапуска не удалось.");
  }
}

async function restoreHttpSession() {
  if (httpSession) return;

  try {
    const saved = readSession();
    if (!saved) return;

    httpSession = await request.newContext({ storageState: saved });
    lastSavedState = JSON.stringify(saved.cookies);
  } catch {
    console.warn("Не удалось восстановить сохранённую сессию МПТ.");
  }
}

async function forgetHttpSession() {
  const expired = httpSession;
  httpSession = null;
  lastSavedState = null;

  if (expired) {
    await expired.dispose().catch(() => {});
  }

  try {
    clearSession();
  } catch {
    console.warn("Не удалось удалить сохранённую сессию МПТ.");
  }
}

app.post("/api/connect", oneAtATime(async (_req, res) => {
  if (loginContext) {
    const pages = loginContext.pages();

    if (pages.length) {
      await pages[pages.length - 1].bringToFront();
      return res.json({
        message: "Заверши вход в Chromium, затем нажми «Загрузить расписание»."
      });
    }

    await loginContext.close();
  }

  const opened = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    acceptDownloads: false
  });

  loginContext = opened;

  opened.on("close", () => {
    if (loginContext === opened) loginContext = null;
  });

  try {
    const page = opened.pages()[0] || await opened.newPage();

    await page.goto(scheduleUrl, {
      waitUntil: "domcontentloaded",
      timeout: 25000
    });

    return res.json({
      message: "Если МПТ просит войти, введи данные и проверочный код на его странице. Затем нажми «Загрузить расписание»."
    });
  } catch (err) {
    await opened.close().catch(() => {});
    throw err;
  }
}));

app.post("/api/schedule", oneAtATime(async (req, res) => {
  const selectedDate = typeof req.query.date === "string"
    ? req.query.date
    : undefined;

  if (loginContext) {
    const current = loginContext;
    const candidate = await request.newContext({
      storageState: {
        cookies: await current.cookies(scheduleUrl),
        origins: []
      }
    });

    let data;

    try {
      data = await readSchedule(candidate);
    } catch (err) {
      await candidate.dispose().catch(() => {});

      if (err instanceof DiaryError && err.status === 401) {
        throw new DiaryError(
          401,
          "Прямой запрос пока не авторизован. Заверши вход в МПТ и повтори загрузку."
        );
      }

      throw err;
    }

    try {
      await current.close();
    } catch {
      await candidate.dispose().catch(() => {});

      throw new DiaryError(
        502,
        "Не удалось закрыть окно Chromium. Закрой его вручную и подключи кабинет снова."
      );
    }

    const previous = httpSession;
    httpSession = candidate;

    if (previous) {
      await previous.dispose().catch(() => {});
    }

    const result = await withJournal(data, candidate, selectedDate);
    await persistHttpSession(candidate);
    return res.json(result);
  }

  await restoreHttpSession();

  if (!httpSession) {
    throw new DiaryError(
      401,
      "Подключи кабинет МПТ, чтобы загрузить расписание."
    );
  }

  const client = httpSession;

  try {
    const data = await readSchedule(client);
    const result = await withJournal(data, client, selectedDate);
    await persistHttpSession(client);
    return res.json(result);
  } catch (err) {
    if (err instanceof DiaryError && err.status === 401) {
      await forgetHttpSession();

      throw new DiaryError(
        401,
        "Сессия МПТ больше не действует. Подключи кабинет заново."
      );
    }

    throw err;
  }
}));

app.use(express.static(path.join(__dirname, "public")));

app.listen(port, "127.0.0.1", () => {
  console.log(`Дневник: http://127.0.0.1:${port}`);
});
