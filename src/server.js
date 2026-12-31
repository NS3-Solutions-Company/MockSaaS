// The HTTP side: picking the service, faults, the call log, the /_mock control endpoints and MCP.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApiError } from './api.js';
import { chaos as makeChaos, checkFault, limiter } from './faults.js';
import { answer as answerMcp } from './mcp.js';
import * as airtable from './services/airtable.js';
import * as calendar from './services/calendar.js';
import * as gmail from './services/gmail.js';
import * as hubspot from './services/hubspot.js';
import { anthropic, openai } from './services/models.js';
import * as notion from './services/notion.js';
import * as sheets from './services/sheets.js';
import * as slack from './services/slack.js';
import * as stripe from './services/stripe.js';
import * as twilio from './services/twilio.js';

export { ApiError };

/**
 * @typedef {import('./api.js').Service} Service
 * @typedef {import('./faults.js').Fault} Fault
 * @typedef {{ service: string, operation: string, method: string, path: string, body: any, status: number | null, at: number, took: number | null, wrote: boolean, via?: 'mcp', fault?: string }} Call `wrote` is true when the call changed something, even if the caller never heard back
 * @typedef {{ port?: number, host?: string, seed?: Record<string, any>, stripeWebhook?: { url: string, secret: string }, services?: Record<string, Service>,
 *   chaos?: import('./faults.js').Chaos, limits?: import('./faults.js').Limits }} Options
 */

// The first service that claims a request gets it. Stripe comes last because it takes the rest of /v1.
/** @type {Record<string, Service>} */
const BUILT_IN = { slack, gmail, sheets, calendar, hubspot, notion, airtable, twilio, openai, anthropic, stripe };
const MODELS = ['openai', 'anthropic'];
const READS = /\.(list|get|retrieve|fetch|search|query|batchGet|info|history|replies|lookupByEmail|test)$/;
// Doing these twice changes nothing, so a repeat is not a duplicate.
const REPEATABLE = /\.(update|modify|batchModify|patch|clear|delete|archive|trash|untrash|open|cancel)$/;
const MAX_BODY = 30 * 1024 * 1024;
const DASHBOARD = readFileSync(new URL('dashboard.html', import.meta.url), 'utf8');

/** `metadata[plan]=pro&items[0][price]=x` → nested objects, which is how Stripe reads forms. */
export function parseForm(/** @type {string} */ text) {
  const root = Object.create(null);
  for (const [key, value] of new URLSearchParams(text)) {
    const keys = key.replaceAll(']', '').split('[');
    let at = root;
    for (const k of keys.slice(0, -1)) at = at[k] = at[k] && typeof at[k] === 'object' ? at[k] : Object.create(null);
    at[keys.at(-1) || String(Object.keys(at).length)] = value;
  }
  return root;
}

function readBody(/** @type {string} */ raw, /** @type {string} */ type) {
  if (!raw) return {};
  if (type.includes('json')) {
    try { return JSON.parse(raw) ?? {}; } catch { throw new ApiError(400, 'The request body is not valid JSON.'); }
  }
  return type.includes('form-urlencoded') ? parseForm(raw) : raw;
}

