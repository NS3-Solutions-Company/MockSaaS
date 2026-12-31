// Twilio: sending SMS and WhatsApp messages. Nothing is delivered, so no phone ever rings.
import { ApiError, page } from '../api.js';

const CODE = /** @type {Record<number, number>} */ ({ 401: 20003, 404: 20404, 429: 20429 });
export const claims = (/** @type {string[]} */ path) => path[0] === '2010-04-01';
export const unauthenticated = () => new ApiError(401, 'Authenticate');
export const failure = (/** @type {ApiError} */ e) => { const code = e.extra.code ?? CODE[e.status] ?? 20500; return { status: e.status, body: { code, message: e.message, more_info: `https://www.twilio.com/docs/errors/${code}`, status: e.status } }; };

/** Seed: `{ numbers: ['+15005550006'], optedOut: ['+919800000000'] }` */
export const seed = (/** @type {any} */ { numbers = ['+15005550006'], optedOut = [] }) => ({ numbers, optedOut, messages: /** @type {any[]} */ ([]) });

const bare = (/** @type {any} */ n) => String(n ?? '').replace(/^whatsapp:/, '');
/** Messages longer than 160 characters, or 70 with a single emoji, are billed as several. */
const segments = (/** @type {string} */ s) => { const plain = /^[\n\r\x20-\x7e£¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ¤¡ÄÖÑÜ§¿äöñüà€]*$/.test(s); const [one, more] = plain ? [160, 153] : [70, 67]; return s.length <= one ? 1 : Math.ceil(s.length / more); };

export function route(/** @type {import('../api.js').Request} */ { method, path, query, body }, /** @type {import('../api.js').Context} */ ctx) {
  if (path[1] !== 'Accounts' || !/^Messages(\.json)?$/.test(path[3] ?? '')) return null;
  const db = ctx.state.twilio;
  const id = path[4]?.replace(/\.json$/, '');
  if (!id && method === 'POST') return { operation: 'messages.create', run: () => {
    const [to, from] = [body.To, body.From];
    if (!to) throw new ApiError(400, "A 'To' phone number is required.", { code: 21604 });
    if (!/^\+[1-9]\d{6,14}$/.test(bare(to))) throw new ApiError(400, `Invalid 'To' Phone Number: ${to}`, { code: 21211 });
    if (!from && !body.MessagingServiceSid) throw new ApiError(400, "A 'From' phone number is required.", { code: 21603 });
    if (from && !db.numbers.includes(bare(from))) throw new ApiError(400, `The 'From' phone number provided (${from}) is not a valid message-capable Twilio phone number for this destination.`, { code: 21606 });
    if (!body.Body && !body.MediaUrl && !body.ContentSid) throw new ApiError(400, 'Message body is required.', { code: 21602 });
    if (String(body.Body ?? '').length > 1600) throw new ApiError(400, 'The concatenated message body exceeds the 1600 character limit.', { code: 21617 });
    if (db.optedOut.includes(bare(to))) throw new ApiError(400, 'Attempt to send to unsubscribed recipient', { code: 21610 });
    const now = new Date().toUTCString().replace('GMT', '+0000');
    const m = { sid: `SM${ctx.id('').padStart(32, '0')}`, account_sid: path[2], to, from: from ?? null, messaging_service_sid: body.MessagingServiceSid ?? null, body: body.Body ?? '', status: 'queued', direction: 'outbound-api', num_segments: String(segments(body.Body ?? '')), num_media: '0', price: null, price_unit: 'USD', error_code: null, error_message: null, date_created: now, date_updated: now, date_sent: null, api_version: '2010-04-01', uri: '' };
    db.messages.push(m);
    return { status: 201, body: m };
  } };
  if (!id && method === 'GET') return { operation: 'messages.list', run: () => {
    const all = [...db.messages].reverse().filter((/** @type {any} */ m) => (!query.get('To') || m.to === query.get('To')) && (!query.get('From') || m.from === query.get('From')));
    const { rows, next } = page(all, query.get('PageSize') ?? 50, query.get('PageToken'), 1000);
    return { body: { messages: rows, page_size: rows.length, page: Number(query.get('Page') ?? 0), next_page_uri: next ? `/${path.join('/')}?PageSize=${query.get('PageSize') ?? 50}&PageToken=${next}` : null } };
  } };
  if (id && method === 'GET') return { operation: 'messages.fetch', run: () => { const m = db.messages.find((/** @type {any} */ x) => x.sid === id); if (!m) throw new ApiError(404, `The requested resource /${path.join('/')} was not found`); return { body: m }; } };
  return null;
}
