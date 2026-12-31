// Google Calendar v3: events and free/busy for any number of calendars.
import { ApiError, google, missing, page } from '../api.js';

export const { unauthenticated, failure } = google;
export const claims = (/** @type {string[]} */ path) => path[0] === 'calendar';

const start = (/** @type {any} */ e) => Date.parse(e.start.dateTime ?? `${e.start.date}T00:00:00Z`);
const end = (/** @type {any} */ e) => Date.parse(e.end.dateTime ?? `${e.end.date}T00:00:00Z`);

function make(/** @type {any} */ body, /** @type {import('../api.js').Context} */ ctx) {
  for (const side of ['start', 'end']) {
    const at = body[side];
    if (!at?.dateTime && !at?.date) throw new ApiError(400, `Missing ${side} time.`, { code: 'required' });
    // Without an offset or a timeZone the same text means a different moment on every machine.
    if (at.dateTime && !/(Z|[+-]\d\d:?\d\d)$/i.test(at.dateTime) && !at.timeZone) throw new ApiError(400, `Missing time zone definition for ${side} time.`, { code: 'required' });
  }
  if (body.recurrence) throw missing('recurring events');
  if (end(body) < start(body)) throw new ApiError(400, 'The specified time range is empty.', { code: 'timeRangeEmpty' });
  const now = new Date().toISOString();
  const id = body.id ?? ctx.id('evt');
  return { kind: 'calendar#event', id, status: 'confirmed', htmlLink: `https://www.google.com/calendar/event?eid=${id}`, created: now, updated: now, iCalUID: `${id}@google.com`, sequence: 0, ...body, attendees: body.attendees?.map((/** @type {any} */ a) => ({ responseStatus: 'needsAction', ...a })) };
}

/** Seed: `{ calendars: [{ id: 'primary', timeZone, events: [...] }] }` */
export const seed = (/** @type {any} */ { calendars = [{ id: 'primary' }] }, /** @type {import('../api.js').Context} */ ctx) => ({
  calendars: calendars.map((/** @type {any} */ c) => ({ id: c.id ?? 'primary', summary: c.summary ?? c.id ?? 'primary', timeZone: c.timeZone ?? 'UTC', events: (c.events ?? []).map((/** @type {any} */ e) => make(e, ctx)) })),
});

export function route(/** @type {import('../api.js').Request} */ { method, path, query, body }, /** @type {import('../api.js').Context} */ ctx) {
  const [, , top, calendarId, , id, verb] = path;
  const db = ctx.state.calendar.calendars;
  const calendar = (/** @type {string} */ wanted = calendarId) => { const c = db.find((/** @type {any} */ x) => x.id === wanted); if (!c) throw new ApiError(404, 'Not Found'); return c; };
  const find = () => {
    const e = calendar().events.find((/** @type {any} */ x) => x.id === id);
    if (!e) throw new ApiError(404, 'Not Found');
    return e;
  };
  const time = (/** @type {string} */ key) => {
    const v = query.get(key);
    if (v === null) return null;
    if (!/T.*(Z|[+-]\d\d:\d\d)$/i.test(v) || Number.isNaN(Date.parse(v))) throw new ApiError(400, 'Bad Request', { code: 'badRequest' });
    return Date.parse(v);
  };
  /** @type {Record<string, [string, () => import('../api.js').Reply]>} */
  const operations = {
    'GET events': ['events.list', () => {
      const [from, to, q] = [time('timeMin'), time('timeMax'), query.get('q')?.toLowerCase()];
      let all = calendar().events.filter((/** @type {any} */ e) => (e.status !== 'cancelled' || query.get('showDeleted') === 'true') && (from === null || end(e) > from) && (to === null || start(e) < to) && (!q || JSON.stringify([e.summary, e.description, e.location, e.attendees]).toLowerCase().includes(q)));
      if (query.get('orderBy') === 'startTime') {
        if (query.get('singleEvents') !== 'true') throw new ApiError(400, 'The requested ordering is not available for the particular query.', { code: 'badRequest' });
        all = all.toSorted((/** @type {any} */ a, /** @type {any} */ b) => start(a) - start(b));
      }
      const { rows, next } = page(all, query.get('maxResults') ?? 250, query.get('pageToken'), 2500);
      return { body: { kind: 'calendar#events', summary: calendar().summary, timeZone: calendar().timeZone, items: rows, ...(next && { nextPageToken: next }) } };
    }],
    'POST events': ['events.insert', () => {
      if (body.id && calendar().events.some((/** @type {any} */ e) => e.id === body.id)) throw new ApiError(409, 'The requested identifier already exists.');
      const e = make(body, ctx);
      calendar().events.push(e);
      return { body: e };
    }],
    'GET events/*': ['events.get', () => ({ body: find() })],
    'PATCH events/*': ['events.patch', () => { const e = find(); Object.assign(e, make({ ...e, ...body, id: e.id }, ctx), { created: e.created, sequence: e.sequence + 1 }); return { body: e }; }],
    'PUT events/*': ['events.update', () => { const e = find(); const next = make({ ...body, id: e.id }, ctx); for (const k of Object.keys(e)) delete e[k]; Object.assign(e, next); return { body: e }; }],
    'DELETE events/*': ['events.delete', () => { const e = find(); if (e.status === 'cancelled') throw new ApiError(410, 'Resource has been deleted'); e.status = 'cancelled'; return { status: 204 }; }],
    'POST freeBusy': ['freebusy.query', () => {
      const [from, to] = [Date.parse(body.timeMin), Date.parse(body.timeMax)];
      const calendars = Object.fromEntries((body.items ?? []).map((/** @type {any} */ { id: wanted }) => {
        const c = db.find((/** @type {any} */ x) => x.id === wanted);
        if (!c) return [wanted, { errors: [{ domain: 'global', reason: 'notFound' }], busy: [] }];
        const busy = c.events.filter((/** @type {any} */ e) => e.status !== 'cancelled' && e.transparency !== 'transparent' && end(e) > from && start(e) < to).toSorted((/** @type {any} */ a, /** @type {any} */ b) => start(a) - start(b));
        return [wanted, { busy: busy.map((/** @type {any} */ e) => ({ start: new Date(start(e)).toISOString(), end: new Date(end(e)).toISOString() })) }];
      }));
      return { body: { kind: 'calendar#freeBusy', timeMin: body.timeMin, timeMax: body.timeMax, calendars } };
    }],
  };
  const key = top === 'freeBusy' ? `${method} freeBusy` : top === 'calendars' && path[4] === 'events' && !verb ? `${method} events${id ? '/*' : ''}` : '';
  return Object.hasOwn(operations, key) ? { operation: operations[key][0], run: operations[key][1] } : null;
}
