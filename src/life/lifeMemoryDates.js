const MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december"
];
const MONTH_PATTERN = MONTHS.join("|");

function calendarDate(year, month, day, timeZone = "UTC") {
  const date = new Date(Date.UTC(year, month, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) return null;
  return startOfLocalDate(year, month, day, timeZone);
}

function localDateParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23"
  }).formatToParts(date);
  return Object.fromEntries(parts.filter(({ type }) => type !== "literal").map(({ type, value }) => [type, Number(value)]));
}

function startOfLocalDate(year, month, day, timeZone) {
  const desired = Date.UTC(year, month, day);
  let timestamp = desired;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const local = localDateParts(new Date(timestamp), timeZone);
    const representedAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
    const correction = desired - representedAsUtc;
    timestamp += correction;
    if (correction === 0) break;
  }
  return new Date(timestamp);
}

function addCalendarDays({ year, month, day }, amount) {
  const date = new Date(Date.UTC(year, month, day + amount));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth(), day: date.getUTCDate() };
}

function dateRange(start, end, timeZone) {
  return {
    start: startOfLocalDate(start.year, start.month, start.day, timeZone),
    end: startOfLocalDate(end.year, end.month, end.day, timeZone),
    occurredStart: new Date(Date.UTC(start.year, start.month, start.day)),
    occurredEnd: new Date(Date.UTC(end.year, end.month, end.day))
  };
}

