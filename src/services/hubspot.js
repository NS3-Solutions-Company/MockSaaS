// HubSpot CRM objects. Records behave the same way whatever the object type.
import { ApiError } from '../api.js';

/** @typedef {import('../api.js').Context} Context */

const CATEGORY = /** @type {Record<number, string>} */ ({ 400: 'VALIDATION_ERROR', 401: 'INVALID_AUTHENTICATION', 404: 'OBJECT_NOT_FOUND', 409: 'CONFLICT', 429: 'RATE_LIMITS' });
export const claims = (/** @type {string[]} */ path) => path[0] === 'crm';
export const unauthenticated = () => new ApiError(401, 'Authentication credentials not found.');
export const failure = (/** @type {ApiError} */ e) => ({ status: e.status, body: { status: 'error', message: e.message, correlationId: '00000000-0000-4000-8000-000000000000', category: e.extra.code ?? CATEGORY[e.status] ?? 'INTERNAL_ERROR' } });

const TYPES = ['contacts', 'companies', 'deals', 'tickets'];

/** @returns {Record<string, any>} */
const stringify = (/** @type {any} */ props) => Object.fromEntries(Object.entries(props ?? {}).map(([k, v]) => [k, v === null ? null : String(v)]));

function create(/** @type {any[]} */ all, /** @type {any} */ properties, /** @type {Context} */ ctx, type = '') {
  const props = stringify(properties);
  if (type === 'contacts' && props.email) {
    props.email = props.email.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(props.email)) throw new ApiError(400, `Property values were not valid: Email address ${props.email} is invalid`);
    const existing = all.find((r) => r.properties.email === props.email);
    if (existing) throw new ApiError(409, `Contact already exists. Existing ID: ${existing.id}`);
  }
  const now = new Date().toISOString();
  const id = String(Number(ctx.id('')) + 1000);
  const record = { id, properties: { ...props, createdate: now, hs_object_id: id }, createdAt: now, updatedAt: now, archived: false };
  all.push(record);
  return record;
}

export function seed(/** @type {any} */ given, /** @type {Context} */ ctx) {
  /** @type {Record<string, any[]>} */ const db = {};
  for (const type of TYPES) {
    db[type] = [];
    for (const properties of given[type] ?? []) create(db[type], properties, ctx, type);
  }
  return db;
}

function matches(/** @type {any} */ record, /** @type {any} */ f) {
  const value = record.properties[f.propertyName] ?? null;
  const order = (/** @type {any} */ a, /** @type {any} */ b) => a !== '' && b !== '' && !isNaN(a) && !isNaN(b) ? Number(a) - Number(b) : String(a).localeCompare(String(b));
  const same = (/** @type {any} */ v) => value?.toLowerCase() === String(v).toLowerCase();
  switch (f.operator) {
    case 'EQ': return value !== null && same(f.value);
    case 'NEQ': return value === null || !same(f.value);
    case 'GT': return value !== null && order(value, f.value) > 0;
    case 'GTE': return value !== null && order(value, f.value) >= 0;
    case 'LT': return value !== null && order(value, f.value) < 0;
    case 'LTE': return value !== null && order(value, f.value) <= 0;
    case 'BETWEEN': return value !== null && order(value, f.value) >= 0 && order(value, f.highValue) <= 0;
    case 'IN': return value !== null && (f.values ?? []).some(same);
    case 'NOT_IN': return value === null || !(f.values ?? []).some(same);
    case 'HAS_PROPERTY': return value !== null;
    case 'NOT_HAS_PROPERTY': return value === null;
    default: throw new ApiError(400, `mocksaas does not support the search operator "${f.operator}"`, { code: 'mocksaas_not_implemented' });
  }
}

export function route(/** @type {import('../api.js').Request} */ { method, path, query, body }, /** @type {Context} */ ctx) {
  // Both /crm/v3/objects/contacts and the dated /crm/objects/2026-03/contacts are in use.
  const [type, id, extra] = path[1] === 'objects' ? path.slice(3) : path[2] === 'objects' ? path.slice(3) : [];
  if (!TYPES.includes(type) || extra) return null;
  /** @type {any[]} */ const all = ctx.state.hubspot[type];
  const wanted = (query.get('properties') ?? '').split(',').concat(query.getAll('properties')).filter(Boolean);
  const defaults = { contacts: ['email', 'firstname', 'lastname'], companies: ['name', 'domain'], deals: ['dealname', 'amount', 'dealstage', 'pipeline', 'closedate'], tickets: ['subject', 'content', 'hs_pipeline_stage'] }[type] ?? [];
  // HubSpot returns a short default set of properties unless you ask for more. Forgetting to ask is a common bug.
  const view = (/** @type {any} */ r, /** @type {string[]} */ props = wanted) => ({ ...r, properties: Object.fromEntries([...new Set([...(props.length ? props : defaults), 'createdate', 'hs_object_id'])].map((p) => [p, r.properties[p] ?? null])) });
  const find = () => {
    const key = query.get('idProperty') ?? 'hs_object_id';
    const found = all.find((r) => r.properties[key]?.toLowerCase() === id.toLowerCase());
    if (!found) throw new ApiError(404, 'resource not found');
    return found;
  };
  const page = (/** @type {any[]} */ rows, /** @type {number} */ limit, /** @type {number} */ start) => ({ rows: rows.slice(start, start + limit), paging: start + limit < rows.length ? { next: { after: String(start + limit) } } : undefined });

  /** @type {Record<string, [string, () => import('../api.js').Reply]>} */
  const operations = {
    'GET all': ['list', () => {
      const start = all.findIndex((r) => Number(r.id) > Number(query.get('after') ?? 0));
      const rest = start < 0 ? [] : all.slice(start);
      const limit = Math.min(Number(query.get('limit')) || 10, 100);
      const rows = rest.slice(0, limit);
      return { body: { results: rows.map((r) => view(r)), ...(rest.length > limit && { paging: { next: { after: rows.at(-1).id } } }) } };
    }],
    'POST all': ['create', () => ({ status: 201, body: create(all, body.properties, ctx, type) })],
    'POST search': ['search', () => {
      const groups = body.filterGroups ?? [];
      const text = String(body.query ?? '').toLowerCase();
      const found = all.filter((r) => (!groups.length || groups.some((/** @type {any} */ g) => g.filters.every((/** @type {any} */ f) => matches(r, f)))) && (!text || defaults.some((p) => r.properties[p]?.toLowerCase().includes(text))));
      const { rows, paging } = page(found, Math.min(Number(body.limit) || 10, 200), Number(body.after) || 0);
      return { body: { total: found.length, results: rows.map((r) => view(r, body.properties ?? [])), ...(paging && { paging }) } };
    }],
    'GET one': ['get', () => ({ body: view(find()) })],
    'PATCH one': ['update', () => {
      const record = find();
      const props = stringify(body.properties);
      const clash = type === 'contacts' && props.email && all.find((r) => r !== record && r.properties.email === props.email.toLowerCase());
      if (clash) throw new ApiError(409, `Contact already exists. Existing ID: ${clash.id}`);
      Object.assign(record.properties, props);
      record.updatedAt = new Date().toISOString();
      return { body: record };
    }],
    'DELETE one': ['archive', () => { const i = all.findIndex((r) => r.id === id); if (i >= 0) all.splice(i, 1); return { status: 204, body: null }; }],
  };
  const found = operations[`${method} ${!id ? 'all' : id === 'search' ? 'search' : 'one'}`];
  return found ? { operation: `${type}.${found[0]}`, run: found[1] } : null;
}
