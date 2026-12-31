#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { startMocksaas } from '../src/server.js';

const HELP = `mocksaas: the business apps your automations use, on your own machine

  --port <n>              port to listen on (default 4010)
  --host <address>        address to listen on (default 127.0.0.1, this machine only)
  --seed <file.json>      starting data, see examples/seed.json
  --webhook <url>         send Stripe events here, signed
  --webhook-secret <s>    secret to sign them with (default whsec_mocksaas)
  --chaos <rate>          make this share of calls fail, for example 0.1
  --chaos-seed <n>        repeat the same failures (default 1)`;

try {
  const { values } = parseArgs({ options: {
    port: { type: 'string', default: '4010' }, host: { type: 'string', default: '127.0.0.1' }, seed: { type: 'string' },
    webhook: { type: 'string' }, 'webhook-secret': { type: 'string', default: 'whsec_mocksaas' },
    chaos: { type: 'string' }, 'chaos-seed': { type: 'string', default: '1' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) console.log(HELP);
  else {
    const mock = await startMocksaas({
      port: Number(values.port), host: values.host,
      seed: values.seed ? JSON.parse(readFileSync(values.seed, 'utf8')) : {},
      ...(values.webhook && { stripeWebhook: { url: values.webhook, secret: values['webhook-secret'] } }),
      ...(values.chaos && { chaos: { rate: Number(values.chaos), seed: Number(values['chaos-seed']) } }),
    });
    const { url } = mock;
    console.log(`mocksaas is running. Watch it at ${url}/_mock

  Slack               slackApiUrl  ${url}/api/
  Gmail, Sheets,
  Google Calendar     rootUrl      ${url}/
  HubSpot             basePath     ${url}
  Stripe              host, port   ${values.host}, ${mock.port} (protocol: http)
  Notion              baseUrl      ${url}
  Airtable            endpointUrl  ${url}
  OpenAI              baseURL      ${url}/v1
  Anthropic           baseURL      ${url}
  Twilio              ${url}/2010-04-01/...
  MCP for AI agents   ${url}/mcp`);
  }
} catch (error) {
  console.error(`mocksaas: ${/** @type {Error} */ (error).message}`);
  process.exitCode = 1;
}