function explicitDateParts(text) {
  if (typeof text !== "string") return null;
  const iso = text.match(/\b(20\d{2})-(0[1-9]|1[0-2])-([0-2]\d|3[01])\b/);
  if (iso) {
    const parts = { year: Number(iso[1]), month: Number(iso[2]) - 1, day: Number(iso[3]) };
    return calendarDate(parts.year, parts.month, parts.day) ? parts : null;
  }

  const monthFirst = text.match(new RegExp(`\\b(${MONTH_PATTERN})\\s+(\\d{1,2})(?:st|nd|rd|th)?[,]?\\s+(20\\d{2})\\b`, "i"));
  const dayFirst = text.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_PATTERN})[,]?\\s+(20\\d{2})\\b`, "i"));
  const named = monthFirst
    ? { year: Number(monthFirst[3]), month: MONTHS.indexOf(monthFirst[1].toLowerCase()), day: Number(monthFirst[2]) }
    : dayFirst
      ? { year: Number(dayFirst[3]), month: MONTHS.indexOf(dayFirst[2].toLowerCase()), day: Number(dayFirst[1]) }
      : null;
  return named && calendarDate(named.year, named.month, named.day) ? named : null;
}

export function parseExplicitLifeDate(text) {
  const parts = explicitDateParts(text);
  return parts ? new Date(Date.UTC(parts.year, parts.month, parts.day)) : null;
}

export function parseLifeDateFromContent(text, { now = new Date(), timeZone = "UTC" } = {}) {
  const explicitDate = parseExplicitLifeDate(text);
  if (explicitDate) return explicitDate;
  if (!/\b(?:today|tonight|this morning|this afternoon|this evening|yesterday|tomorrow|day after tomorrow|next week|next month|(?:last|this|next|on)\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday))\b/i.test(text)) {
    return null;
  }
  return lifeMemoryDateRangeForQuery(text, now, timeZone)?.occurredStart ?? null;
}

export function lifeMemoryDateRangeForQuery(query, now = new Date(), timeZone = "UTC") {
  if (typeof query !== "string" || !query.trim()) return null;
  const text = query.toLowerCase();
  const localToday = localDateParts(now, timeZone);
  const today = { year: localToday.year, month: localToday.month - 1, day: localToday.day };
  const tomorrow = addCalendarDays(today, 1);
  const dayAfterTomorrow = addCalendarDays(today, 2);
  const explicitDate = explicitDateParts(query);
  if (explicitDate) {
    return dateRange(explicitDate, addCalendarDays(explicitDate, 1), timeZone);
  }
  const namedMonth = query.match(new RegExp(`\\b(?:in|during|for|of)?\\s*(${MONTH_PATTERN})\\s+(20\\d{2})\\b`, "i"));
  if (namedMonth) {
    const month = MONTHS.indexOf(namedMonth[1].toLowerCase());
    const year = Number(namedMonth[2]);
    return dateRange({ year, month, day: 1 }, month === 11
      ? { year: year + 1, month: 0, day: 1 }
      : { year, month: month + 1, day: 1 }, timeZone);
  }
  if (/\b(?:today|tonight|this morning|this afternoon|this evening)\b/.test(text)) {
    return dateRange(today, tomorrow, timeZone);
  }
  if (/\bday after tomorrow\b/.test(text)) {
    return dateRange(dayAfterTomorrow, addCalendarDays(dayAfterTomorrow, 1), timeZone);
  }
  if (/\btomorrow\b/.test(text)) {
    return dateRange(tomorrow, dayAfterTomorrow, timeZone);
  }
  if (/\byesterday\b/.test(text)) {
    return dateRange(addCalendarDays(today, -1), today, timeZone);
  }
  if (/\b(?:last 7 days|past week|last week)\b/.test(text)) {
    if (/\blast week\b/.test(text)) {
      const mondayOffset = (new Date(Date.UTC(today.year, today.month, today.day)).getUTCDay() + 6) % 7;
      const thisMonday = addCalendarDays(today, -mondayOffset);
      return dateRange(addCalendarDays(thisMonday, -7), thisMonday, timeZone);
    }
    return dateRange(addCalendarDays(today, -6), tomorrow, timeZone);
  }
  if (/\bthis week\b/.test(text)) {
    const mondayOffset = (new Date(Date.UTC(today.year, today.month, today.day)).getUTCDay() + 6) % 7;
    return dateRange(addCalendarDays(today, -mondayOffset), tomorrow, timeZone);
  }
  if (/\bnext week\b/.test(text)) {
    const mondayOffset = (new Date(Date.UTC(today.year, today.month, today.day)).getUTCDay() + 6) % 7;
    const nextMonday = addCalendarDays(today, 7 - mondayOffset);
    return dateRange(nextMonday, addCalendarDays(nextMonday, 7), timeZone);
  }
  if (/\bnext month\b/.test(text)) {
    const start = new Date(Date.UTC(today.year, today.month + 1, 1));
    const end = new Date(Date.UTC(today.year, today.month + 2, 1));
    return dateRange(
      { year: start.getUTCFullYear(), month: start.getUTCMonth(), day: 1 },
      { year: end.getUTCFullYear(), month: end.getUTCMonth(), day: 1 },
      timeZone
    );
  }
  if (/\blast month\b/.test(text)) {
    const start = new Date(Date.UTC(today.year, today.month - 1, 1));
    const end = new Date(Date.UTC(today.year, today.month, 1));
    return dateRange(
      { year: start.getUTCFullYear(), month: start.getUTCMonth(), day: 1 },
      { year: end.getUTCFullYear(), month: end.getUTCMonth(), day: 1 },
      timeZone
    );
  }
  if (/\bthis month\b/.test(text)) {
    return dateRange({ year: today.year, month: today.month, day: 1 }, tomorrow, timeZone);
  }
  if (/\blast year\b/.test(text)) {
    return dateRange(
      { year: today.year - 1, month: 0, day: 1 },
      { year: today.year, month: 0, day: 1 },
      timeZone
    );
  }
  if (/\bthis year\b/.test(text)) {
    return dateRange({ year: today.year, month: 0, day: 1 }, tomorrow, timeZone);
  }
  if (/\bdaily\b/.test(text)) return dateRange(today, tomorrow, timeZone);
  if (/\bweekly\b/.test(text)) {
    const mondayOffset = (new Date(Date.UTC(today.year, today.month, today.day)).getUTCDay() + 6) % 7;
    return dateRange(addCalendarDays(today, -mondayOffset), tomorrow, timeZone);
  }
  if (/\bmonthly\b/.test(text)) {
    return dateRange({ year: today.year, month: today.month, day: 1 }, tomorrow, timeZone);
  }
  const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const weekdayMatch = text.match(new RegExp(`\\b(last|this|on)?\\s*(${weekdays.join("|")})\\b`));
  const nextWeekdayMatch = text.match(new RegExp(`\\bnext\\s+(${weekdays.join("|")})\\b`));
  if (nextWeekdayMatch) {
    const weekday = weekdays.indexOf(nextWeekdayMatch[1]);
    const todayWeekday = new Date(Date.UTC(today.year, today.month, today.day)).getUTCDay();
    const daysOffset = (weekday - todayWeekday + 7) % 7 || 7;
    const target = addCalendarDays(today, daysOffset);
    return dateRange(target, addCalendarDays(target, 1), timeZone);
  }
  if (weekdayMatch) {
    const weekday = weekdays.indexOf(weekdayMatch[2]);
    const todayWeekday = new Date(Date.UTC(today.year, today.month, today.day)).getUTCDay();
    let daysOffset = (weekday - todayWeekday + 7) % 7;
    if (weekdayMatch[1] === "last") daysOffset = daysOffset === 0 ? -7 : daysOffset - 7;
    const target = addCalendarDays(today, daysOffset);
    return dateRange(target, addCalendarDays(target, 1), timeZone);
  }
  return null;
}
