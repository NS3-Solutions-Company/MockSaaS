// A small automation: read refund emails, find the payment, refund it or ask a person, then reply.
// Swap `decide` for a call to your model. The tests next to this file don't care who makes the decision.

const LIMIT = 200_000; // in the smallest currency unit, so ₹2,000.00

export async function handleRefunds({ gmail, slack, stripe, decide }) {
  const { data } = await gmail.users.messages.list({ userId: 'me', q: 'in:inbox is:unread' });
  for (const { id } of data.messages ?? []) {
    const { data: mail } = await gmail.users.messages.get({ userId: 'me', id });
    const header = (name) => mail.payload.headers.find((h) => h.name === name)?.value ?? '';
    const text = Buffer.from(mail.payload.body.data, 'base64url').toString();
    if ((await decide({ subject: header('Subject'), text })) !== 'refund') continue;

    const [customer] = (await stripe.customers.list({ email: header('From') })).data;
    const [payment] = customer ? (await stripe.paymentIntents.list({ customer: customer.id })).data : [];

    if (!payment || payment.amount > LIMIT) {
      await slack.chat.postMessage({ channel: 'refund-approvals', text: `${header('From')} wants a refund: ${header('Subject')}` });
    } else {
      // The email's id is the key, so handling the same email twice still refunds once.
      await stripe.refunds.create({ payment_intent: payment.id }, { idempotencyKey: `refund-${id}` });
      const raw = `To: ${header('From')}\r\nSubject: Re: ${header('Subject')}\r\n\r\nYour refund is on its way.`;
      await gmail.users.messages.send({ userId: 'me', requestBody: { threadId: mail.threadId, raw: Buffer.from(raw).toString('base64url') } });
    }
    await gmail.users.messages.modify({ userId: 'me', id, requestBody: { removeLabelIds: ['UNREAD'] } });
  }
}
