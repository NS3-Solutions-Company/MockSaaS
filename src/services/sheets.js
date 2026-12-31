// Google Sheets v4: reading, updating, appending and clearing values, and adding sheets.
import { ApiError, google, missing } from '../api.js';

export const { unauthenticated, failure } = google;
export const claims = (/** @type {string[]} */ path) => path[0] === 'v4' && path[1] === 'spreadsheets';

/** Seed: `{ spreadsheets: [{ id, title, sheets: { Orders: [['id', 'total'], [1, 20]] } }] }` */
export function seed(/** @type {any} */ { spreadsheets = [] }, /** @type {import('../api.js').Context} */ ctx) {
  return { spreadsheets: spreadsheets.map((/** @type {any} */ s) => ({ id: s.id ?? ctx.id('sheet_'), title: s.title ?? 'Untitled', sheets: Object.entries(s.sheets ?? { Sheet1: [] }).map(([title, rows], i) => ({ sheetId: i, title, rows })) })) };
}

const column = (/** @type {string} */ letters) => [...letters.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
const letters = (/** @type {number} */ n) => { let s = ''; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const empty = (/** @type {any} */ v) => v === undefined || v === null || v === '';

/** What typing a value into the cell would store. Formulas are kept as text because nothing here calculates. */
function typed(/** @type {any} */ v) {
  if (typeof v !== 'string') return v;
  if (/^(true|false)$/i.test(v)) return v.toLowerCase() === 'true';
  return v.trim() !== '' && /^-?[\d,]*\.?\d+$/.test(v) ? Number(v.replaceAll(',', '')) : v;
}

export function route(/** @type {import('../api.js').Request} */ { method, path, query, body }, /** @type {import('../api.js').Context} */ ctx) {
  const [, , target, area, rawRange] = path;
  const [id, action] = (target ?? '').split(':');
  const db = ctx.state.sheets.spreadsheets;
  const book = () => { const b = db.find((/** @type {any} */ s) => s.id === id); if (!b) throw new ApiError(404, 'Requested entity was not found.'); return b; };
  const [range, verb] = rawRange ? (rawRange.match(/^(.*?)(?::(append|clear))?$/)?.slice(1) ?? []) : [];

  const parse = (/** @type {string} */ text) => {
    const bad = () => new ApiError(400, `Unable to parse range: ${text}`);
    const [, quoted, plain, cells] = text.match(/^(?:'((?:[^']|'')+)'|([^!']+?))?(?:!(.+))?$/) ?? [];
    let name = quoted?.replaceAll("''", "'") ?? plain;
    let a1 = cells;
    const sheets = book().sheets;
    // `A1:B2` without a sheet name means the first sheet.
    if (!a1 && name && !sheets.some((/** @type {any} */ s) => s.title === name) && /^[A-Z]{1,3}\d*(:[A-Z]{1,3}\d*)?$/i.test(name)) { a1 = name; name = sheets[0].title; }
    const sheet = name ? sheets.find((/** @type {any} */ s) => s.title === name) : sheets[0];
    if (!sheet) throw bad();
    if (!a1) return { sheet, top: 0, left: 0, bottom: Infinity, right: Infinity };
    const m = a1.match(/^([A-Z]{1,3})?(\d+)?(?::([A-Z]{1,3})?(\d+)?)?$/i);
    if (!m) throw bad();
    const top = m[2] ? Number(m[2]) - 1 : 0;
    const left = m[1] ? column(m[1]) : 0;
    const many = a1.includes(':');
    return { sheet, top, left, bottom: many ? (m[4] ? Number(m[4]) - 1 : Infinity) : top, right: many ? (m[3] ? column(m[3]) : Infinity) : left };
  };
  const name = (/** @type {any} */ r, /** @type {any[][]} */ rows, from = r.top) => {
    const width = Math.max(1, ...rows.map((x) => x.length));
    const title = /^\w+$/.test(r.sheet.title) ? r.sheet.title : `'${r.sheet.title.replaceAll("'", "''")}'`;
    return `${title}!${letters(r.left)}${from + 1}:${letters(r.left + width - 1)}${from + Math.max(1, rows.length)}`;
  };
  const read = (/** @type {string} */ text) => {
    const r = parse(text);
    const raw = query.get('valueRenderOption') === 'UNFORMATTED_VALUE' || query.get('valueRenderOption') === 'FORMULA';
    /** @type {any[][]} */
    const rows = r.sheet.rows.slice(r.top, r.bottom + 1).map((/** @type {any[]} */ row) => {
      const cells = row.slice(r.left, r.right + 1).map((v) => (empty(v) ? '' : raw ? v : typeof v === 'boolean' ? String(v).toUpperCase() : String(v)));
      while (cells.length && cells.at(-1) === '') cells.pop();
      return cells;
    });
    // Google leaves out empty rows and cells at the end, so rows can be shorter than the header. Code that assumes otherwise breaks.
    while (rows.length && !rows.at(-1)?.length) rows.pop();
    return { range: name(r, rows), majorDimension: 'ROWS', ...(rows.length && { values: rows }) };
  };
  const write = (/** @type {any} */ r, /** @type {number} */ from, /** @type {any[][]} */ values, /** @type {string | null} */ how) => {
    if (!['RAW', 'USER_ENTERED'].includes(how ?? '')) throw new ApiError(400, "'valueInputOption' is required but not specified");
    if (!Array.isArray(values) || !values.every(Array.isArray)) throw new ApiError(400, "Invalid value at 'data.values' (type.googleapis.com/google.protobuf.ListValue)");
    if (from + values.length - 1 > r.bottom) throw new ApiError(400, `Requested writing within range [${range}], but tried writing to row [${r.bottom + 2}]`);
    values.forEach((row, i) => {
      const at = (r.sheet.rows[from + i] ??= []);
      row.forEach((v, j) => { if (v !== null) at[r.left + j] = how === 'USER_ENTERED' ? typed(v) : v; });
    });
    for (let i = 0; i < r.sheet.rows.length; i++) r.sheet.rows[i] ??= [];
    return { spreadsheetId: id, updatedRange: name(r, values, from), updatedRows: values.length, updatedColumns: Math.max(0, ...values.map((x) => x.length)), updatedCells: values.flat().length };
  };
  const view = (/** @type {any} */ b) => ({ spreadsheetId: b.id, properties: { title: b.title, locale: 'en_US', timeZone: 'Etc/UTC' }, sheets: b.sheets.map((/** @type {any} */ s, /** @type {number} */ index) => ({ properties: { sheetId: s.sheetId, title: s.title, index, sheetType: 'GRID', gridProperties: { rowCount: Math.max(1000, s.rows.length), columnCount: 26 } } })), spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${b.id}/edit` });

  /** @type {Record<string, [string, () => import('../api.js').Reply]>} */
  const operations = {
    'POST /': ['spreadsheets.create', () => { const b = seed({ spreadsheets: [{ title: body.properties?.title, sheets: Object.fromEntries((body.sheets ?? [{ properties: { title: 'Sheet1' } }]).map((/** @type {any} */ s) => [s.properties.title, []])) }] }, ctx).spreadsheets[0]; db.push(b); return { body: view(b) }; }],
    'GET /*': ['spreadsheets.get', () => ({ body: view(book()) })],
    'POST /*:batchUpdate': ['spreadsheets.batchUpdate', () => {
      const b = book();
      const next = structuredClone(b.sheets);
      const replies = (body.requests ?? []).map((/** @type {any} */ r) => {
        const [kind] = Object.keys(r);
        if (kind === 'addSheet') {
          const { title } = r.addSheet.properties;
          if (next.some((/** @type {any} */ s) => s.title === title)) throw new ApiError(400, `Invalid requests[0].addSheet: A sheet with the name "${title}" already exists. Please enter another name.`);
          const s = { sheetId: Math.max(-1, ...next.map((/** @type {any} */ x) => x.sheetId)) + 1, title, rows: [] };
          next.push(s);
          return { addSheet: { properties: { sheetId: s.sheetId, title } } };
        }
        if (kind === 'deleteSheet') { const at = next.findIndex((/** @type {any} */ s) => s.sheetId === r.deleteSheet.sheetId); if (at < 0) throw new ApiError(400, `Invalid requests[0].deleteSheet: No sheet with id: ${r.deleteSheet.sheetId}`); next.splice(at, 1); return {}; }
        if (kind === 'deleteDimension' && r.deleteDimension.range.dimension === 'ROWS') { const { sheetId, startIndex, endIndex } = r.deleteDimension.range; next.find((/** @type {any} */ s) => s.sheetId === sheetId)?.rows.splice(startIndex, endIndex - startIndex); return {}; }
        throw missing(`the Sheets request "${kind}"`);
      });
      b.sheets = next; // all or nothing, like the real batchUpdate
      return { body: { spreadsheetId: id, replies } };
    }],
    'GET /*/values/*': ['values.get', () => ({ body: read(range) })],
    'GET /*/values:batchGet': ['values.batchGet', () => ({ body: { spreadsheetId: id, valueRanges: query.getAll('ranges').map(read) } })],
    'PUT /*/values/*': ['values.update', () => { const r = parse(range); return { body: write({ ...r, bottom: r.bottom === r.top ? Infinity : r.bottom }, r.top, body.values, query.get('valueInputOption')) }; }],
    'POST /*/values/*:append': ['values.append', () => {
      const r = parse(range);
      let last = r.sheet.rows.length;
      while (last > r.top && !r.sheet.rows[last - 1]?.some((/** @type {any} */ v) => !empty(v))) last--;
      return { body: { spreadsheetId: id, ...(last > r.top && { tableRange: name(r, r.sheet.rows.slice(r.top, last)) }), updates: write({ ...r, bottom: Infinity }, Math.max(last, r.top), body.values, query.get('valueInputOption')) } };
    }],
    'POST /*/values/*:clear': ['values.clear', () => { const r = parse(range); for (const row of r.sheet.rows.slice(r.top, r.bottom + 1)) for (let c = r.left; c <= Math.min(r.right, row.length - 1); c++) row[c] = ''; return { body: { spreadsheetId: id, clearedRange: range } }; }],
  };
  const key = `${method} /${id ? '*' : ''}${action ? `:${action}` : ''}${area ? `/${area}` : ''}${range ? '/*' : ''}${verb ? `:${verb}` : ''}`;
  return Object.hasOwn(operations, key) ? { operation: operations[key][0], run: operations[key][1] } : null;
}
