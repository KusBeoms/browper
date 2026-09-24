// Date helpers shared by search (recency filter) and page extraction
// (published-date detection). Dates are handled as local calendar days
// ("YYYY-MM-DD"), which is all the precision a "last N months" filter needs.

const DAY_MS = 24 * 60 * 60 * 1000;

export function formatDay(date: Date): string {
  // sv-SE formats as YYYY-MM-DD in local time.
  return new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

const MAX_AGE_UNITS: Array<[RegExp, "d" | "w" | "m" | "y"]> = [
  [/^(d|day|days|일)$/i, "d"],
  [/^(w|week|weeks|주)$/i, "w"],
  [/^(m|mo|month|months|개월|달)$/i, "m"],
  [/^(y|year|years|년)$/i, "y"],
];

// "3m" / "2w" / "10d" / "1y" (also "3 months", "3개월") -> the oldest
// acceptable date. Returns null if the string isn't a recognised duration.
export function parseMaxAge(raw: string, now = new Date()): Date | null {
  const match = raw.trim().match(/^(\d+)\s*([a-z가-힣]+)$/i);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = MAX_AGE_UNITS.find(([re]) => re.test(match[2]))?.[1];
  if (!unit || amount <= 0) return null;

  const cutoff = new Date(now);
  cutoff.setHours(0, 0, 0, 0);
  if (unit === "d") cutoff.setDate(cutoff.getDate() - amount);
  if (unit === "w") cutoff.setDate(cutoff.getDate() - amount * 7);
  if (unit === "m") cutoff.setMonth(cutoff.getMonth() - amount);
  if (unit === "y") cutoff.setFullYear(cutoff.getFullYear() - amount);
  return cutoff;
}

const RELATIVE_UNITS: Array<[RegExp, number]> = [
  [/^(초|sec|secs|second|seconds)$/i, 1000],
  [/^(분|min|mins|minute|minutes)$/i, 60 * 1000],
  [/^(시간|hr|hrs|hour|hours)$/i, 60 * 60 * 1000],
  [/^(일|day|days)$/i, DAY_MS],
  [/^(주|week|weeks)$/i, 7 * DAY_MS],
  [/^(개월|달|month|months)$/i, 30 * DAY_MS],
  [/^(년|year|years)$/i, 365 * DAY_MS],
];

// Best-effort parse of the date formats pages actually use: ISO 8601,
// "2025. 3. 4. 12:30" (Naver), "2025.03.04", "2025년 3월 4일", and relative
// forms like "3시간 전" / "2 days ago". Rejects implausible years and dates
// in the future so a stray number in page text can't pass as a date.
export function parseLooseDate(raw: string | null | undefined, now = new Date()): Date | null {
  if (!raw) return null;
  const text = raw.trim();
  if (!text) return null;

  let date: Date | null = null;

  const relative = text.match(/(\d+)\s*([a-z가-힣]+)\s*(전|ago)/i);
  const ymd = text.match(/(\d{4})\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})/);
  if (ymd) {
    // Take the calendar date as written (the publisher's local day), even
    // for ISO strings with an offset - that's the date readers see.
    date = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]));
  } else if (relative) {
    const unitMs = RELATIVE_UNITS.find(([re]) => re.test(relative[2]))?.[1];
    if (unitMs) date = new Date(now.getTime() - Number(relative[1]) * unitMs);
  } else if (/^(어제|yesterday)$/i.test(text)) {
    date = new Date(now.getTime() - DAY_MS);
  } else {
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime())) date = parsed;
  }

  if (!date || Number.isNaN(date.getTime())) return null;
  if (date.getFullYear() < 1995 || date.getTime() > now.getTime() + DAY_MS) return null;
  return date;
}

// DuckDuckGo's custom date-range filter value: "YYYY-MM-DD..YYYY-MM-DD".
// The end is tomorrow so pages indexed "today" in another time zone aren't cut.
export function ddgDateRange(cutoff: Date, now = new Date()): string {
  return `${formatDay(cutoff)}..${formatDay(new Date(now.getTime() + DAY_MS))}`;
}
