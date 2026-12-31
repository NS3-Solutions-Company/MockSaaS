// Stripe v1: customers, payment intents, refunds and events, with idempotency keys and signed webhooks.
import { createHmac } from 'node:crypto';
import { ApiError } from '../api.js';

/** @typedef {import('../api.js').Context} Context */

export const claims = (/** @type {string[]} */ path) => path[0] === 'v1';
export const unauthenticated = () => new ApiError(401, 'You did not provide an API key.');
export const failure = (/** @type {ApiError} */ e) => ({
  status: e.status,
  body: { error: { type: e.extra.type ?? (e.status >= 500 ? 'api_error' : 'invalid_request_error'), message: e.message, ...(e.status === 429 && { code: 'rate_limit' }), ...e.extra } },
});

const now = () => Math.floor(Date.now() / 1000);

export function seed(/** @type {any} */ { customers = [], payments = [] }, /** @type {Context} */ ctx) {
  return {
    customers: customers.map((/** @type {any} */ c) => customer(c, ctx)),
    payment_intents: payments.map((/** @type {any} */ p) => payment({ currency: 'usd', ...p }, ctx, 'succeeded')),
    refunds: /** @type {any[]} */ ([]), events: /** @type {any[]} */ ([]), keys: /** @type {Record<string, any>} */ ({}),
  };
}

const customer = (/** @type {any} */ b, /** @type {Context} */ ctx) => ({ id: b.id ?? ctx.id('cus_'), object: 'customer', created: now(), livemode: false, email: b.email ?? null, name: b.name ?? null, phone: b.phone ?? null, description: b.description ?? null, metadata: { ...b.metadata } });
const payment = (/** @type {any} */ b, /** @type {Context} */ ctx, /** @type {string} */ status) => {
  const amount = money(b.amount);
  if (!/^[a-z]{3}$/i.test(b.currency ?? '')) throw missing('currency');
  return { id: b.id ?? ctx.id('pi_'), object: 'payment_intent', created: now(), livemode: false, amount, amount_received: status === 'succeeded' ? amount : 0, currency: b.currency.toLowerCase(), customer: b.customer ?? null, description: b.description ?? null, status, latest_charge: status === 'succeeded' ? ctx.id('ch_') : null, metadata: { ...b.metadata } };
};
const missing = (/** @type {string} */ param) => new ApiError(400, `Missing required param: ${param}.`, { code: 'parameter_missing', param });
function money(/** @type {any} */ value) {
  if (value === undefined) throw missing('amount');
  const n = Number(value);
  if (!Number.isInteger(n)) throw new ApiError(400, `Invalid integer: ${value}`, { code: 'parameter_invalid_integer', param: 'amount' });
  if (n < 1) throw new ApiError(400, 'This value must be greater than or equal to 1.', { code: 'parameter_invalid_integer', param: 'amount' });
  return n;
}

