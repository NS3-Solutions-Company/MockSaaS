// Airtable: records in tables, with the limits that catch people out (10 records a request, empty fields left out).
import { ApiError, missing, page } from '../api.js';

const TYPE = /** @type {Record<number, string>} */ ({ 401: 'AUTHENTICATION_REQUIRED', 404: 'NOT_FOUND', 422: 'INVALID_REQUEST_UNKNOWN', 429: 'RATE_LIMIT_REACHED' });
export const claims = (/** @type {string[]} */ path) => path[0] === 'v0';
export const unauthenticated = () => new ApiError(401, 'Authentication required');
export const failure = (/** @type {ApiError} */ e) => ({ status: e.status, body: { error: { type: e.extra.code ?? TYPE[e.status] ?? 'SERVER_ERROR', message: e.message } } });

const tidy = (/** @type {any} */ fields) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== '' && v !== false && !(Array.isArray(v) && !v.length)));
const make = (/** @type {any} */ fields, /** @type {any} */ ctx) => ({ id: `rec${ctx.id('').padStart(14, '0')}`, createdTime: new Date().toISOString(), fields: tidy(fields) });

/** Seed: `{ bases: [{ id: 'appShop', tables: { Orders: { fields: ['Name', 'Total'], records: [{ Name: 'A' }] } } }] }` */
export const seed = (/** @type {any} */ { bases = [] }, /** @type {import('../api.js').Context} */ ctx) => ({
  bases: bases.map((/** @type {any} */ b) => ({ id: b.id ?? ctx.id('app'), tables: Object.entries(b.tables ?? {}).map(([name, t], i) => ({ id: t.id ?? `tbl${i + 1}`, name, fields: t.fields ?? [...new Set((t.records ?? []).flatMap(Object.keys))], records: (t.records ?? []).map((/** @type {any} */ r) => make(r, ctx)) })) })),
});

/** The formulas people actually filter with. Anything else is refused, never half-understood. */
export function formula(/** @type {string} */ source) {
  const tokens = [...source.matchAll(/\s*(?:(\{[^}]+\})|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\d+(?:\.\d+)?)|(!=|>=|<=|[=<>(),&+*/-])|([A-Za-z_]+))/gy)];
  if (tokens.map((t) => t[0]).join('') !== source.trimEnd()) throw new ApiError(422, 'The formula for filtering records is invalid.', { code: 'INVALID_FILTER_BY_FORMULA' });
  let at = 0;
  const peek = () => tokens[at]?.[0].trim();
  const bad = () => new ApiError(422, 'The formula for filtering records is invalid.', { code: 'INVALID_FILTER_BY_FORMULA' });
  const expect = (/** @type {string} */ t) => { if (peek() !== t) throw bad(); at++; };
  /** @type {Record<string, (...a: any[]) => any>} */
  const FUNCTIONS = { AND: (...a) => a.every(Boolean), OR: (...a) => a.some(Boolean), NOT: (a) => !a, LOWER: (a) => String(a ?? '').toLowerCase(), UPPER: (a) => String(a ?? '').toUpperCase(), FIND: (a, b) => String(b ?? '').indexOf(String(a)) + 1, SEARCH: (a, b) => String(b ?? '').toLowerCase().indexOf(String(a).toLowerCase()) + 1, BLANK: () => null, TRUE: () => true, FALSE: () => false, LEN: (a) => String(a ?? '').length, TRIM: (a) => String(a ?? '').trim(), RECORD_ID: () => null };
  /** @typedef {(r: any) => any} Fn @returns {Fn} */
  const atom = () => {
    const t = tokens[at++];
    if (!t) throw bad();
    if (t[1]) { const name = t[1].slice(1, -1); return Object.assign((/** @type {any} */ r) => r.fields[name], { field: name }); }
    if (t[2]) { const s = t[2].slice(1, -1).replace(/\\(.)/g, '$1'); return () => s; }
    if (t[3]) return () => Number(t[3]);
    if (t[4] === '(') { const e = compare(); expect(')'); return e; }
    if (!t[5]) throw bad();
    if (peek() !== '(') return (r) => r.fields[t[5]]; // a field name without spaces needs no braces
    const name = t[5].toUpperCase();
    if (!FUNCTIONS[name]) throw missing(`the Airtable function ${name}()`);
    at++;
    /** @type {Fn[]} */ const args = [];
    while (peek() !== ')') { args.push(compare()); if (peek() === ',') at++; else if (peek() !== ')') throw bad(); }
    at++;
    return name === 'RECORD_ID' ? (r) => r.id : (r) => FUNCTIONS[name](...args.map((a) => a(r)));
  };
  /** @returns {Fn} */
  const compare = () => {
    const left = atom();
    const op = peek();
    if (!op || !['=', '!=', '>', '<', '>=', '<='].includes(op)) { if (op && /^[&+*/-]$/.test(op)) throw missing(`"${op}" in an Airtable formula`); return left; }
    at++;
    const right = atom();
    // An empty field equals both BLANK() and ''.
    const norm = (/** @type {any} */ v) => (v === undefined || v === null || v === '' ? null : v === true ? 1 : v === false ? 0 : v);
    return (r) => { const [a, b] = [norm(left(r)), norm(right(r))]; return op === '=' ? a === b : op === '!=' ? a !== b : a !== null && b !== null && (op === '>' ? a > b : op === '<' ? a < b : op === '>=' ? a >= b : a <= b); };
  };
  const result = compare();
  if (at !== tokens.length) throw bad();
  return result;
}

