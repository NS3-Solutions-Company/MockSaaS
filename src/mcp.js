// The same services as tools for an AI agent, over MCP's Streamable HTTP transport.
// Tool calls go through the same code as API calls, so faults, limits and the call log all apply.

/**
 * @typedef {{ method: string, path: string, query?: Record<string, any>, body?: any }} Ask
 * @typedef {{ description: string, input: Record<string, string>, optional?: string[], readOnly?: boolean, ask: (input: any) => Ask, show?: (body: any) => any }} Tool
 */

const e = encodeURIComponent;
const letter = (/** @type {any} */ i) => Buffer.from(`To: ${oneLine(i.to)}\r\nSubject: ${oneLine(i.subject)}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${i.text}`).toString('base64url');
const oneLine = (/** @type {any} */ s) => String(s).replace(/[\r\n]+/g, ' ');

/** @type {Record<string, Tool>} */
export const TOOLS = {
  slack_post_message: { description: 'Post a message to a Slack channel or user.', input: { channel: 'Channel name or id', text: 'Message text' }, ask: (i) => ({ method: 'POST', path: '/api/chat.postMessage', body: i }), show: (b) => ({ channel: b.channel, ts: b.ts }) },
  slack_find_user: { description: 'Find a Slack user by email address.', input: { email: 'Email address' }, readOnly: true, ask: (i) => ({ method: 'GET', path: '/api/users.lookupByEmail', query: i }), show: (b) => ({ id: b.user.id, name: b.user.name }) },
  gmail_search: { description: 'Search the mailbox with Gmail search syntax. Returns message ids.', input: { query: 'For example: from:ravi@example.com is:unread' }, readOnly: true, ask: (i) => ({ method: 'GET', path: '/gmail/v1/users/me/messages', query: { q: i.query } }), show: (b) => b.messages ?? [] },
  gmail_read: { description: 'Read one email.', input: { id: 'Message id' }, readOnly: true, ask: (i) => ({ method: 'GET', path: `/gmail/v1/users/me/messages/${e(i.id)}` }), show: (b) => ({ threadId: b.threadId, ...Object.fromEntries(b.payload.headers.filter((/** @type {any} */ h) => /^(from|to|subject|date)$/i.test(h.name)).map((/** @type {any} */ h) => [h.name.toLowerCase(), h.value])), text: Buffer.from((b.payload.body?.data ?? b.payload.parts?.find((/** @type {any} */ p) => p.mimeType === 'text/plain')?.body?.data ?? ''), 'base64url').toString() }) },
  gmail_send: { description: 'Send an email.', input: { to: 'Recipient', subject: 'Subject', text: 'Plain text body', threadId: 'Thread to reply in' }, optional: ['threadId'], ask: (i) => ({ method: 'POST', path: '/gmail/v1/users/me/messages/send', body: { raw: letter(i), ...(i.threadId && { threadId: i.threadId }) } }) },
  hubspot_find_contact: { description: 'Find a CRM contact by email address.', input: { email: 'Email address' }, readOnly: true, ask: (i) => ({ method: 'POST', path: '/crm/v3/objects/contacts/search', body: { filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: i.email }] }], properties: ['email', 'firstname', 'lastname', 'phone', 'lifecyclestage'] } }), show: (b) => b.results },
  hubspot_update_contact: { description: 'Change one property of a CRM contact.', input: { id: 'Contact id', property: 'Property name', value: 'New value' }, ask: (i) => ({ method: 'PATCH', path: `/crm/v3/objects/contacts/${e(i.id)}`, body: { properties: { [i.property]: i.value } } }) },
  stripe_find_payments: { description: 'List the payments of a customer.', input: { customer: 'Customer id, such as cus_123' }, readOnly: true, ask: (i) => ({ method: 'GET', path: '/v1/payment_intents', query: i }), show: (b) => b.data },
  stripe_find_customer: { description: 'Find a Stripe customer by email address.', input: { email: 'Email address' }, readOnly: true, ask: (i) => ({ method: 'GET', path: '/v1/customers', query: i }), show: (b) => b.data },
  stripe_refund: { description: 'Refund a payment, fully or in part.', input: { payment_intent: 'Payment id, such as pi_123', amount: 'Amount in the smallest unit. Leave out for a full refund' }, optional: ['amount'], ask: (i) => ({ method: 'POST', path: '/v1/refunds', body: i }) },
  sheets_read: { description: 'Read a range of a spreadsheet.', input: { spreadsheet: 'Spreadsheet id', range: 'For example: Orders!A1:C20' }, readOnly: true, ask: (i) => ({ method: 'GET', path: `/v4/spreadsheets/${e(i.spreadsheet)}/values/${e(i.range)}` }), show: (b) => b.values ?? [] },
  sheets_append_row: { description: 'Add a row to the end of a sheet.', input: { spreadsheet: 'Spreadsheet id', sheet: 'Sheet name', values: 'Cells of the new row, as a JSON list' }, ask: (i) => ({ method: 'POST', path: `/v4/spreadsheets/${e(i.spreadsheet)}/values/${e(i.sheet)}:append`, query: { valueInputOption: 'USER_ENTERED' }, body: { values: [typeof i.values === 'string' ? JSON.parse(i.values) : i.values] } }) },
  calendar_list_events: { description: 'List calendar events between two times.', input: { from: 'ISO time with offset', to: 'ISO time with offset' }, readOnly: true, ask: (i) => ({ method: 'GET', path: '/calendar/v3/calendars/primary/events', query: { timeMin: i.from, timeMax: i.to, singleEvents: 'true', orderBy: 'startTime' } }), show: (b) => b.items.map((/** @type {any} */ x) => ({ id: x.id, summary: x.summary, start: x.start, end: x.end })) },
  calendar_create_event: { description: 'Create a calendar event.', input: { summary: 'Title', start: 'ISO time with offset', end: 'ISO time with offset', attendee: 'Email address to invite' }, optional: ['attendee'], ask: (i) => ({ method: 'POST', path: '/calendar/v3/calendars/primary/events', body: { summary: i.summary, start: { dateTime: i.start }, end: { dateTime: i.end }, ...(i.attendee && { attendees: [{ email: i.attendee }] }) } }) },
  sms_send: { description: 'Send a text message.', input: { to: 'Phone number in +country format', body: 'Message' }, ask: (i) => ({ method: 'POST', path: '/2010-04-01/Accounts/ACmock/Messages.json', body: { To: i.to, From: '+15005550006', Body: i.body } }) },
};

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** Answers one JSON-RPC message. @returns {Promise<any>} undefined for notifications, which get no answer */
export async function answer(/** @type {any} */ message, /** @type {(ask: Ask) => Promise<{ status: number, body?: any, lost?: boolean }>} */ perform) {
  const { id, method, params = {} } = message ?? {};
  if (id === undefined || id === null) return undefined;
  const reply = (/** @type {any} */ result) => ({ jsonrpc: '2.0', id, result });
  const refuse = (/** @type {number} */ code, /** @type {string} */ text) => ({ jsonrpc: '2.0', id, error: { code, message: text } });
  switch (method) {
    case 'initialize': return reply({ protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'mocksaas', version: '0.2.0' }, instructions: 'Test copies of business tools. Nothing here reaches a real person or account.' });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: { type: 'object', properties: Object.fromEntries(Object.entries(t.input).map(([k, description]) => [k, { description, ...(k !== 'values' && { type: 'string' }) }])), required: Object.keys(t.input).filter((k) => !t.optional?.includes(k)), additionalProperties: false }, annotations: { readOnlyHint: !!t.readOnly, destructiveHint: name === 'stripe_refund' } })) });
    case 'tools/call': {
      if (!Object.hasOwn(TOOLS, params.name)) return refuse(-32602, `Unknown tool: ${params.name}`);
      const tool = TOOLS[params.name];
      const input = params.arguments ?? {};
      const gone = Object.keys(tool.input).filter((k) => !tool.optional?.includes(k) && (input[k] === undefined || input[k] === ''));
      // Failures go to the model as text it can react to, not as protocol errors.
      const say = (/** @type {any} */ v, isError = false) => reply({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }], ...(isError && { isError }) });
      if (gone.length) return say(`Missing: ${gone.join(', ')}`, true);
      let ask;
      try { ask = tool.ask(input); } catch (error) { return say(`Could not use that input: ${/** @type {Error} */ (error).message}`, true); }
      const { status, body, lost } = await perform(ask);
      if (lost) return say('The connection closed before an answer arrived. It is not known whether this was done.', true);
      if (status >= 400 || body?.ok === false) return say(body?.error?.message ?? body?.message ?? body?.error ?? `failed with status ${status}`, true);
      return say(tool.show ? tool.show(body) : body ?? 'Done');
    }
    default: return refuse(-32601, `Method not found: ${method}`);
  }
}
