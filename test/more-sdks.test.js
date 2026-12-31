// The rest of the services, again through the vendors' own SDKs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { auth, calendar as calendarClient } from '@googleapis/calendar';
import { auth as sheetsAuth, sheets as sheetsClient } from '@googleapis/sheets';
import { Client as Notion } from '@notionhq/client';
import Airtable from 'airtable';
import OpenAI from 'openai';
import twilio from 'twilio';
import { startMocksaas } from '../src/server.js';
import { formula } from '../src/services/airtable.js';

const seed = JSON.parse(readFileSync(new URL('../examples/seed.json', import.meta.url), 'utf8'));
let mock;
beforeEach(async () => { mock = await startMocksaas({ seed }); });
afterEach(() => mock.close());
const google = (lib) => { const a = new lib.OAuth2(); a.setCredentials({ access_token: 'test' }); return a; };

test('Google Sheets: read, append after the last full row, update, clear, add a sheet', async () => {
  const sheets = sheetsClient({ version: 'v4', auth: google(sheetsAuth), rootUrl: `${mock.url}/` }).spreadsheets;
  const at = { spreadsheetId: 'orders-2026' };
  const read = async (range, more = {}) => (await sheets.values.get({ ...at, range, ...more })).data.values;
  assert.deepEqual(await read('Orders!A2:C2'), [['1042', 'ravi@example.com', '2499']], 'values come back as text unless you ask otherwise');
  assert.deepEqual(await read('Orders!C2:C', { valueRenderOption: 'UNFORMATTED_VALUE' }), [[2499], [12000]]);
  const { data } = await sheets.values.append({ ...at, range: 'Orders', valueInputOption: 'USER_ENTERED', requestBody: { values: [['1044', 'li@example.com', '1,500']] } });
  assert.equal(data.updates.updatedRange, 'Orders!A4:C4');
  assert.deepEqual(mock.state.sheets.spreadsheets[0].sheets[0].rows[3], [1044, 'li@example.com', 1500]);
  await sheets.values.update({ ...at, range: 'Orders!D4', valueInputOption: 'RAW', requestBody: { values: [['007']] } });
  assert.deepEqual(await read('Orders!D4'), [['007']]);
  await sheets.values.clear({ ...at, range: 'Orders!D2:D' });
  assert.deepEqual((await read('Orders')).map((r) => r.length), [4, 3, 3, 3], 'empty cells at the end are left out');
  await sheets.batchUpdate({ ...at, requestBody: { requests: [{ addSheet: { properties: { title: 'Late orders' } } }] } });
  assert.equal(await read("'Late orders'!A1:B2"), undefined, 'an empty range has no values key at all');
  await assert.rejects(read('Nope!A1'), /Unable to parse range: Nope!A1/);
  await assert.rejects(sheets.values.append({ ...at, range: 'Orders', requestBody: { values: [['x']] } }), /valueInputOption/);
});

test('Google Calendar: free/busy, insert once with an id, patch, delete', async () => {
  const calendar = calendarClient({ version: 'v3', auth: google(auth), rootUrl: `${mock.url}/` });
  const day = { timeMin: '2026-03-02T00:00:00+05:30', timeMax: '2026-03-03T00:00:00+05:30' };
  const busy = async () => (await calendar.freebusy.query({ requestBody: { ...day, items: [{ id: 'primary' }] } })).data.calendars.primary.busy;
  assert.deepEqual(await busy(), [{ start: '2026-03-02T04:30:00.000Z', end: '2026-03-02T05:30:00.000Z' }]);
  const event = { id: 'visit1042', summary: 'Visit', start: { dateTime: '2026-03-02T09:00:00+05:30' }, end: { dateTime: '2026-03-02T09:30:00+05:30' } };
  await calendar.events.insert({ calendarId: 'primary', requestBody: event });
  await assert.rejects(calendar.events.insert({ calendarId: 'primary', requestBody: event }), (e) => e.status === 409);
  const list = async () => (await calendar.events.list({ calendarId: 'primary', ...day, singleEvents: true, orderBy: 'startTime' })).data.items.map((e) => e.summary);
  assert.deepEqual(await list(), ['Visit', 'Weekly review']);
  await calendar.events.patch({ calendarId: 'primary', eventId: 'visit1042', requestBody: { summary: 'Site visit' } });
  assert.equal((await calendar.events.get({ calendarId: 'primary', eventId: 'visit1042' })).data.summary, 'Site visit');
  await calendar.events.delete({ calendarId: 'primary', eventId: 'visit1042' });
  assert.deepEqual(await list(), ['Weekly review']);
  await assert.rejects(calendar.events.delete({ calendarId: 'primary', eventId: 'visit1042' }), (e) => e.status === 410);
  await assert.rejects(calendar.events.insert({ calendarId: 'primary', requestBody: { start: { dateTime: '2026-03-02T09:00:00' }, end: { dateTime: '2026-03-02T10:00:00' } } }), /Missing time zone/);
});

