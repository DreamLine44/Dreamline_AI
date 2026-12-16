const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_PATTERN = /(?:\+\d[\d\s().-]{6,}\d|\b(?:phone|tel|call|mobile|whatsapp)\s*(?:is|:|-)?\s*(\+?\d[\d\s().-]{6,}\d))/gi;
const DATE_PATTERN = /\b(?:20\d{2}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}(?:st|nd|rd|th)?\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+20\d{2}|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?[,]?\s+20\d{2})\b/i;

function firstLabeledValue(text, labels) {
  const match = text.match(new RegExp(`(?:${labels})\\s*(?:is|:|-)\\s*([^\\n.;|]{2,100})`, "i"));
  return match?.[1]?.trim().replace(/\s+/g, " ") || null;
}

function parseDate(value) {
  if (!value) return null;
  const normalized = value.replace(/(\d)(st|nd|rd|th)\b/gi, "$1").replace(/,/g, "").trim();
  const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  let year;
  let month;
  let day;
  let parts = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(normalized);
  if (parts) {
    [, year, month, day] = parts;
  } else {
    parts = /^(\d{1,2})\s+([a-z]+)\s+(20\d{2})$/i.exec(normalized)
      ?? /^([a-z]+)\s+(\d{1,2})\s+(20\d{2})$/i.exec(normalized);
    if (!parts) return null;
    if (/^\d/.test(parts[1])) {
      day = parts[1];
      month = String(monthNames.indexOf(parts[2].slice(0, 3).toLowerCase()) + 1);
      year = parts[3];
    } else {
      month = String(monthNames.indexOf(parts[1].slice(0, 3).toLowerCase()) + 1);
      day = parts[2];
      year = parts[3];
    }
  }
  const timestamp = Date.UTC(Number(year), Number(month) - 1, Number(day));
  const date = new Date(timestamp);
  if (
    !Number.isFinite(timestamp)
    || date.getUTCFullYear() !== Number(year)
    || date.getUTCMonth() !== Number(month) - 1
    || date.getUTCDate() !== Number(day)
  ) return null;
  return date.toISOString();
}

function extractDeadline(text) {
  const match = /(?:(?:application\s+)?(?:closing\s+date|deadline)\s*(?:is|:|-|on)|apply\s+(?:by|before)|applications?\s+(?:close|closing)(?:\s+date)?\s*(?:is|:|-|on)?)/i.exec(text);
  if (!match) return { text: null, date: null };
  const value = text.slice(match.index + match[0].length)
    .replace(/^\s*(?:is|:|-|on)?\s*/i, "")
    .split(/[\n.;|]/, 1)[0]
    .trim()
    .slice(0, 100);
  const dateText = DATE_PATTERN.exec(value)?.[0] ?? null;
  return {
    text: value || match[0],
    date: parseDate(dateText)
  };
}

function extractContacts(text) {
  const emails = [...new Set(text.match(EMAIL_PATTERN) ?? [])].slice(0, 3);
  const phones = [];
  for (const match of text.matchAll(PHONE_PATTERN)) {
    const value = match[1] ?? match[0];
    const digits = value.replace(/\D/g, "");
    if (digits.length >= 7 && digits.length <= 15 && !phones.includes(value.trim())) phones.push(value.trim());
    if (phones.length === 3) break;
  }
  return { emails, phones };
}

function classifyRecruitingStatus(text) {
  const closed = /\b(closed|expired|no longer accepting|applications closed|position filled|application period ended)\b/i.exec(text);
  if (closed) return { status: "closed_claimed", evidence: closed[0] };
  const open = /\b(apply now|applications? (?:are )?open|accepting applications|currently hiring|open position|vacancy open)\b/i.exec(text);
  return open
    ? { status: "open_claimed", evidence: open[0] }
    : { status: "unverified", evidence: null };
}

function canonicalUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function startOfUtcDay(value) {
  const date = new Date(value);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function sourceFreshness(publishedAt, now) {
  const timestamp = Date.parse(publishedAt ?? "");
  if (!Number.isFinite(timestamp) || timestamp > now) return "undated";
  const ageDays = Math.floor((startOfUtcDay(now) - startOfUtcDay(timestamp)) / 86_400_000);
  if (ageDays <= 30) return "recent";
  return ageDays <= 180 ? "older" : "stale";
}

function compareOpportunities(a, b, now) {
  const freshnessPriority = { recent: 0, undated: 1, older: 2, stale: 3 };
  const freshnessDifference = freshnessPriority[a.source.freshness] - freshnessPriority[b.source.freshness];
  if (freshnessDifference) return freshnessDifference;

  const priority = (item) => {
    if (item.recruitingStatus === "closed_claimed") return 3;
    if (item.deadlinePassed) return 2;
    return item.recruitingStatus === "open_claimed" ? 0 : 1;
  };
  const statusDifference = priority(a) - priority(b);
  if (statusDifference) return statusDifference;

  const deadlineTime = (item) => item.deadlineAt ? Date.parse(item.deadlineAt) : null;
  const aDeadline = deadlineTime(a);
  const bDeadline = deadlineTime(b);
  const today = startOfUtcDay(now);
  const aUpcoming = aDeadline !== null && aDeadline >= today;
  const bUpcoming = bDeadline !== null && bDeadline >= today;
  if (aUpcoming !== bUpcoming) return aUpcoming ? -1 : 1;
  if (aUpcoming && bUpcoming && aDeadline !== bDeadline) return aDeadline - bDeadline;

  const aSourceDate = a.source.publishedAt ? Date.parse(a.source.publishedAt) : 0;
  const bSourceDate = b.source.publishedAt ? Date.parse(b.source.publishedAt) : 0;
  if (aSourceDate !== bSourceDate) return bSourceDate - aSourceDate;
  return a.searchRank - b.searchRank;
}

export function createJobSearchQuery(role, location, now = Date.now()) {
  const currentYear = new Date(now).getUTCFullYear();
  return `"${role}" jobs vacancies hiring "${location}" ${currentYear} recent new current openings application deadline salary contact entry-level internship junior experienced senior`;
}

export function normalizeJobOpportunities(providerResults, { role, location, now = Date.now() }) {
  const seen = new Set();
  const opportunities = [];

  for (const result of providerResults) {
    for (const [index, source] of (result.sources ?? []).entries()) {
      const url = canonicalUrl(source.url);
      const content = typeof source.content === "string" ? source.content.trim() : "";
      if (!url || !content || seen.has(url)) continue;
      seen.add(url);

      const evidence = `${source.title ?? ""}\n${content}`;
      const deadline = extractDeadline(content);
      const recruiting = classifyRecruitingStatus(evidence);
      const locationValue = firstLabeledValue(evidence, "location|based in|job location");
      const deadlinePassed = Boolean(deadline.date && Date.parse(deadline.date) < startOfUtcDay(now));
      opportunities.push({
        title: source.title.slice(0, 240),
        employer: firstLabeledValue(evidence, "employer|company|organization|organisation"),
        location: locationValue,
        requestedLocation: location,
        recruitingStatus: recruiting.status,
        recruitingEvidence: recruiting.evidence,
        deadline: deadline.text,
        deadlineAt: deadline.date,
        deadlinePassed,
        salary: firstLabeledValue(evidence, "salary|pay|remuneration|compensation"),
        contacts: extractContacts(content),
        excerpt: content.slice(0, 1200),
        source: {
          title: source.title.slice(0, 240),
          url,
          provider: result.provider,
          pageRead: source.pageRead === true,
          freshness: sourceFreshness(source.publishedAt, now),
          ...(source.publishedAt ? { publishedAt: source.publishedAt } : {})
        },
        searchRank: result.rank * 10 + index
      });
    }
  }

  return opportunities
    .sort((a, b) => compareOpportunities(a, b, now))
    .map(({ searchRank, ...opportunity }) => opportunity);
}
