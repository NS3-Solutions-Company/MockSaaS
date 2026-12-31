// Notion: pages, databases (data sources) with typed properties and filters, blocks and search.
import { ApiError, missing, page } from '../api.js';

const CODE = /** @type {Record<number, string>} */ ({ 400: 'validation_error', 401: 'unauthorized', 404: 'object_not_found', 409: 'conflict_error', 429: 'rate_limited' });
export const claims = (/** @type {string[]} */ path, /** @type {any} */ headers) => path[0] === 'v1' && 'notion-version' in headers;
export const unauthenticated = () => new ApiError(401, 'API token is invalid.');
export const failure = (/** @type {ApiError} */ e) => ({ status: e.status, body: { object: 'error', status: e.status, code: e.extra.code ?? CODE[e.status] ?? 'internal_server_error', message: e.message } });

const text = (/** @type {any} */ s) => [{ type: 'text', text: { content: String(s), link: null }, plain_text: String(s), annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }, href: null }];
const plain = (/** @type {any[]} */ rich) => (rich ?? []).map((r) => r.plain_text ?? r.text?.content ?? '').join('');

/** 'Ravi' in a title column → the object Notion uses for it. */
const wrap = (/** @type {string} */ type, /** @type {any} */ v) => ['title', 'rich_text'].includes(type) ? text(v) : type === 'select' || type === 'status' ? { name: v } : type === 'multi_select' ? v.map((/** @type {string} */ name) => ({ name })) : type === 'date' ? { start: v, end: null, time_zone: null } : v;
/** And back, for filters and sorting. */
const value = (/** @type {any} */ p) => { const v = p[p.type]; return ['title', 'rich_text'].includes(p.type) ? plain(v) : ['select', 'status'].includes(p.type) ? v?.name ?? null : p.type === 'multi_select' ? (v ?? []).map((/** @type {any} */ o) => o.name) : p.type === 'date' ? v?.start ?? null : v ?? null; };

function check(/** @type {any} */ db, /** @type {any} */ given) {
  return Object.fromEntries(Object.entries(given ?? {}).map(([name, raw]) => {
    const type = db.schema[name];
    if (!type) throw new ApiError(400, `${name} is not a property that exists.`);
    const sent = /** @type {any} */ (raw);
    if (!(type in sent)) throw new ApiError(400, `${name} is expected to be ${type}.`);
    let v = sent[type];
    const wrong = type === 'number' ? v !== null && typeof v !== 'number' : type === 'checkbox' ? typeof v !== 'boolean' : ['title', 'rich_text', 'multi_select'].includes(type) && !Array.isArray(v);
    if (wrong) throw new ApiError(400, `body failed validation: body.properties.${name}.${type} should be ${type === 'number' ? 'a number or `null`' : type === 'checkbox' ? 'a boolean' : 'an array'}, instead was \`${JSON.stringify(v)}\`.`);
    if (['title', 'rich_text'].includes(type)) v = v.flatMap((/** @type {any} */ r) => { if ((r.text?.content?.length ?? 0) > 2000) throw new ApiError(400, `body failed validation: body.properties.${name}.${type}[0].text.content.length should be ≤ \`2000\`, instead was \`${r.text.content.length}\`.`); return text(r.text?.content ?? r.plain_text ?? ''); });
    return [name, { id: name, type, [type]: v }];
  }));
}

function make(/** @type {any} */ parent, /** @type {any} */ properties, /** @type {any} */ ctx) {
  const now = new Date().toISOString();
  const id = `00000000-0000-4000-8000-${ctx.id('').padStart(12, '0')}`;
  return { object: 'page', id, created_time: now, last_edited_time: now, archived: false, in_trash: false, parent, properties, url: `https://www.notion.so/${id.replaceAll('-', '')}` };
}