test('Notion: query with filters and sorts, create, update, archive', async () => {
  const notion = new Notion({ auth: 'test', baseUrl: mock.url, retry: false, logger: () => {} });
  const query = async (filter) => (await notion.dataSources.query({ data_source_id: 'tasks', filter, sorts: [{ property: 'Estimate', direction: 'descending' }] })).results;
  assert.equal((await query())[0].properties.Name.title[0].plain_text, 'Update refund policy');
  assert.equal((await query({ and: [{ property: 'Status', select: { equals: 'To do' } }, { property: 'Estimate', number: { less_than: 2 } }] })).length, 1);
  const title = (content) => ({ title: [{ text: { content } }] });
  const page = await notion.pages.create({ parent: { data_source_id: 'tasks' }, properties: { Name: title('New task') }, children: [{ paragraph: { rich_text: [{ text: { content: 'Hello' } }] } }] });
  assert.equal(page.properties.Done.checkbox, false, 'properties you left out are returned empty');
  assert.equal((await notion.blocks.children.list({ block_id: page.id })).results[0].type, 'paragraph');
  await notion.pages.update({ page_id: page.id, properties: { Done: { checkbox: true } } });
  assert.equal((await query({ property: 'Done', checkbox: { equals: true } })).length, 1);
  await notion.pages.update({ page_id: page.id, archived: true });
  assert.equal((await query()).length, 2);
  await assert.rejects(notion.pages.create({ parent: { data_source_id: 'tasks' }, properties: { Priority: { select: { name: 'High' } } } }), /Priority is not a property that exists/);
  await assert.rejects(notion.pages.create({ parent: { data_source_id: 'tasks' }, properties: { Name: title('x'.repeat(2001)) } }), /should be ≤ `2000`/);
});

test('Airtable: formulas, paging, upsert, and the ten record limit', async () => {
  const table = new Airtable({ apiKey: 'test', endpointUrl: mock.url }).base('appShop')('Leads');
  const names = async (options) => (await table.select(options).all()).map((r) => r.get('Name'));
  assert.deepEqual(await names({ filterByFormula: "AND({Stage}='New', {Score}>=40)" }), ['Asha']);
  await table.create(Array.from({ length: 10 }, (_, i) => ({ fields: { Name: `Lead ${i}`, Score: i } })));
  assert.equal((await names({ pageSize: 5, sort: [{ field: 'Score', direction: 'desc' }] })).length, 12);
  await assert.rejects(table.create(Array.from({ length: 11 }, () => ({ fields: { Name: 'x' } }))), /up to 10 records/);
  await assert.rejects(table.create({ Nmae: 'typo' }), /Unknown field name: "Nmae"/);
  const upsert = () => table.update([{ fields: { Email: 'asha@example.com', Stage: 'Won' } }], { performUpsert: { fieldsToMergeOn: ['Email'] } });
  await upsert(); await upsert();
  assert.equal(mock.state.airtable.bases[0].tables[0].records.filter((r) => r.fields.Email === 'asha@example.com').length, 1);
  assert.throws(() => formula('DATETIME_DIFF({A}, {B})'), /does not support the Airtable function DATETIME_DIFF/);
});

