# MockSaaS

<p align="center"><a href="https://ns3solutions.in"><img src=".github/banners/ns3-solutions.jpg" alt="NS3 Solutions" width="100%" align="top"></a><img src=".github/banners/mocksaas.png" alt="MockSaaS: test AI agents against business apps on your own machine" width="100%" align="top"></p>

---

**Eleven business and AI APIs on localhost, for testing AI agents and automations.**

Slack, Gmail, Google Sheets, Google Calendar, HubSpot, Stripe, Notion, Airtable and Twilio, plus OpenAI and Anthropic answering from a script you write. An MCP server puts the business tools in front of any agent.

An agent that reads email and issues refunds is hard to test. You can't point it at real customers, and sandbox accounts won't fail when you need them to. MockSaaS is one small local server that the official SDKs can talk to. It keeps state, records every call, and can fail in ways the real services do.

```js
import { startMocksaas } from 'mocksaas';

const mock = await startMocksaas({ seed: { slack: { channels: [{ name: 'support' }] } } });
const slack = new WebClient('xoxb-test', { slackApiUrl: `${mock.url}/api/` });

// Slack posts the message, but the connection drops before the reply arrives.
mock.fault({ on: 'slack chat.postMessage', lostReply: true });
await slack.chat.postMessage({ channel: 'support', text: 'Your refund is on its way' });

mock.state.slack.messages.length; // 2
```

That `2` is real behaviour. Slack's official SDK retries by default, so your customer hears from you twice. The same fault on a Stripe refund pays once, because Stripe's SDK sends an idempotency key with its retries. [The test](test/sdks.test.js) covers both.

## Start it

Needs Node 22.13 or later. It has no dependencies.

```bash
npm install --save-dev github:NS3-Solutions-Company/MockSaaS    # inside tests
npx github:NS3-Solutions-Company/MockSaaS --port 4010           # as a server, for any language or n8n
```

The server has a page at `/_mock` that shows every call as it happens, the data, and any write that was done twice. You can make the next call fail from there.

## Point your SDK at it

Any token works except a live Stripe key, which is refused on purpose.

| | Node | Python |
|---|---|---|
| Slack | `new WebClient(token, { slackApiUrl: url + '/api/' })` | `WebClient(token, base_url=url + '/api/')` |
| Gmail | `gmail({ version: 'v1', auth, rootUrl: url + '/' })` | `build('gmail', 'v1', credentials=c, client_options=ClientOptions(api_endpoint=url + '/'))` |
| HubSpot | `new Client({ accessToken, basePath: url })` | `client.config['host'] = url` |
| Stripe | `new Stripe(key, { host: '127.0.0.1', port, protocol: 'http' })` | `stripe.api_base = url` |

The rest, in Node:

| | |
|---|---|
| Google Sheets | `sheets({ version: 'v4', auth, rootUrl: url + '/' })` |
| Google Calendar | `calendar({ version: 'v3', auth, rootUrl: url + '/' })` |
| Notion | `new Client({ auth: 'test', baseUrl: url })` |
| Airtable | `new Airtable({ apiKey: 'test', endpointUrl: url })` |
| Twilio | has no address setting, so [give it an HTTP client](test/more-sdks.test.js) that points here |
| OpenAI | `new OpenAI({ apiKey: 'test', baseURL: url + '/v1' })` |
| Anthropic | `new Anthropic({ apiKey: 'test', baseURL: url })` |

## Test an agent without a model

Give the model a script. The test is then free, fast and the same every time.

```js
const mock = await startMocksaas({ seed: { ...seed, anthropic: { replies: [
  { tools: [{ name: 'stripe_refund', input: { payment_intent: 'pi_1042', amount: '100000' } }] },
  'Refunded.',
  { when: 'invoice', text: 'I will look for it.' }, // answers whenever the last message matches
] } } });
```

Replies are used in order, streamed if you ask for streaming, and an unscripted question is an error. So is a conversation the real API would refuse, such as a tool call with no result. A reply can also be `cutOff: true` or `refuse: true`.

This does not show that a real model makes good choices. It shows what your code does with each choice, including a bad one. [examples/support-agent.test.js](examples/support-agent.test.js) covers a refund whose reply is lost, an email that gives orders to a model that obeys them, and an overloaded model API.

**MCP.** Point an agent at `url + '/mcp'` (Streamable HTTP) to give it 15 tools, such as `gmail_search`, `stripe_refund` and `calendar_create_event`. They go through the same code as the APIs, so faults and the call log apply to them too.

## Break things