export async function startMocksaas(/** @type {Options} */ { port = 0, host = '127.0.0.1', seed = {}, stripeWebhook, services: extra = {}, chaos, limits = {} } = {}) {
  /** @type {Record<string, Service>} */
  const services = { ...extra, ...BUILT_IN };
  for (const [name, s] of Object.entries(extra)) {
    if (Object.hasOwn(BUILT_IN, name)) throw new Error(`there is already a service called "${name}"`);
    for (const part of ['claims', 'seed', 'route', 'failure', 'unauthenticated']) if (typeof (/** @type {any} */ (s)[part]) !== 'function') throw new Error(`the service "${name}" needs a function called ${part}`);
  }
  const names = Object.keys(services);

  /** @type {any} */ let state;
  /** @type {Call[]} */ const calls = [];
  /** @type {(Fault & { left: number })[]} */ const faults = [];
  /** @type {Set<Promise<void>>} */ const deliveries = new Set();
  let counter = 0;
  let unlucky = makeChaos(chaos);
  let limited = limiter(limits);

  /** @type {import('./api.js').Context} */
  const ctx = {
    get state() { return state; },
    // Counting instead of random ids keeps test snapshots stable between runs.
    id: (prefix) => `${prefix}${String(++counter).padStart(6, '0')}`,
    emit(event) {
      if (!stripeWebhook) return;
      const sent = stripe.deliver(event, stripeWebhook).then(() => { deliveries.delete(sent); });
      deliveries.add(sent);
    },
  };

  function reset(/** @type {Record<string, any>} */ next = seed) {
    const unknown = Object.keys(next).find((k) => !names.includes(k));
    if (unknown) throw new Error(`the seed has an unknown service "${unknown}"`);
    counter = 0;
    calls.length = faults.length = 0;
    unlucky = makeChaos(chaos);
    limited = limiter(limits);
    state = {};
    for (const name of names) state[name] = services[name].seed(structuredClone(next[name] ?? {}), ctx);
  }
  reset();

  const fault = (/** @type {Fault} */ f) => { faults.push(checkFault(f, names)); };

  /**
   * One API call, from HTTP or from an MCP tool.
   * @returns {Promise<import('./api.js').Reply & { status: number, lost?: boolean, malformed?: boolean }>}
   */
  async function perform(/** @type {{ method: string, url: URL, raw: string, headers: import('node:http').IncomingHttpHeaders, via?: 'mcp' }} */ { method, url, raw, headers, via }) {
    const path = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const name = names.find((n) => services[n].claims(path, headers));
    if (!name) return { status: 404, body: { error: `mocksaas has nothing at ${url.pathname}` } };
    const service = services[name];
    const at = Date.now();
    /** @type {Call} */
    const call = { service: name, operation: 'unknown', method, path: url.pathname, body: raw, status: null, at, took: null, wrote: false, ...(via && { via }) };
    calls.push(call);
    const done = (/** @type {import('./api.js').Reply} */ reply) => { const status = reply.status ?? 200; call.status = status; call.took = Date.now() - at; return { ...reply, status }; };
    try {
      const token = String(headers.authorization ?? headers['x-api-key'] ?? '');
      if (/[sr]k_live_/.test(token)) throw new ApiError(401, 'mocksaas refuses live Stripe keys. This test is using a real one.', { code: 'mocksaas_live_key' });
      const body = readBody(raw, headers['content-type'] ?? '');
      call.body = typeof body === 'object' && !Object.keys(body).length ? Object.fromEntries(url.searchParams) : body;
      if (!token && !(name === 'slack' && body.token)) throw service.unauthenticated();
      const match = service.route({ method, path, query: url.searchParams, body, headers }, ctx);
      if (!match) throw new ApiError(400, `mocksaas does not implement ${method} ${url.pathname}`, { code: 'mocksaas_not_implemented' });
      call.operation = match.operation;

      const asked = faults.find((f) => f.left > 0 && (f.on === name || f.on === `${name} ${match.operation}`));
      if (asked) asked.left--;
      const hit = asked ?? limited(name, match.operation) ?? unlucky(name, match.operation);
      if (hit) {
        call.fault = hit.lostReply ? 'lostReply' : hit.malformed ? 'malformed' : hit.delayMs ? 'delay' : String(hit.error ?? hit.status);
        if (hit.delayMs) await sleep(hit.delayMs);
        if (hit.error) return done({ body: { ok: false, error: hit.error } });
        if (hit.status) return done({ ...service.failure(new ApiError(hit.status, hit.status === 429 ? 'Too many requests' : 'Injected by mocksaas')), status: hit.status, ...(hit.retryAfter !== undefined && { headers: { 'retry-after': String(hit.retryAfter) } }) });
      }
      const reply = match.run();
      call.wrote = !MODELS.includes(name) && method !== 'GET' && !READS.test(`.${match.operation}`) && !reply.headers?.['idempotent-replayed'];
      // The work above is done and stays done. Only the answer is lost.
      if (hit?.lostReply) { call.took = Date.now() - at; return { status: 0, lost: true }; }
      return { ...done(reply), malformed: hit?.malformed };
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return done(service.failure(error));
    }
  }

  /** Writes that took effect more than once with the same content. This is what a careless retry leaves behind. */
  function duplicates() {
    /** @type {Map<string, Call[]>} */ const groups = new Map();
    for (const c of calls) if (c.wrote && !REPEATABLE.test(`.${c.operation}`)) { const key = JSON.stringify([c.service, c.operation, c.path, c.body]); groups.set(key, [...(groups.get(key) ?? []), c]); }
    return [...groups.values()].filter((g) => g.length > 1).map((g) => ({ service: g[0].service, operation: g[0].operation, times: g.length, body: g[0].body }));
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const send = (/** @type {number} */ status, /** @type {any} */ body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(status === 204 || body === undefined ? undefined : JSON.stringify(body));
    };
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > MAX_BODY) { send(413, { error: 'request body is over 30 MB' }); req.destroy(); return; }
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const type = req.headers['content-type'] ?? '';
      const [first, what] = url.pathname.split('/').filter(Boolean);
      // Requiring JSON stops a web page you happen to have open from posting here with a plain form.
      if ((first === '_mock' || first === 'mcp') && req.method === 'POST' && !type.includes('json')) return send(415, { error: 'send application/json' });

      if (first === '_mock') {
        try {
          if (req.method === 'GET' && !what) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" });
            return void res.end(DASHBOARD);
          }
          if (req.method === 'GET' && what === 'calls') return send(200, calls);
          if (req.method === 'GET' && what === 'state') return send(200, state);
          if (req.method === 'GET' && what === 'duplicates') return send(200, duplicates());
          if (req.method === 'POST' && what === 'faults') { fault(readBody(raw, type)); return send(201, { ok: true }); }
          if (req.method === 'POST' && what === 'reset') { reset(raw ? readBody(raw, type) : undefined); return send(200, { ok: true }); }
        } catch (error) {
          return send(400, { error: /** @type {Error} */ (error).message });
        }
        return send(404, { error: 'use GET /_mock (dashboard), /_mock/calls, /_mock/state, /_mock/duplicates, POST /_mock/faults or /_mock/reset' });
      }
      if (first === 'mcp') {
        if (req.method !== 'POST') return send(405, { error: 'this MCP server answers POST only' }, { allow: 'POST' });
        let message;
        try { message = JSON.parse(raw); } catch { return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
        const result = await answerMcp(message, (ask) => {
          const to = new URL(ask.path, 'http://mock');
          for (const [k, v] of Object.entries(ask.query ?? {})) to.searchParams.set(k, String(v));
          return perform({ method: ask.method, url: to, raw: ask.body ? JSON.stringify(ask.body) : '', headers: { authorization: 'Bearer mcp', 'content-type': 'application/json' }, via: 'mcp' });
        });
        return result === undefined ? send(202, undefined) : send(200, result);
      }

      const reply = await perform({ method: req.method ?? 'GET', url, raw, headers: req.headers });
      if (reply.lost) return void req.socket.destroy();
      if (reply.events) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...reply.headers });
        const text = reply.events.map((e) => `${e.event ? `event: ${e.event}\n` : ''}data: ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}\n\n`);
        // A cut stream stops halfway, which is how a dropped connection looks to the client.
        for (const part of reply.malformed ? text.slice(0, Math.ceil(text.length / 2)) : text) res.write(part);
        return void res.end();
      }
      if (reply.malformed) { const text = JSON.stringify(reply.body ?? {}); res.writeHead(200, { 'content-type': 'application/json' }); return void res.end(text.slice(0, Math.floor(text.length / 2))); }
      send(reply.status, reply.body, reply.headers);
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      if (error instanceof URIError) return send(400, { error: 'the address is not valid' });
      process.stderr.write(`mocksaas: ${/** @type {Error} */ (error).stack}\n`);
      send(500, { error: 'mocksaas crashed on this request. The details are in its log.' });
    }
  });

  await new Promise((resolve, reject) => server.once('error', reject).listen(port, host, () => resolve(null)));
  const bound = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

  return {
    url: `http://${host}:${bound}`, port: bound,
    get state() { return state; },
    calls, fault, reset, duplicates,
    /** Calls to one operation, such as `did('gmail messages.send')`. Failed and lost calls are included. */
    did: (/** @type {string} */ what) => calls.filter((c) => `${c.service} ${c.operation}` === what),
    /** What happened, one line for each call. Good as a test's failure message. */
    timeline: () => calls.map((c) => `${c.wrote ? '*' : ' '} ${c.service} ${c.operation} → ${c.status ?? 'no answer'}${c.fault ? ` (${c.fault})` : ''}`).join('\n'),
    /** Remembers all data. Call the result to go back to it. */
    snapshot: () => { const saved = structuredClone(state); const at = counter; return () => { state = structuredClone(saved); counter = at; calls.length = 0; }; },
    /** Resolves once every Stripe webhook sent so far has been answered or has failed. */
    settled: async () => { while (deliveries.size) await Promise.all(deliveries); },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
