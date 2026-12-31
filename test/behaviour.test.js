// Things that have nothing to do with one vendor: chance, limits, duplicates, snapshots, MCP and your own services.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { WebClient } from '@slack/web-api';
import { ApiError, startMocksaas } from '../src/server.js';

const seed = JSON.parse(readFileSync(new URL('../examples/seed.json', import.meta.url), 'utf8'));
const start = async (t, options = {}) => { const mock = await startMocksaas({ seed, ...options }); t.after(() => mock.close()); return mock; };
const post = (mock, text = 'hi') => fetch(`${mock.url}/api/chat.postMessage`, { method: 'POST', headers: { authorization: 'Bearer x', 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'support', text }) });

test('chaos with the same seed fails in the same places', async (t) => {
  const run = async (n) => {
    const mock = await start(t, { chaos: { rate: 0.4, seed: n, kinds: ['429', '500', 'malformed', 'lostReply'] } });
    for (let i = 0; i < 40; i++) await post(mock).then((r) => r.text()).catch(() => {});
    return mock.calls.map((c) => c.fault ?? '-').join(' ');
  };
  const [a, b, c] = [await run(7), await run(7), await run(8)];
  assert.equal(a, b);
  assert.notEqual(a, c);
  for (const kind of ['429', '500', 'malformed', 'lostReply']) assert.ok(a.includes(kind), kind);
  await assert.rejects(startMocksaas({ chaos: { rate: 2 } }), /from 0 to 1/);
});

test('duplicates finds what a careless retry leaves behind, and nothing else', async (t) => {
  const mock = await start(t);
  const slack = new WebClient('xoxb-test', { slackApiUrl: `${mock.url}/api/`, retryConfig: { retries: 1, minTimeout: 1 }, logger: { debug() {}, info() {}, warn() {}, error() {}, setLevel() {}, getLevel: () => 'error', setName() {} } });
  mock.fault({ on: 'slack chat.postMessage', status: 500 });
  await slack.chat.postMessage({ channel: 'support', text: 'refused first, so sent once' }).catch(() => {});
  assert.deepEqual(mock.duplicates(), []);
  mock.fault({ on: 'slack chat.postMessage', lostReply: true });
  await slack.chat.postMessage({ channel: 'support', text: 'reply lost, so sent twice' });
  const [d, ...rest] = mock.duplicates();
  assert.deepEqual([d.operation, d.times, rest.length], ['chat.postMessage', 2, 0]);
  assert.match(mock.timeline(), /\* slack chat\.postMessage → no answer \(lostReply\)\n\* slack chat\.postMessage → 200$/);
});

test('limits answer 429 with a time to wait', async (t) => {
  const mock = await start(t, { limits: { 'slack chat.postMessage': { calls: 2, perMs: 60_000 } } });
  assert.deepEqual([(await post(mock)).status, (await post(mock)).status], [200, 200]);
  const third = await post(mock);
  assert.equal(third.status, 429);
  assert.ok(Number(third.headers.get('retry-after')) > 50);
  assert.equal(mock.state.slack.messages.length, 2);
});

test('a snapshot brings all data back', async (t) => {
  const mock = await start(t);
  const restore = mock.snapshot();
  await post(mock);
  restore();
  assert.equal(mock.state.slack.messages.length, 0);
});