```js
mock.fault({ on: 'gmail messages.send', status: 500 });              // fails, nothing is sent
mock.fault({ on: 'stripe refunds.create', lostReply: true });        // refunded, but you never hear back
mock.fault({ on: 'hubspot', status: 429, retryAfter: 1, times: 3 }); // any HubSpot call, three times
mock.fault({ on: 'slack chat.postMessage', error: 'is_archived' });  // HTTP 200 with ok: false
mock.fault({ on: 'slack', delayMs: 5000 });                          // slow
mock.fault({ on: 'openai', malformed: true });                       // the reply stops halfway
```

`on` is a service, or a service and an operation. Operation names are the ones in `mock.calls`. Each fault happens once unless you set `times`.

`lostReply` is the one to try first. It separates "it failed" from "I don't know whether it failed", which is where duplicate emails and payments come from.

**By chance.** `chaos` makes a share of all calls fail. The same seed fails in the same places, so you can repeat a run that broke.

```js
await startMocksaas({ chaos: { rate: 0.1, seed: 7, kinds: ['429', '500', 'lostReply'] } });
```

**Rate limits.** Answers 429 with a `Retry-After` once you go too fast.

```js
await startMocksaas({ limits: { 'slack chat.postMessage': { calls: 1, perMs: 1000 } } });
```

## Check what happened

```js
mock.state.stripe.refunds                 // the data, as plain objects
mock.state.gmail.messages.at(-1).subject  // decoded, ready to compare
mock.did('stripe refunds.create').length  // attempts, including failed ones
mock.duplicates()                         // the same write, done more than once
mock.timeline()                           // one line per call, a good failure message
mock.calls                                // everything, in order, without credentials
const restore = mock.snapshot()           // restore() brings this data back
mock.reset()                              // back to the seed
await mock.close()
```

`duplicates()` is the check to add to every test: `assert.deepEqual(mock.duplicates(), [])`.

Check the outcome, not the wording. "One refund, and nothing sent to anyone else" is a test that survives changing the model or the prompt.

[examples/refund-assistant.test.js](examples/refund-assistant.test.js) is a complete example: it reads an inbox, refunds small orders, sends large ones to a person, and is safe to run twice.

**From another language**, use `GET /_mock/calls`, `/_mock/state` and `/_mock/duplicates`, and `POST /_mock/faults` and `/_mock/reset` with JSON bodies.

**Stripe webhooks** are signed so that the SDK accepts them:

```js
const mock = await startMocksaas({ stripeWebhook: { url: 'http://localhost:3000/webhooks', secret: 'whsec_test' } });
// ...
await mock.settled(); // every webhook so far has been answered
```

## What is covered

| Service | Operations |
|---|---|
| Slack | `auth.test`, `chat.postMessage`, `chat.update`, `chat.delete`, `reactions.add`, `conversations.` `list` `info` `open` `history` `replies`, `users.` `list` `info` `lookupByEmail` |
| Gmail | profile; labels list and create; messages list, get, send, modify, trash, untrash, delete; threads get; drafts list, create, send, delete. Search supports `from:` `to:` `subject:` `is:` `in:` `label:`, `-` and quotes |
| HubSpot | contacts, companies, deals and tickets: create, get, list, search, update, archive |
| Google Sheets | create and get; values get, batchGet, update, append, clear; add and delete sheets, delete rows |
| Google Calendar | events list, insert, get, patch, update, delete; free/busy |
| Notion | pages create, retrieve, update; database and data source query with filters and sorts; blocks list and append; search |
| Airtable | list with `filterByFormula`, sorting and paging; get, create, update, upsert, delete |
| Twilio | messages create, list, fetch |
| OpenAI | chat completions and responses, both with tools and streaming; embeddings |
| Anthropic | messages with tools and streaming |
| Stripe | customers; payment intents with confirm and cancel; refunds; events; idempotency keys; signed webhooks |

Anything else returns an error naming the missing endpoint. MockSaaS never guesses, because a mock that returns something plausible is worse than one that stops you.

## Add your own

Your internal API can be a service too, with faults, limits, duplicate detection and the call log included. See [docs/custom-services.md](docs/custom-services.md).

## Limits

- It imitates behaviour that matters to automations, not every field. Keep a few tests against the real sandboxes.
- It does not check permissions or OAuth scopes. Use a fault to simulate a refusal.
- Sheets does not calculate formulas, and Calendar refuses recurring events.
- Embeddings are made from shared words, not meaning. They are enough to test the code around a search, not its quality.
- Chaos counts calls, so work that runs in parallel can meet the same failures in a different order.
- HubSpot's real search takes a moment to notice new records. This one is immediate.
- Data lives in memory and is gone when it stops.
- It listens on `127.0.0.1` only and has no real authentication. Don't expose it to a network.

---

MIT licensed. Built by [NS3 Solutions](https://ns3solutions.in). Not affiliated with any of the services it imitates.
