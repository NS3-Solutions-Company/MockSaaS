// Everything here goes through the vendors' own SDKs. If a mock drifts from what an SDK expects, this fails.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { gmail as gmailClient, auth } from '@googleapis/gmail';
import { Client as HubSpot } from '@hubspot/api-client';
import { WebClient } from '@slack/web-api';
import Stripe from 'stripe';
import { startMocksaas } from '../src/server.js';

const seed = JSON.parse(readFileSync(new URL('../examples/seed.json', import.meta.url), 'utf8'));
/** @type {Awaited<ReturnType<typeof startMocksaas>>} */
let mock;
let slack, gmail, hubspot, stripe;

beforeEach(async () => {
  mock = await startMocksaas({ seed });
  slack = new WebClient('xoxb-test', { slackApiUrl: `${mock.url}/api/`, logger: { debug() {}, info() {}, warn() {}, error() {}, setLevel() {}, getLevel: () => 'error', setName() {} } });
  const google = new auth.OAuth2();
  google.setCredentials({ access_token: 'test' });
  gmail = gmailClient({ version: 'v1', auth: google, rootUrl: `${mock.url}/` });
  hubspot = new HubSpot({ accessToken: 'test', basePath: mock.url });
  stripe = new Stripe('sk_test_x', { host: '127.0.0.1', port: mock.port, protocol: 'http' });
});
afterEach(() => mock.close());

const email = (to, subject, body) => Buffer.from(`To: ${to}\r\nSubject: ${subject}\r\n\r\n${body}`).toString('base64url');

test('Slack: post, thread, edit, read back, delete', async () => {
  const sent = await slack.chat.postMessage({ channel: '#support', text: 'Hello', blocks: [{ type: 'divider' }] });
  await slack.chat.postMessage({ channel: sent.channel, text: 'A reply', thread_ts: sent.ts });
  await slack.chat.update({ channel: sent.channel, ts: sent.ts, text: 'Hello again' });
  await slack.reactions.add({ channel: sent.channel, timestamp: sent.ts, name: 'eyes' });
  const history = await slack.conversations.history({ channel: sent.channel });
  assert.deepEqual(history.messages.map((m) => m.text), ['Hello again'], 'replies are not in channel history');
  assert.equal(history.messages[0].reactions[0].name, 'eyes');
  assert.equal((await slack.conversations.replies({ channel: sent.channel, ts: sent.ts })).messages.length, 2);
  await slack.chat.delete({ channel: sent.channel, ts: sent.ts });
  await assert.rejects(slack.chat.delete({ channel: sent.channel, ts: sent.ts }), /message_not_found/);
  await assert.rejects(slack.chat.postMessage({ channel: 'nowhere', text: 'x' }), /channel_not_found/);
});

test('Slack: the SDK can page through a list', async () => {
  mock.reset({ slack: { channels: Array.from({ length: 5 }, (_, i) => ({ name: `c${i}` })) } });
  const names = [];
  for await (const page of slack.paginate('conversations.list', { limit: 2 })) names.push(...page.channels.map((c) => c.name));
  assert.deepEqual(names, ['c0', 'c1', 'c2', 'c3', 'c4']);
});

test('Gmail: search, read, reply in thread, draft, label', async () => {
  const { data: found } = await gmail.users.messages.list({ userId: 'me', q: 'from:ravi is:unread refund' });
  assert.equal(found.messages.length, 1);
  const { data: mail } = await gmail.users.messages.get({ userId: 'me', id: found.messages[0].id });
  assert.match(Buffer.from(mail.payload.body.data, 'base64url').toString(), /kettle arrived broken/);

  await gmail.users.messages.send({ userId: 'me', requestBody: { threadId: mail.threadId, raw: email('ravi@example.com', '=?UTF-8?B?UmVmdW5kIOKCuTI0OTk=?=', 'Done') } });
  assert.equal(mock.state.gmail.messages.at(-1).subject, 'Refund ₹2499');
  assert.equal((await gmail.users.threads.get({ userId: 'me', id: mail.threadId })).data.messages.length, 2);

  await gmail.users.messages.modify({ userId: 'me', id: mail.id, requestBody: { removeLabelIds: ['UNREAD'] } });
  assert.equal((await gmail.users.messages.list({ userId: 'me', q: 'from:ravi is:unread' })).data.messages, undefined, 'Gmail leaves the field out when nothing matches');

  const { data: draft } = await gmail.users.drafts.create({ userId: 'me', requestBody: { message: { raw: email('x@example.com', 'Hi', 'Later') } } });
  const before = mock.state.gmail.messages.length;
  await gmail.users.drafts.send({ userId: 'me', requestBody: { id: draft.id } });
  assert.equal(mock.state.gmail.messages.length, before + 1);
  await assert.rejects(gmail.users.messages.send({ userId: 'me', requestBody: { raw: email('', 'No one', 'x') } }), /Recipient address required/);
  await assert.rejects(gmail.users.messages.list({ userId: 'me', q: 'newer_than:2d' }), /does not support/);
});