test('Twilio: sends nothing, but knows what it would refuse and how many parts it would bill', async () => {
  // The Twilio SDK has no base address setting, so requests are pointed here by its own HTTP client hook.
  const { default: RequestClient } = await import('twilio/lib/base/RequestClient.js').then((m) => ({ default: m.default.default ?? m.default }));
  class Local extends RequestClient { request(o) { const u = new URL(o.uri); return super.request({ ...o, uri: mock.url + u.pathname + u.search }); } }
  const client = twilio('AC00000000000000000000000000000000', 'test', { httpClient: new Local() });
  const from = '+15005550006';
  const sent = await client.messages.create({ from, to: '+919811112222', body: 'Your refund is on its way 🎉'.padEnd(80, '.') });
  assert.deepEqual([sent.status, sent.numSegments], ['queued', '2']);
  assert.equal((await client.messages.list({ to: '+919811112222' })).length, 1);
  assert.equal((await client.messages(sent.sid).fetch()).body, sent.body);
  await assert.rejects(client.messages.create({ from, to: '98111', body: 'x' }), (e) => e.code === 21211);
  await assert.rejects(client.messages.create({ from, to: '+919800000000', body: 'x' }), (e) => e.code === 21610);
});

const refund = { name: 'refund', input: { payment: 'pi_1042', note: 'arrived broken, long enough to be split' } };

test('OpenAI: scripted answers, tool calls, streaming and embeddings', async () => {
  mock.reset({ openai: { replies: [{ tools: [refund] }, 'Refunded.', { when: 'weather', text: 'Sunny.' }] } });
  const openai = new OpenAI({ apiKey: 'test', baseURL: `${mock.url}/v1`, maxRetries: 0 });
  const tools = [{ type: 'function', function: { name: 'refund', parameters: { type: 'object' } } }];
  const messages = [{ role: 'user', content: 'Refund me' }];
  const stream = openai.chat.completions.stream({ model: 'm', messages, tools });
  const first = (await stream.finalChatCompletion()).choices[0];
  assert.equal(first.finish_reason, 'tool_calls');
  assert.deepEqual(JSON.parse(first.message.tool_calls[0].function.arguments), refund.input);
  messages.push(first.message);
  await assert.rejects(openai.chat.completions.create({ model: 'm', messages: [...messages, { role: 'user', content: 'and?' }], tools }), /did not have response messages/);
  messages.push({ role: 'tool', tool_call_id: first.message.tool_calls[0].id, content: 'ok' });
  assert.equal((await openai.chat.completions.create({ model: 'm', messages, tools })).choices[0].message.content, 'Refunded.');
  for (let i = 0; i < 2; i++) assert.equal((await openai.responses.create({ model: 'm', input: 'How is the weather?' })).output_text, 'Sunny.');
  const streamed = openai.responses.stream({ model: 'm', input: 'weather' });
  assert.equal((await streamed.finalResponse()).output_text, 'Sunny.');
  await assert.rejects(openai.responses.create({ model: 'm', input: 'anything else' }), /no scripted reply left for: anything else/);

  const { data } = await openai.embeddings.create({ model: 'e', input: ['refund for a broken kettle', 'my kettle is broken', 'quarterly tax report'] });
  const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
  assert.ok(dot(data[0].embedding, data[1].embedding) > dot(data[0].embedding, data[2].embedding));
});

test('Anthropic: the same, including a missing tool result', async () => {
  mock.reset({ anthropic: { replies: [{ text: 'Let me do that.', tools: [refund] }, { text: 'Cut of', cutOff: true }] } });
  const client = new Anthropic({ apiKey: 'test', baseURL: mock.url, maxRetries: 0 });
  const ask = { model: 'm', max_tokens: 100, tools: [{ name: 'refund', input_schema: { type: 'object' } }] };
  const messages = [{ role: 'user', content: 'Refund me' }];
  const first = await client.messages.stream({ ...ask, messages }).finalMessage();
  assert.deepEqual([first.stop_reason, first.content[1].input], ['tool_use', refund.input]);
  messages.push({ role: 'assistant', content: first.content });
  await assert.rejects(client.messages.create({ ...ask, messages: [...messages, { role: 'user', content: 'and?' }] }), /without `tool_result` blocks/);
  messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: first.content[1].id, content: 'ok' }] });
  assert.equal((await client.messages.create({ ...ask, messages })).stop_reason, 'max_tokens');
  mock.reset({ anthropic: { replies: [{ tools: [{ name: 'delete_everything' }] }] } });
  await assert.rejects(client.messages.create({ ...ask, messages: [{ role: 'user', content: 'x' }] }), /only offers: refund/);
});
