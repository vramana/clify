/**
 * Backup schedules: 5-field cron expressions in UTC, plus "hourly", "daily" and "weekly".
 * Supports `*`, numbers, ranges `a-b`, steps `*\/n` and `a-b/n`, and lists. Day of week is
 * 0-7 (0 and 7 are Sunday). As in Vixie cron, when both day of month and day of week are
 * restricted, a day matches if either matches.
 */

export interface Cron {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  readonly daysRestricted: boolean;
  readonly weekdaysRestricted: boolean;
}

const ALIASES: Record<string, string> = {
  hourly: "0 * * * *",
  daily: "0 0 * * *",
  weekly: "0 0 * * 0",
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
};

const parseField = (field: string, min: number, max: number, name: string): Set<number> => {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const match = part.match(/^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/);
    if (!match) throw new Error(`invalid cron ${name} field "${field}"`);
    const step = match[4] === undefined ? 1 : Number(match[4]);
    let from = min;
    let to = max;
    if (match[1] !== "*") {
      from = Number(match[2]);
      to = match[3] === undefined ? (match[4] === undefined ? from : max) : Number(match[3]);
    }
    if (step < 1 || from < min || to > max || from > to) {
      throw new Error(`cron ${name} field "${field}" is out of range ${min}-${max}`);
    }
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
};

/** Throws with a readable message on an invalid expression. */
export const parseCron = (expression: string): Cron => {
  const normalized = ALIASES[expression.trim().toLowerCase()] ?? expression.trim();
  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `cron expression "${expression}" must have 5 fields (minute hour day month weekday)`,
    );
  }
  const [minute, hour, day, month, weekday] = fields as [string, string, string, string, string];
  const weekdays = parseField(weekday, 0, 7, "day-of-week");
  if (weekdays.has(7)) weekdays.add(0);
  weekdays.delete(7);
  return {
    minutes: parseField(minute, 0, 59, "minute"),
    hours: parseField(hour, 0, 23, "hour"),
    days: parseField(day, 1, 31, "day-of-month"),
    months: parseField(month, 1, 12, "month"),
    weekdays,
    daysRestricted: day !== "*",
    weekdaysRestricted: weekday !== "*",
  };
};

const dayMatches = (cron: Cron, date: Date): boolean => {
  const dom = cron.days.has(date.getUTCDate());
  const dow = cron.weekdays.has(date.getUTCDay());
  if (cron.daysRestricted && cron.weekdaysRestricted) return dom || dow;
  if (cron.daysRestricted) return dom;
  if (cron.weekdaysRestricted) return dow;
  return true;
};

/** First run strictly after `afterMs` (epoch ms), or null if none within 5 years (e.g. Feb 30). */
export const nextRun = (expression: string | Cron, afterMs: number): number | null => {
  const cron = typeof expression === "string" ? parseCron(expression) : expression;
  const date = new Date(afterMs);
  date.setUTCSeconds(0, 0);
  date.setUTCMinutes(date.getUTCMinutes() + 1);
  const limit = afterMs + 5 * 366 * 24 * 60 * 60 * 1000;
  while (date.getTime() <= limit) {
    if (!cron.months.has(date.getUTCMonth() + 1)) {
      date.setUTCMonth(date.getUTCMonth() + 1, 1);
      date.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(cron, date)) {
      date.setUTCDate(date.getUTCDate() + 1);
      date.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!cron.hours.has(date.getUTCHours())) {
      date.setUTCHours(date.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (!cron.minutes.has(date.getUTCMinutes())) {
      date.setUTCMinutes(date.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    return date.getTime();
  }
  return null;
};