test('Gmail: multipart mail is taken apart', async () => {
  const raw = ['To: a@example.com', 'Subject: Two parts', 'Content-Type: multipart/mixed; boundary="b+1"', '', '--b+1', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', 'caf=C3=A9', '--b+1', 'Content-Type: application/pdf; name="bill.pdf"', 'Content-Transfer-Encoding: base64', '', 'JVBERg==', '--b+1--', ''].join('\r\n');
  const { data: sent } = await gmail.users.messages.send({ userId: 'me', requestBody: { raw: Buffer.from(raw).toString('base64url') } });
  const { data } = await gmail.users.messages.get({ userId: 'me', id: sent.id });
  assert.deepEqual(data.payload.parts.map((p) => [p.partId, p.mimeType, p.filename]), [['0', 'text/plain', ''], ['1', 'application/pdf', 'bill.pdf']]);
  assert.equal(Buffer.from(data.payload.parts[0].body.data, 'base64url').toString(), 'café');
  assert.equal(Buffer.from(data.payload.parts[1].body.data, 'base64url').toString(), '%PDF');
});

test('HubSpot: create, duplicate, search, update, archive', async () => {
  const { basicApi, searchApi } = hubspot.crm.contacts;
  const made = await basicApi.create({ properties: { email: 'Mei@Example.com', firstname: 'Mei', score: '9' }, associations: [] });
  await assert.rejects(basicApi.create({ properties: { email: 'mei@example.com' }, associations: [] }), (e) => e.code === 409 && /Existing ID/.test(JSON.stringify(e.body)));
  const { total, results } = await searchApi.doSearch({ filterGroups: [{ filters: [{ propertyName: 'score', operator: 'GT', value: '5' }] }], limit: 10, after: '0', sorts: [], properties: ['score'] });
  assert.deepEqual([total, results[0].properties.score], [1, '9']);
  await basicApi.update(made.id, { properties: { firstname: 'Mei Lin' } });
  const byEmail = await basicApi.getById('mei@example.com', undefined, undefined, undefined, false, 'email');
  assert.equal(byEmail.properties.firstname, 'Mei Lin');
  assert.equal(byEmail.properties.score, undefined, 'properties you did not ask for are left out');
  await basicApi.archive(made.id);
  await assert.rejects(basicApi.getById(made.id), (e) => e.code === 404);
});

test('Stripe: pay, refund in parts, refuse to over-refund, page', async () => {
  const pi = await stripe.paymentIntents.create({ amount: 1000, currency: 'inr', customer: 'cus_ravi', confirm: true, payment_method: 'pm_card_visa', metadata: { order: '7' } });
  assert.deepEqual([pi.status, pi.metadata.order], ['succeeded', '7']);
  await stripe.refunds.create({ payment_intent: pi.id, amount: 400 });
  await assert.rejects(stripe.refunds.create({ payment_intent: pi.id, amount: 700 }), /greater than unrefunded amount/);
  await stripe.refunds.create({ payment_intent: pi.id });
  await assert.rejects(stripe.refunds.create({ payment_intent: pi.id }), (e) => e.code === 'charge_already_refunded');
  assert.equal((await stripe.refunds.list({ limit: 1 }).autoPagingToArray({ limit: 10 })).length, 2);
  await assert.rejects(stripe.customers.retrieve('cus_nope'), (e) => e.statusCode === 404 && e.code === 'resource_missing');
});

test('Stripe: an idempotency key replays the first answer and rejects a different request', async () => {
  const once = () => stripe.refunds.create({ payment_intent: 'pi_1042', amount: 100 }, { idempotencyKey: 'k1' });
  assert.equal((await once()).id, (await once()).id);
  assert.equal(mock.state.stripe.refunds.length, 1);
  await assert.rejects(stripe.refunds.create({ payment_intent: 'pi_1042', amount: 200 }, { idempotencyKey: 'k1' }), (e) => e.type === 'StripeIdempotencyError');
});

test('Stripe: webhooks carry a signature the SDK accepts', async (t) => {
  const events = [];
  const receiver = createServer(async (req, res) => {
    const body = Buffer.concat(await req.toArray());
    events.push(stripe.webhooks.constructEvent(body, req.headers['stripe-signature'], 'whsec_test'));
    res.end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => receiver.once('listening', r));
  const own = await startMocksaas({ seed, stripeWebhook: { url: `http://127.0.0.1:${receiver.address().port}`, secret: 'whsec_test' } });
  t.after(async () => { receiver.close(); await own.close(); });
  await new Stripe('sk_test_x', { host: '127.0.0.1', port: own.port, protocol: 'http' }).refunds.create({ payment_intent: 'pi_1042' });
  await own.settled();
  assert.deepEqual(events.map((e) => [e.type, e.data.object.amount]), [['refund.created', 249900]]);
});

test('a lost reply: Slack\'s SDK retries and posts twice, Stripe\'s sends a key and refunds once', async () => {
  mock.fault({ on: 'slack chat.postMessage', lostReply: true });
  await slack.chat.postMessage({ channel: 'support', text: 'Your refund is on its way' });
  assert.equal(mock.state.slack.messages.length, 2);

  mock.fault({ on: 'stripe refunds.create', lostReply: true });
  await stripe.refunds.create({ payment_intent: 'pi_1042', amount: 500 });
  assert.equal(mock.did('stripe refunds.create').length, 2, 'it did try twice');
  assert.equal(mock.state.stripe.refunds.length, 1);
});

test('other faults: status, Slack error, delay, repeat count', async () => {
  mock.fault({ on: 'slack chat.postMessage', error: 'is_archived' });
  await assert.rejects(slack.chat.postMessage({ channel: 'support', text: 'x' }), /is_archived/);
  mock.fault({ on: 'hubspot', status: 429, times: 2 });
  for (let i = 0; i < 2; i++) await assert.rejects(hubspot.crm.contacts.basicApi.getPage(), (e) => e.code === 429);
  assert.equal((await hubspot.crm.contacts.basicApi.getPage()).results.length, 1);
  mock.fault({ on: 'slack auth.test', delayMs: 80 });
  const start = performance.now();
  await slack.auth.test();
  assert.ok(performance.now() - start >= 75);
  assert.throws(() => mock.fault({ on: 'slak', status: 500 }), /must start with/);
  assert.throws(() => mock.fault({ on: 'slack', status: 500, lostReply: true }), /exactly one/);
});

test('mistakes are loud: missing endpoint, no credentials, live key', async () => {
  const get = (path, headers = {}) => fetch(mock.url + path, { headers }).then(async (r) => [r.status, await r.text()]);
  assert.match((await get('/v1/subscriptions', { authorization: 'Bearer sk_test_x' }))[1], /does not implement GET \/v1\/subscriptions/);
  assert.equal((await get('/v1/customers'))[0], 401);
  assert.match((await get('/v1/customers', { authorization: `Bearer sk_${'live'}_abc` }))[1], /refuses live Stripe keys/);
  assert.ok(!JSON.stringify(mock.calls).includes('live_abc'), 'credentials are never kept in the call log');
});

test('works over HTTP for other languages, and from the command line', async (t) => {
  const child = spawn(process.execPath, [new URL('../bin/mocksaas.js', import.meta.url).pathname, '--port', '0', '--seed', new URL('../examples/seed.json', import.meta.url).pathname]);
  t.after(() => child.kill());
  const out = await new Promise((resolve) => child.stdout.once('data', (d) => resolve(String(d))));
  const url = out.match(/at (\S+)\/_mock/)[1];
  const post = (path, body, headers = {}) => fetch(url + path, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });
  assert.equal((await post('/_mock/faults', '{"on":"slack","status":503}')).status, 201);
  assert.equal((await post('/_mock/faults', '{"on":"nope","status":503}')).status, 400);
  assert.equal((await post('/_mock/reset', '', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post('/api/chat.postMessage', '{"channel":"support","text":"hi"}', { authorization: 'Bearer x' })).status, 503);
  const calls = await fetch(`${url}/_mock/calls`).then((r) => r.json());
  assert.deepEqual([calls.length, calls[0].operation, calls[0].fault], [1, 'chat.postMessage', '503']);
  await post('/_mock/reset', '');
  assert.equal((await fetch(`${url}/_mock/calls`).then((r) => r.json())).length, 0);
});