export function route(/** @type {import('../api.js').Request} */ { method, path: [, baseId, tableId, id, extra], query, body }, /** @type {import('../api.js').Context} */ ctx) {
  if (!tableId || extra) return null;
  const table = () => { const t = ctx.state.airtable.bases.find((/** @type {any} */ b) => b.id === baseId)?.tables.find((/** @type {any} */ x) => x.id === tableId || x.name === tableId); if (!t) throw new ApiError(403, 'Invalid permissions, or the requested model was not found. Check that both your user and your token have the required permissions, and that the model names and/or ids are correct.', { code: 'INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND' }); return t; };
  const known = (/** @type {any} */ fields) => { const t = table(); for (const name of Object.keys(fields ?? {})) if (!t.fields.includes(name)) throw new ApiError(422, `Unknown field name: "${name}"`, { code: 'UNKNOWN_FIELD_NAME' }); return fields ?? {}; };
  const find = (/** @type {string} */ wanted = id) => { const r = table().records.find((/** @type {any} */ x) => x.id === wanted); if (!r) throw new ApiError(404, 'Record not found', { code: 'MODEL_ID_NOT_FOUND' }); return r; };
  const many = (/** @type {any[]} */ all) => { if (all.length > 10) throw new ApiError(422, 'Too many records: you can only create, update or delete up to 10 records per request.', { code: 'INVALID_RECORDS' }); return all; };
  const list = (/** @type {any} */ o) => {
    let rows = table().records;
    if (o.filterByFormula) rows = rows.filter(formula(o.filterByFormula));
    for (const s of [...(o.sort ?? [])].reverse()) { known({ [s.field]: 1 }); rows = rows.toSorted((/** @type {any} */ a, /** @type {any} */ b) => { const [x, y] = [a.fields[s.field] ?? '', b.fields[s.field] ?? '']; return (x < y ? -1 : x > y ? 1 : 0) * (s.direction === 'desc' ? -1 : 1); }); }
    if (o.maxRecords) rows = rows.slice(0, Number(o.maxRecords));
    const cut = page(rows, o.pageSize ?? 100, o.offset);
    const only = o.fields ? Object.keys(known(Object.fromEntries(o.fields.map((/** @type {string} */ f) => [f, 1])))) : null;
    return { body: { records: cut.rows.map((r) => (only ? { ...r, fields: Object.fromEntries(Object.entries(r.fields).filter(([k]) => only.includes(k))) } : r)), ...(cut.next && { offset: cut.next }) } };
  };
  const change = (/** @type {any} */ r, /** @type {any} */ fields) => { r.fields = tidy(method === 'PUT' ? known(fields) : { ...r.fields, ...known(fields) }); return r; };
  /** @type {Record<string, [string, () => import('../api.js').Reply]>} */
  const operations = {
    'GET all': ['records.list', () => {
      const sort = [];
      for (let i = 0; query.has(`sort[${i}][field]`); i++) sort.push({ field: query.get(`sort[${i}][field]`), direction: query.get(`sort[${i}][direction]`) });
      return list({ ...Object.fromEntries(query), sort, ...(query.has('fields[]') && { fields: query.getAll('fields[]') }) });
    }],
    'POST listRecords': ['records.list', () => list(body)],
    'GET one': ['records.get', () => ({ body: find() })],
    'POST all': ['records.create', () => {
      const made = many(body.records ?? [body]).map((/** @type {any} */ r) => make(known(r.fields), ctx));
      table().records.push(...made);
      return { body: body.records ? { records: made } : made[0] };
    }],
    'PATCH all': ['records.update', () => {
      const rows = many(body.records ?? []);
      const merge = body.performUpsert?.fieldsToMergeOn;
      if (!merge) return { body: { records: rows.map((r) => [find(r.id), r.fields]).map(([r, f]) => change(r, f)) } };
      /** @type {string[]} */ const createdRecords = [];
      const records = rows.map((r) => {
        const hits = table().records.filter((/** @type {any} */ x) => merge.every((/** @type {string} */ f) => x.fields[f] === known(r.fields)[f]));
        if (hits.length > 1) throw new ApiError(422, 'Cannot upsert: more than one record matches the merge fields.', { code: 'INVALID_VALUE_FOR_COLUMN' });
        if (hits[0]) return change(hits[0], r.fields);
        const made = make(r.fields, ctx);
        table().records.push(made);
        createdRecords.push(made.id);
        return made;
      });
      return { body: { records, createdRecords, updatedRecords: records.map((r) => r.id).filter((x) => !createdRecords.includes(x)) } };
    }],
    'PATCH one': ['records.update', () => ({ body: change(find(), body.fields) })],
    'DELETE one': ['records.delete', () => { const t = table(); t.records.splice(t.records.indexOf(find()), 1); return { body: { id, deleted: true } }; }],
    'DELETE all': ['records.delete', () => { const t = table(); const rows = many(query.getAll('records[]')).map(find); for (const r of rows) t.records.splice(t.records.indexOf(r), 1); return { body: { records: rows.map((r) => ({ id: r.id, deleted: true })) } }; }],
  };
  operations['PUT all'] = operations['PATCH all'];
  operations['PUT one'] = operations['PATCH one'];
  const key = `${method} ${!id ? 'all' : id === 'listRecords' ? 'listRecords' : 'one'}`;
  return Object.hasOwn(operations, key) ? { operation: operations[key][0], run: operations[key][1] } : null;
}