test('MCP: the official client can list and call tools, and faults reach the agent as text', async (t) => {
  const mock = await start(t);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${mock.url}/mcp`)));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.ok(tools.length >= 15);
  const call = async (name, args) => { const r = await client.callTool({ name, arguments: args }); return { text: r.content[0].text, failed: !!r.isError }; };
  const samples = {
    slack_post_message: { channel: 'support', text: 'x' }, slack_find_user: { email: 'asha@example.com' }, gmail_search: { query: 'kettle' }, gmail_read: null, gmail_send: { to: 'a@example.com\r\nBcc: spy@example.com', subject: 's', text: 't' },
    hubspot_find_contact: { email: 'ravi@example.com' }, hubspot_update_contact: null, stripe_find_customer: { email: 'ravi@example.com' }, stripe_find_payments: { customer: 'cus_ravi' }, stripe_refund: { payment_intent: 'pi_1042', amount: '100' },
    sheets_read: { spreadsheet: 'orders-2026', range: 'Orders!A1:B2' }, sheets_append_row: { spreadsheet: 'orders-2026', sheet: 'Orders', values: [1, 'x'] }, calendar_list_events: { from: '2026-03-01T00:00:00Z', to: '2026-03-05T00:00:00Z' },
    calendar_create_event: { summary: 'x', start: '2026-03-04T10:00:00Z', end: '2026-03-04T11:00:00Z' }, sms_send: { to: '+919811112222', body: 'x' },
  };
  samples.gmail_read = { id: JSON.parse((await call('gmail_search', samples.gmail_search)).text)[0].id };
  samples.hubspot_update_contact = { id: JSON.parse((await call('hubspot_find_contact', samples.hubspot_find_contact)).text)[0].id, property: 'phone', value: '1' };
  for (const { name } of tools) { assert.ok(samples[name], `no sample for ${name}`); const r = await call(name, samples[name]); assert.equal(r.failed, false, `${name}: ${r.text}`); }
  assert.match((await call('gmail_read', samples.gmail_read)).text, /kettle arrived broken/);
  assert.equal(mock.state.gmail.messages.some((m) => m.payload?.headers.some((h) => h.name === 'Bcc')), false, 'a newline cannot add a header');

  mock.fault({ on: 'stripe refunds.create', lostReply: true });
  const lost = await call('stripe_refund', { payment_intent: 'pi_1042', amount: '100' });
  assert.ok(lost.failed && /not known whether/.test(lost.text));
  assert.equal(mock.state.stripe.refunds.length, 2, 'the refund happened all the same');
  assert.equal(mock.calls.at(-1).via, 'mcp');
  assert.match((await call('stripe_refund', { payment_intent: 'pi_1042', amount: '999999999' })).text, /greater than unrefunded amount/);
});

test('your own service gets faults, limits, duplicates and the call log for free', async (t) => {
  const courier = {
    claims: (path) => path[0] === 'courier',
    seed: ({ parcels = [] }) => ({ parcels }),
    unauthenticated: () => new ApiError(401, 'no key'),
    failure: (e) => ({ status: e.status, body: { problem: e.message } }),
    route: ({ method, path, body }, { state, id }) => (method === 'POST' && path[1] === 'parcels' ? { operation: 'parcels.create', run: () => { const p = { id: id('par_'), ...body }; state.courier.parcels.push(p); return { status: 201, body: p }; } } : null),
  };
  const mock = await start(t, { seed: { courier: { parcels: [] } }, services: { courier } });
  const ship = (headers = { authorization: 'k' }) => fetch(`${mock.url}/courier/parcels`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{"to":"Pune"}' });
  assert.equal((await ship({})).status, 401);
  mock.fault({ on: 'courier', status: 503 });
  assert.deepEqual([(await ship()).status, (await ship()).status, (await ship()).status], [503, 201, 201]);
  assert.equal(mock.duplicates()[0].times, 2);
  await assert.rejects(startMocksaas({ services: { slack: courier } }), /already a service/);
  await assert.rejects(startMocksaas({ services: { x: {} } }), /needs a function called claims/);
});

test('control endpoints refuse forms from other web pages, and bad addresses do not crash it', async (t) => {
  const mock = await start(t);
  for (const path of ['_mock/reset', 'mcp']) assert.equal((await fetch(`${mock.url}/${path}`, { method: 'POST', body: 'a=b', headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await fetch(`${mock.url}/api/%E0%A4%A`)).status, 400);
  assert.match(await (await fetch(`${mock.url}/_mock`)).text(), /<title>MockSaaS/);
});
