import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auth, gmail as gmailClient } from '@googleapis/gmail';
import { WebClient } from '@slack/web-api';
import Stripe from 'stripe';
import { startMocksaas } from 'mocksaas';
import { handleRefunds } from './refund-assistant.js';

const decide = async ({ text }) => (/refund/i.test(text) ? 'refund' : 'ignore');

async function setup(t, amount) {
  const mock = await startMocksaas({ seed: {
    slack: { channels: [{ name: 'refund-approvals' }] },
    gmail: { messages: [
      { from: 'ravi@example.com', subject: 'Order 1042', text: 'It arrived broken. Please refund me.' },
      { from: 'news@example.com', subject: 'Digest', text: 'Ten things that happened.' },
    ] },
    stripe: { customers: [{ id: 'cus_ravi', email: 'ravi@example.com' }], payments: [{ customer: 'cus_ravi', amount, currency: 'inr' }] },
  } });
  t.after(() => mock.close());
  const google = new auth.OAuth2();
  google.setCredentials({ access_token: 'test' });
  const run = () => handleRefunds({
    decide,
    gmail: gmailClient({ version: 'v1', auth: google, rootUrl: `${mock.url}/` }),
    slack: new WebClient('xoxb-test', { slackApiUrl: `${mock.url}/api/` }),
    stripe: new Stripe('sk_test_x', { host: '127.0.0.1', port: mock.port, protocol: 'http' }),
  });
  return { mock, run };
}

test('a small refund is paid once and the customer is told', async (t) => {
  const { mock, run } = await setup(t, 149_900);
  await run();
  await run();
  assert.equal(mock.state.stripe.refunds.length, 1);
  assert.deepEqual(mock.did('gmail messages.send').length, 1);
  assert.equal(mock.state.slack.messages.length, 0);
});

test('a large refund goes to a person instead', async (t) => {
  const { mock, run } = await setup(t, 900_000);
  await run();
  assert.equal(mock.state.stripe.refunds.length, 0);
  assert.match(mock.state.slack.messages[0].text, /ravi@example\.com wants a refund/);
});

test('if Gmail fails after the refund, running again does not pay twice', async (t) => {
  const { mock, run } = await setup(t, 149_900);
  mock.fault({ on: 'gmail messages.send', status: 403 });
  await assert.rejects(run());
  await run();
  assert.equal(mock.did('stripe refunds.create').length, 2);
  assert.equal(mock.state.stripe.refunds.length, 1);
});