/** Seed: `{ databases: [{ id, title, properties: { Name: 'title', Amount: 'number' }, rows: [{ Name: 'Ravi', Amount: 3 }] }] }` */
export function seed(/** @type {any} */ { databases = [] }, /** @type {import('../api.js').Context} */ ctx) {
  const state = { databases: /** @type {any[]} */ ([]), pages: /** @type {any[]} */ ([]), blocks: /** @type {Record<string, any[]>} */ ({}) };
  for (const d of databases) {
    const schema = d.properties ?? { Name: 'title' };
    const db = { id: d.id ?? ctx.id('db-'), title: d.title ?? 'Untitled', schema };
    state.databases.push(db);
    for (const row of d.rows ?? []) state.pages.push(make({ type: 'data_source_id', data_source_id: db.id, database_id: db.id }, complete(db, check(db, Object.fromEntries(Object.entries(row).map(([k, v]) => [k, { [schema[k]]: wrap(schema[k], v) }])))), ctx));
  }
  return state;
}
/** Notion returns every property of the database, including the empty ones. */
const complete = (/** @type {any} */ db, /** @type {any} */ props) => Object.fromEntries(Object.entries(db.schema).map(([name, type]) => [name, props[name] ?? { id: name, type, [String(type)]: ['title', 'rich_text', 'multi_select'].includes(String(type)) ? [] : type === 'checkbox' ? false : null }]));

/** @returns {boolean} */
function matches(/** @type {any} */ p, /** @type {any} */ f, /** @type {any} */ db) {
  if (f.and) return f.and.every((/** @type {any} */ x) => matches(p, x, db));
  if (f.or) return f.or.some((/** @type {any} */ x) => matches(p, x, db));
  const type = db.schema[f.property];
  if (!type) throw new ApiError(400, `Could not find property with name or id: ${f.property}`);
  const test = f[type];
  if (!test) throw new ApiError(400, `database property ${type} does not match filter ${Object.keys(f).find((k) => k !== 'property' && k !== 'type')}`);
  const v = value(p.properties[f.property]);
  const low = (/** @type {any} */ x) => (typeof x === 'string' ? x.toLowerCase() : x);
  return Object.entries(test).every(([op, wanted]) => {
    const w = /** @type {any} */ (wanted);
    switch (op) {
      case 'equals': return low(v) === low(w);
      case 'does_not_equal': return low(v) !== low(w);
      case 'contains': return Array.isArray(v) ? v.includes(w) : String(v ?? '').toLowerCase().includes(String(w).toLowerCase());
      case 'does_not_contain': return !(Array.isArray(v) ? v.includes(w) : String(v ?? '').toLowerCase().includes(String(w).toLowerCase()));
      case 'starts_with': return String(v ?? '').toLowerCase().startsWith(String(w).toLowerCase());
      case 'ends_with': return String(v ?? '').toLowerCase().endsWith(String(w).toLowerCase());
      case 'is_empty': return v === null || v === '' || (Array.isArray(v) && !v.length);
      case 'is_not_empty': return !(v === null || v === '' || (Array.isArray(v) && !v.length));
      case 'greater_than': case 'after': return v !== null && v > w;
      case 'less_than': case 'before': return v !== null && v < w;
      case 'greater_than_or_equal_to': case 'on_or_after': return v !== null && v >= w;
      case 'less_than_or_equal_to': case 'on_or_before': return v !== null && v <= w;
      default: throw missing(`the Notion filter "${op}"`);
    }
  });
}