export function route(/** @type {import('../api.js').Request} */ { method, path: [, kind, id, action], query, body, headers }, /** @type {Context} */ ctx) {
  const db = ctx.state.stripe;
  if (!['customers', 'payment_intents', 'refunds', 'events'].includes(kind)) return null;
  const find = (/** @type {string} */ from, /** @type {string} */ wanted, param = 'id') => {
    const found = db[from].find((/** @type {any} */ x) => x.id === wanted);
    if (!found) throw new ApiError(404, `No such ${from.slice(0, -1)}: '${wanted}'`, { code: 'resource_missing', param });
    return found;
  };
  const add = (/** @type {string} */ to, /** @type {any} */ object, /** @type {string} */ event) => { db[to].push(object); announce(event, object); return { body: object }; };
  const announce = (/** @type {string} */ type, /** @type {any} */ object) => {
    const event = { id: ctx.id('evt_'), object: 'event', api_version: null, created: now(), livemode: false, pending_webhooks: 1, type, data: { object: structuredClone(object) } };
    db.events.push(event);
    ctx.emit(event);
  };
  const settle = (/** @type {any} */ p) => { p.status = 'succeeded'; p.amount_received = p.amount; p.latest_charge = ctx.id('ch_'); announce('payment_intent.succeeded', p); return { body: p }; };

  /** @type {Record<string, [string, () => import('../api.js').Reply]>} */
  const operations = {
    'POST customers': ['create', () => add('customers', customer(body, ctx), 'customer.created')],
    'POST customers/*': ['update', () => {
      const c = find('customers', id);
      for (const key of ['email', 'name', 'phone', 'description']) if (key in body) c[key] = body[key] || null;
      Object.assign(c.metadata, body.metadata);
      announce('customer.updated', c);
      return { body: c };
    }],
    'DELETE customers/*': ['delete', () => { const c = find('customers', id); db.customers.splice(db.customers.indexOf(c), 1); announce('customer.deleted', c); return { body: { id, object: 'customer', deleted: true } }; }],
    'POST payment_intents': ['create', () => {
      if (body.customer) find('customers', body.customer, 'customer');
      const p = payment(body, ctx, body.payment_method ? 'requires_confirmation' : 'requires_payment_method');
      db.payment_intents.push(p);
      announce('payment_intent.created', p);
      return body.confirm === 'true' && body.payment_method ? settle(p) : { body: p };
    }],
    'POST payment_intents/*/confirm': ['confirm', () => {
      const p = find('payment_intents', id);
      if (p.status === 'succeeded' || p.status === 'canceled') throw new ApiError(400, `This PaymentIntent's status is ${p.status}, so it cannot be confirmed.`, { code: 'payment_intent_unexpected_state' });
      if (p.status === 'requires_payment_method' && !body.payment_method) throw new ApiError(400, 'This PaymentIntent needs a payment method before it can be confirmed.', { code: 'payment_intent_unexpected_state' });
      return settle(p);
    }],
    'POST payment_intents/*/cancel': ['cancel', () => {
      const p = find('payment_intents', id);
      if (p.status === 'succeeded' || p.status === 'canceled') throw new ApiError(400, `This PaymentIntent's status is ${p.status}, so it cannot be canceled.`, { code: 'payment_intent_unexpected_state' });
      p.status = 'canceled';
      announce('payment_intent.canceled', p);
      return { body: p };
    }],
    'POST refunds': ['create', () => {
      const wanted = body.payment_intent ?? body.charge;
      if (!wanted) throw missing('payment_intent');
      const p = db.payment_intents.find((/** @type {any} */ x) => x.id === wanted || x.latest_charge === wanted) ?? find('payment_intents', wanted, 'payment_intent');
      if (p.status !== 'succeeded') throw new ApiError(400, `This PaymentIntent (${p.id}) does not have a successful charge to refund.`);
      const left = p.amount - db.refunds.filter((/** @type {any} */ r) => r.payment_intent === p.id).reduce((/** @type {number} */ sum, /** @type {any} */ r) => sum + r.amount, 0);
      if (left === 0) throw new ApiError(400, `Charge ${p.latest_charge} has already been refunded.`, { code: 'charge_already_refunded' });
      const amount = body.amount === undefined ? left : money(body.amount);
      if (amount > left) throw new ApiError(400, `Refund amount (${amount}) is greater than unrefunded amount on charge (${left})`, { param: 'amount' });
      return add('refunds', { id: ctx.id('re_'), object: 'refund', created: now(), amount, currency: p.currency, payment_intent: p.id, charge: p.latest_charge, reason: body.reason ?? null, status: 'succeeded', metadata: { ...body.metadata } }, 'refund.created');
    }],
  };
  for (const from of ['customers', 'payment_intents', 'refunds', 'events']) {
    operations[`GET ${from}/*`] = ['get', () => ({ body: find(from, id) })];
    operations[`GET ${from}`] = ['list', () => {
      const rows = [...db[from]].reverse().filter((x) => ['customer', 'payment_intent', 'email', 'type'].every((k) => !query.has(k) || x[k] === query.get(k)));
      const cursor = query.get('starting_after');
      const start = cursor ? rows.indexOf(find(from, cursor, 'starting_after')) + 1 : 0;
      const limit = Math.min(Number(query.get('limit')) || 10, 100);
      return { body: { object: 'list', url: `/v1/${from}`, has_more: start + limit < rows.length, data: rows.slice(start, start + limit) } };
    }];
  }

  const pattern = `${method} ${[kind, id && '*', action].filter(Boolean).join('/')}`;
  if (!Object.hasOwn(operations, pattern)) return null;
  const [verb, handler] = operations[pattern];
  const key = headers['idempotency-key'];
  const run = method !== 'POST' || !key ? handler : () => {
    const request = JSON.stringify([kind, id, action, body]);
    const saved = Object.hasOwn(db.keys, String(key)) ? db.keys[String(key)] : null;
    if (saved && saved.request !== request)
      throw new ApiError(400, `Keys for idempotent requests can only be used with the same parameters they were first used with. Try using a key other than '${key}' if you meant to execute a different request.`, { type: 'idempotency_error' });
    if (saved) return { ...saved.reply, headers: { 'idempotent-replayed': 'true' } };
    const reply = structuredClone(handler());
    db.keys[String(key)] = { request, reply };
    return reply;
  };
  return { operation: `${kind}.${verb}`, run };
}

/** Sends an event the way Stripe signs it. The receiver being down is normal, so failures are only logged. */
export async function deliver(/** @type {any} */ event, /** @type {{ url: string, secret: string }} */ { url, secret }) {
  const payload = JSON.stringify(event, null, 2);
  const t = now();
  const signature = createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
  try {
    const res = await fetch(url, { method: 'POST', body: payload, headers: { 'content-type': 'application/json; charset=utf-8', 'stripe-signature': `t=${t},v1=${signature}` }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) process.stderr.write(`mocksaas: webhook ${event.type} was answered with ${res.status}\n`);
  } catch (error) {
    process.stderr.write(`mocksaas: webhook ${event.type} was not delivered: ${/** @type {Error} */ (error).message}\n`);
  }
}
