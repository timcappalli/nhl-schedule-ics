// Minimal RFC 5545 writer that emits event times in the venue's local time zone
// (DTSTART;TZID=...) along with matching VTIMEZONE definitions.

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const partsFormatters = new Map();
const offsetFormatters = new Map();
const nameFormatters = new Map();

function cached(map, tz, options) {
  if (!map.has(tz)) map.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, ...options }));
  return map.get(tz);
}

// Returns the canonical IANA name (e.g. US/Eastern -> America/New_York), or null if unknown.
function canonicalTimeZone(tz) {
  if (!tz) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

function pad(n, len = 2) {
  return String(n).padStart(len, '0');
}

function formatUtc(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

// Local wall-clock time in tz, as YYYYMMDDTHHMMSS.
function formatLocal(ms, tz) {
  const p = Object.fromEntries(
    cached(partsFormatters, tz, {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(ms)).map(({ type, value }) => [type, value])
  );
  return `${p.year}${p.month}${p.day}T${p.hour}${p.minute}${p.second}`;
}

// UTC offset of tz at the given instant, in minutes.
function offsetMinutes(ms, tz) {
  const name = cached(offsetFormatters, tz, { timeZoneName: 'longOffset' })
    .formatToParts(new Date(ms)).find(p => p.type === 'timeZoneName').value;
  const m = name.match(/GMT([+-])(\d{2}):?(\d{2})?/);
  if (!m) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0));
}

function formatOffset(minutes) {
  const abs = Math.abs(minutes);
  return `${minutes < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
}

function abbreviation(ms, tz) {
  const name = cached(nameFormatters, tz, { timeZoneName: 'short' })
    .formatToParts(new Date(ms)).find(p => p.type === 'timeZoneName').value;
  return /^(GMT|UTC)[+-]/.test(name) ? null : name;
}

// Offset transitions of tz between fromMs and toMs, located to the minute.
function findTransitions(tz, fromMs, toMs) {
  const transitions = [];
  let prev = offsetMinutes(fromMs, tz);
  for (let t = fromMs + DAY_MS; t <= toMs + DAY_MS; t += DAY_MS) {
    const cur = offsetMinutes(t, tz);
    if (cur === prev) continue;
    let lo = t - DAY_MS;
    let hi = t;
    while (hi - lo > 60 * 1000) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (offsetMinutes(mid, tz) === prev) lo = mid; else hi = mid;
    }
    // The transition is the first whole minute after lo (hi - lo <= 60s).
    const at = Math.floor(lo / 60000) * 60000 + 60000;
    transitions.push({ at, from: prev, to: cur });
    prev = cur;
  }
  return transitions;
}

// VTIMEZONE covering [fromMs, toMs]: an initial observance, then one per transition.
function buildVTimezone(tz, fromMs, toMs) {
  const year = new Date(fromMs).getUTCFullYear();
  const standardOffset = Math.min(
    offsetMinutes(Date.UTC(year, 0, 1), tz),
    offsetMinutes(Date.UTC(year, 6, 1), tz)
  );

  const observance = (at, from, to) => {
    const kind = to > standardOffset ? 'DAYLIGHT' : 'STANDARD';
    const tzname = abbreviation(at, tz);
    return [
      `BEGIN:${kind}`,
      // DTSTART of an observance is the local time just before it begins, i.e. in TZOFFSETFROM.
      `DTSTART:${formatUtc(at + from * 60 * 1000).replace('Z', '')}`,
      `TZOFFSETFROM:${formatOffset(from)}`,
      `TZOFFSETTO:${formatOffset(to)}`,
      ...(tzname ? [`TZNAME:${tzname}`] : []),
      `END:${kind}`,
    ];
  };

  const initial = offsetMinutes(fromMs, tz);
  return [
    'BEGIN:VTIMEZONE',
    `TZID:${tz}`,
    ...observance(fromMs, initial, initial),
    ...findTransitions(tz, fromMs, toMs).flatMap(({ at, from, to }) => observance(at, from, to)),
    'END:VTIMEZONE',
  ];
}

function escapeText(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

// Fold lines longer than 75 octets without splitting a UTF-8 character (RFC 5545 §3.1).
function foldLine(line) {
  const out = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of line) {
    const bytes = Buffer.byteLength(ch);
    const limit = out.length === 0 ? 75 : 74; // continuation lines start with a space
    if (currentBytes + bytes > limit) {
      out.push(current);
      current = '';
      currentBytes = 0;
    }
    current += ch;
    currentBytes += bytes;
  }
  out.push(current);
  return out.join('\r\n ');
}

function formatDuration({ hours = 0, minutes = 0 }) {
  return `PT${hours ? `${hours}H` : ''}${minutes ? `${minutes}M` : ''}`;
}

/**
 * @param {object} calendar
 * @param {string} calendar.productId
 * @param {string} calendar.calName
 * @param {Array<{uid: string, start: string, timeZone?: string, duration: {hours?: number, minutes?: number},
 *   title: string, location?: string, url?: string}>} calendar.events
 *   start is an ISO 8601 UTC instant; timeZone is an IANA name (falls back to UTC if missing/unknown).
 */
function createCalendar({ productId, calName, events }) {
  const dtstamp = formatUtc(Date.now());
  const ranges = new Map();

  const eventLines = events.flatMap(event => {
    const startMs = new Date(event.start).getTime();
    const durationMs = ((event.duration.hours || 0) * 60 + (event.duration.minutes || 0)) * 60 * 1000;
    const tz = canonicalTimeZone(event.timeZone);

    let dtstart;
    if (tz && tz !== 'UTC' && tz !== 'Etc/UTC') {
      dtstart = `DTSTART;TZID=${tz}:${formatLocal(startMs, tz)}`;
      const range = ranges.get(tz) ?? { from: startMs, to: startMs + durationMs };
      range.from = Math.min(range.from, startMs);
      range.to = Math.max(range.to, startMs + durationMs);
      ranges.set(tz, range);
    } else {
      dtstart = `DTSTART:${formatUtc(startMs)}`;
    }

    return [
      'BEGIN:VEVENT',
      `UID:${event.uid}`,
      `SUMMARY:${escapeText(event.title)}`,
      `DTSTAMP:${dtstamp}`,
      dtstart,
      ...(event.url ? [`URL:${event.url}`] : []),
      ...(event.location ? [`LOCATION:${escapeText(event.location)}`] : []),
      'STATUS:CONFIRMED',
      'X-MICROSOFT-CDO-BUSYSTATUS:FREE',
      'TRANSP:TRANSPARENT',
      `DURATION:${formatDuration(event.duration)}`,
      'END:VEVENT',
    ];
  });

  const timezoneLines = [...ranges.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    // Start each zone's coverage at a UTC midnight a day before its first event.
    .flatMap(([tz, { from, to }]) => buildVTimezone(tz, Math.floor(from / DAY_MS) * DAY_MS - DAY_MS, to + DAY_MS));

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'CALSCALE:GREGORIAN',
    `PRODID:${productId}`,
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText(calName)}`,
    'X-PUBLISHED-TTL:PT1H',
    ...timezoneLines,
    ...eventLines,
    'END:VCALENDAR',
  ];

  return lines.map(foldLine).join('\r\n') + '\r\n';
}

module.exports = { createCalendar };