export function route(/** @type {import('../api.js').Request} */ { method, path: [, kind, id, action], query, body }, /** @type {import('../api.js').Context} */ ctx) {
  const db = ctx.state.notion;
  const lost = (/** @type {string} */ what) => new ApiError(404, `Could not find ${what} with ID: ${id}. Make sure the relevant pages and databases are shared with your integration.`);
  const base = (/** @type {string} */ wanted = id) => { const d = db.databases.find((/** @type {any} */ x) => x.id === wanted); if (!d) throw lost('database'); return d; };
  const find = () => { const p = db.pages.find((/** @type {any} */ x) => x.id === id); if (!p) throw lost('page'); return p; };
  const list = (/** @type {any[]} */ all, /** @type {any} */ from = body) => { const { rows, next } = page(all, from.page_size, from.start_cursor); return { body: { object: 'list', results: rows, has_more: !!next, next_cursor: next ?? null, type: 'page_or_data_source' } }; };
  const view = (/** @type {any} */ d, object = 'database') => ({ object, id: d.id, title: text(d.title), properties: Object.fromEntries(Object.entries(d.schema).map(([name, type]) => [name, { id: name, name, type, [String(type)]: {} }])), data_sources: [{ id: d.id, name: d.title }] });
  const block = (/** @type {any} */ b) => ({ object: 'block', id: `10000000-0000-4000-8000-${ctx.id('').padStart(12, '0')}`, has_children: false, archived: false, ...b, type: b.type ?? Object.keys(b).find((k) => k !== 'object') });
  const search = () => {
    const d = base();
    let rows = db.pages.filter((/** @type {any} */ p) => p.parent.database_id === d.id && !p.archived && (!body.filter || matches(p, body.filter, d)));
    for (const s of [...(body.sorts ?? [])].reverse()) rows = rows.toSorted((/** @type {any} */ a, /** @type {any} */ b) => { const [x, y] = [a, b].map((p) => s.timestamp ? p[s.timestamp] : value(p.properties[s.property])); return (x < y ? -1 : x > y ? 1 : 0) * (s.direction === 'descending' ? -1 : 1); });
    return list(rows);
  };
  /** @type {Record<string, [string, () => import('../api.js').Reply]>} */
  const operations = {
    'POST pages': ['pages.create', () => {
      const parent = body.parent?.data_source_id ?? body.parent?.database_id;
      const d = parent ? base(parent) : { schema: { title: 'title' } };
      const p = make(parent ? { type: 'data_source_id', data_source_id: parent, database_id: parent } : body.parent, complete(d, check(d, body.properties)), ctx);
      if (body.children?.length > 100) throw new ApiError(400, `body failed validation: body.children.length should be ≤ \`100\`, instead was \`${body.children.length}\`.`);
      db.pages.push(p);
      db.blocks[p.id] = (body.children ?? []).map(block);
      return { body: p };
    }],
    'GET pages/*': ['pages.retrieve', () => ({ body: find() })],
    'PATCH pages/*': ['pages.update', () => {
      const p = find();
      if (p.archived && !(body.archived === false || body.in_trash === false)) throw new ApiError(400, "Can't edit block that is archived. You must unarchive the block before editing.");
      if (body.properties) Object.assign(p.properties, check(p.parent.database_id ? base(p.parent.database_id) : { schema: { title: 'title' } }, body.properties));
      if ('archived' in body || 'in_trash' in body) p.archived = p.in_trash = body.archived ?? body.in_trash;
      p.last_edited_time = new Date().toISOString();
      return { body: p };
    }],
    'GET databases/*': ['databases.retrieve', () => ({ body: view(base()) })],
    'GET data_sources/*': ['dataSources.retrieve', () => ({ body: view(base(), 'data_source') })],
    'POST databases/*/query': ['databases.query', search],
    'POST data_sources/*/query': ['dataSources.query', search],
    'GET blocks/*/children': ['blocks.children.list', () => { find(); return list(db.blocks[id] ?? [], Object.fromEntries(query)); }],
    'PATCH blocks/*/children': ['blocks.children.append', () => { find(); const added = body.children.map(block); (db.blocks[id] ??= []).push(...added); return { body: { object: 'list', results: added, has_more: false, next_cursor: null } }; }],
    'POST search': ['search', () => { const q = String(body.query ?? '').toLowerCase(); return list(db.pages.filter((/** @type {any} */ p) => !p.archived && Object.values(p.properties).some((/** @type {any} */ x) => x.type === 'title' && plain(x.title).toLowerCase().includes(q)))); }],
  };
  const key = `${method} ${[kind, id && '*', action].filter(Boolean).join('/')}`;
  return Object.hasOwn(operations, key) ? { operation: operations[key][0], run: operations[key][1] } : null;
}
