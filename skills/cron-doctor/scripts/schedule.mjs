// When a schedule should run: cron expressions with a time zone, and fixed intervals.
const MIN = 60_000;
const DAY = 86_400_000;
const ALIASES = { '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *' };
const NAMES = { month: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'], day: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] };
const WEEKDAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];

export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

function field(text, min, max, names, offset = 0) {
  const number = (part) => {
    const at = names?.indexOf(part.toLowerCase().slice(0, 3)) ?? -1;
    if (at >= 0) return at + offset;
    return /^\d+$/.test(part) ? Number(part) : NaN;
  };
  const values = new Set();
  for (const part of text.split(',')) {
    const [range, step, extra] = part.split('/');
    if (extra !== undefined || (step !== undefined && !/^[1-9]\d*$/.test(step))) return null;
    const [from, to] = range === '*' || range === '?' ? [min, max] : range.split('-').map(number);
    const last = to ?? (step === undefined ? from : max);
    if (!(from >= min && last <= max && from <= last)) return null;
    for (let value = from; value <= last; value += Number(step ?? 1)) values.add(value);
  }
  return values;
}

// Null when this is not a plain cron expression, so nobody works with a wrong plan.
export function parseCron(text) {
  let parts = (ALIASES[String(text).trim().toLowerCase()] ?? String(text)).trim().split(/\s+/);
  if (parts.length === 6 && parts[0] === '0') parts = parts.slice(1);
  if (parts.length !== 5) return null;
  const minutes = field(parts[0], 0, 59);
  const hours = field(parts[1], 0, 23);
  const days = field(parts[2], 1, 31);
  const months = field(parts[3], 1, 12, NAMES.month, 1);
  const weekdays = field(parts[4], 0, 7, NAMES.day);
  if (!minutes || !hours || !days || !months || !weekdays) return null;
  if (weekdays.has(7)) weekdays.add(0);
  return { parts, minutes: [...minutes].sort((a, b) => a - b), hours: [...hours].sort((a, b) => a - b), days, months, weekdays, anyDay: /^[*?]/.test(parts[2]), anyWeekday: /^[*?]/.test(parts[4]) };
}

const clocks = new Map();
function wallClock(time, zone) {
  if (!clocks.has(zone)) clocks.set(zone, new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }));
  const at = Object.fromEntries(clocks.get(zone).formatToParts(time).map((part) => [part.type, Number(part.value)]));
  return Date.UTC(at.year, at.month - 1, at.day, at.hour, at.minute);
}

function toTime(wall, zone) {
  const first = wall - (wallClock(wall, zone) - wall);
  return wall - (wallClock(first, zone) - first);
}

function onDay(cron, zone, day) {
  const date = new Date(day);
  const inMonth = cron.days.has(date.getUTCDate());
  const inWeek = cron.weekdays.has(date.getUTCDay());
  if (!cron.months.has(date.getUTCMonth() + 1) || !(cron.anyDay || cron.anyWeekday ? inMonth && inWeek : inMonth || inWeek)) return [];
  return cron.hours.flatMap((hour) => cron.minutes.map((minute) => toTime(day + (hour * 60 + minute) * MIN, zone)));
}

const dayOf = (time, zone) => Math.floor(wallClock(time, zone) / DAY) * DAY;

export function plannedBetween({ cron, zone }, from, to, limit = 5000) {
  const found = [];
  for (let day = dayOf(from, zone); day <= dayOf(to, zone) && found.length < limit; day += DAY) for (const time of onDay(cron, zone, day)) if (time >= from && time <= to) found.push(time);
  return found.slice(0, limit);
}

export function plannedBefore({ cron, zone }, time) {
  for (let day = dayOf(time, zone), tries = 0; tries < 1500; day -= DAY, tries += 1) {
    const last = onDay(cron, zone, day).filter((at) => at <= time).at(-1);
    if (last !== undefined) return last;
  }
  return null;
}

export function plannedAfter({ cron, zone }, time) {
  for (let day = dayOf(time, zone), tries = 0; tries < 1500; day += DAY, tries += 1) {
    const next = onDay(cron, zone, day).find((at) => at > time);
    if (next !== undefined) return next;
  }
  return null;
}

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export function span(ms) {
  const minutes = Math.max(1, Math.round(ms / MIN));
  if (minutes < 90) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h`;
  return plural(Math.round(minutes / 1440), 'day');
}

export function describeEvery(ms) {
  for (const [unit, size] of [['day', DAY], ['h', 60 * MIN], ['min', MIN]]) if (ms >= size && ms % size === 0) return ms === size ? `every ${{ day: 'day', h: 'hour', min: 'minute' }[unit]}` : `every ${ms / size} ${unit === 'day' ? 'days' : unit}`;
  return `every ${Math.round(ms / 1000)} s`;
}

export function describeCron(cron, zone) {
  const [minute, hour, day, month, weekday] = cron.parts;
  const raw = `\`${cron.parts.join(' ')}\` ${zone}`;
  if (month !== '*') return raw;
  const clock = (h) => `${String(h).padStart(2, '0')}:${String(cron.minutes[0]).padStart(2, '0')}`;
  const everyDay = day === '*' && weekday === '*';
  if (everyDay && hour === '*') {
    if (cron.minutes.length === 60) return 'every minute';
    if (/^(\*|0)\/\d+$/.test(minute) && 60 % cron.minutes.length === 0) return `every ${60 / cron.minutes.length} min`;
    return cron.minutes.length === 1 ? 'every hour' : `${cron.minutes.length} times an hour`;
  }
  if (cron.minutes.length !== 1) return raw;
  if (everyDay && cron.hours.length > 3) return `${cron.hours.length} times a day`;
  if (cron.hours.length > 3) return raw;
  const at = `at ${cron.hours.map(clock).join(', ')} ${zone}`;
  if (everyDay) return `daily ${at}`;
  if (day === '*' && cron.weekdays.size <= 3) return `${[...cron.weekdays].filter((d) => d < 7).map((d) => WEEKDAYS[d]).join(', ')} ${at}`;
  if (day === '*' && weekday === '1-5') return `Monday to Friday ${at}`;
  if (weekday === '*' && cron.days.size === 1) return `monthly on day ${[...cron.days][0]} ${at}`;
  return raw;
}
