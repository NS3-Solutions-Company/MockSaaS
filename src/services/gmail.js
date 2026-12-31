// Gmail API v1 for one mailbox ("me").
import { ApiError, google } from '../api.js';

/** @typedef {import('../api.js').Context} Context */

export const { unauthenticated, failure } = google;
export const claims = (/** @type {string[]} */ path) => path[0] === 'gmail' || (path[0] === 'upload' && path[1] === 'gmail');

const SYSTEM_LABELS = ['INBOX', 'SENT', 'DRAFT', 'TRASH', 'SPAM', 'UNREAD', 'STARRED', 'IMPORTANT'];

const quoted = (/** @type {string} */ s) => Buffer.from(s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
/** Decodes headers such as `=?UTF-8?B?4oK5?=`. */
const words = (/** @type {string} */ s) => s.replace(/(\?=)\s+(=\?)/g, '$1$2').replace(/=\?([\w-]+)\?([BQ])\?([^?]*)\?=/gi, (_, charset, how, text) =>
  (/b/i.test(how) ? Buffer.from(text, 'base64') : quoted(text.replaceAll('_', ' '))).toString(/utf-?8/i.test(charset) ? 'utf8' : 'latin1'));

/** Turns raw email text into Gmail's payload tree. @returns {any} */
export function parseMime(/** @type {string} */ raw, partId = '') {
  const [, head, , body = ''] = raw.match(/^([\s\S]*?)(\r?\n\r?\n)([\s\S]*)$/) ?? [null, raw, '', ''];
  const headers = head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/).filter((l) => l.includes(':'))
    .map((l) => ({ name: l.slice(0, l.indexOf(':')), value: words(l.slice(l.indexOf(':') + 1).trim()) }));
  const type = header({ headers }, 'content-type') || 'text/plain';
  const part = { partId, mimeType: type.split(';')[0].trim().toLowerCase(), filename: type.match(/name="?([^";]+)/i)?.[1] ?? '', headers };
  const boundary = type.match(/boundary="?([^";]+)/i)?.[1];
  if (boundary) {
    const parts = `\r\n${body}`.split(new RegExp(`\\r?\\n--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*(?=\\r?\\n|$)`)).slice(1, -1);
    return { ...part, body: { size: 0 }, parts: parts.map((p, i) => parseMime(p.replace(/^\r?\n/, ''), partId ? `${partId}.${i}` : String(i))) };
  }
  const encoding = header({ headers }, 'content-transfer-encoding').toLowerCase();
  const data = encoding === 'base64' ? Buffer.from(body, 'base64') : encoding === 'quoted-printable' ? quoted(body) : Buffer.from(body);
  return { ...part, body: { size: data.length, data: data.toString('base64url') } };
}

const header = (/** @type {any} */ payload, /** @type {string} */ name) => payload.headers.find((/** @type {any} */ h) => h.name.toLowerCase() === name)?.value ?? '';
const textOf = (/** @type {any} */ p) => /** @type {string} */ (p.parts ? p.parts.map(textOf).join(' ') : p.mimeType.startsWith('text/') ? Buffer.from(p.body.data, 'base64url').toString() : '');

function store(/** @type {string} */ raw, /** @type {string[]} */ labelIds, /** @type {Context} */ ctx, /** @type {any[]} */ messages, threadId = '') {
  const id = ctx.id('msg');
  const payload = parseMime(raw);
  // `from`, `to`, `subject` and `text` are extras for reading in tests. They are not sent over the API.
  const m = { id, threadId: threadId || id, labelIds, snippet: textOf(payload).replace(/\s+/g, ' ').trim().slice(0, 200), internalDate: String(Date.now()), sizeEstimate: raw.length, payload, raw, from: header(payload, 'from'), to: header(payload, 'to'), subject: header(payload, 'subject'), text: textOf(payload).trim() };
  messages.push(m);
  return m;
}

export function seed(/** @type {any} */ { address = 'me@example.com', messages = [] }, /** @type {Context} */ ctx) {
  /** @type {any[]} */ const all = [];
  for (const m of messages) {
    const line = (/** @type {any} */ v) => String(v ?? '').replace(/[\r\n]+/g, ' ');
    store(`From: ${line(m.from ?? 'someone@example.com')}\r\nTo: ${line(m.to ?? address)}\r\nSubject: ${line(m.subject)}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${m.text ?? ''}`, m.labelIds ?? ['INBOX', 'UNREAD'], ctx, all, m.threadId);
  }
  return { address, messages: all, drafts: [], labels: SYSTEM_LABELS.map((id) => ({ id, name: id, type: 'system' })) };
}

/** Supports the common operators. Anything else is an error, because quietly ignoring one would return the wrong mail. */
function search(/** @type {any} */ m, /** @type {string} */ q) {
  return [...q.matchAll(/(-?)(?:(\w+):)?(?:"([^"]*)"|(\S+))/g)].every(([, not, op, quotedText, word]) => {
    const value = (quotedText ?? word).toLowerCase();
    const has = (/** @type {string} */ s) => s.toLowerCase().includes(value);
    const label = { unread: 'UNREAD', starred: 'STARRED', important: 'IMPORTANT' }[value] ?? value.toUpperCase();
    let hit;
    if (!op) hit = has(m.subject) || has(m.text) || has(m.from) || has(m.to);
    else if (op === 'from' || op === 'to' || op === 'subject') hit = has(m[op]);
    else if (op === 'is' && value === 'read') hit = !m.labelIds.includes('UNREAD');
    else if (op === 'in' && value === 'anywhere') hit = true;
    else if (op === 'is' || op === 'in' || op === 'label') hit = m.labelIds.includes(label);
    else throw new ApiError(400, `mocksaas does not support the Gmail search operator "${op}:"`, { code: 'mocksaas_not_implemented' });
    return not ? !hit : hit;
  });
}

export function route(/** @type {import('../api.js').Request} */ { method, path, query, body }, /** @type {Context} */ ctx) {
  // /gmail/v1/users/me/messages/..., or /upload/gmail/v1/... for media uploads
  const at = path.slice(path[0] === 'upload' ? 2 : 1);
  if (at[0] !== 'v1' || at[1] !== 'users') return null;
  const [, , who, collection, item, verb] = at;
  const box = ctx.state.gmail;
  if (who !== 'me' && who !== box.address) throw new ApiError(403, `Delegation denied for ${who}`);
  const get = (/** @type {any[]} */ all, /** @type {string} */ wanted) => {
    const found = all.find((x) => x.id === wanted);
    if (!found) throw new ApiError(404, 'Requested entity was not found.');
    return found;
  };
  const brief = (/** @type {any} */ m) => ({ id: m.id, threadId: m.threadId, labelIds: m.labelIds });
  const view = (/** @type {any} */ m, format = 'full') => {
    const { from, to, subject, text, raw, payload, ...base } = m;
    if (format === 'raw') return { ...base, raw: Buffer.from(raw).toString('base64url') };
    if (format === 'minimal') return base;
    if (format !== 'metadata') return { ...base, payload };
    const wanted = query.getAll('metadataHeaders').map((h) => h.toLowerCase());
    return { ...base, payload: { mimeType: payload.mimeType, headers: payload.headers.filter((/** @type {any} */ h) => !wanted.length || wanted.includes(h.name.toLowerCase())) } };
  };
  const rawOf = (/** @type {any} */ b) => {
    const raw = typeof b === 'string' ? b : typeof b?.raw === 'string' ? Buffer.from(b.raw, 'base64url').toString() : '';
    if (!raw) throw new ApiError(400, "'raw' RFC822 payload message string or uploading message via /upload/* URL required");
    return raw;
  };
  const deliver = (/** @type {string} */ raw, /** @type {string | undefined} */ threadId) => {
    const { headers } = parseMime(raw);
    if (!['to', 'cc', 'bcc'].some((h) => header({ headers }, h).includes('@'))) throw new ApiError(400, 'Recipient address required');
    if (threadId && !box.messages.some((/** @type {any} */ m) => m.threadId === threadId)) throw new ApiError(404, 'Requested entity was not found.');
    return store(raw, ['SENT'], ctx, box.messages, threadId);
  };
  const list = (/** @type {any[]} */ all, /** @type {string} */ key) => {
    const max = Math.min(Number(query.get('maxResults')) || 100, 500);
    const start = Number(query.get('pageToken')) || 0;
    return { body: { ...(all.length && { [key]: all.slice(start, start + max) }), resultSizeEstimate: all.length, ...(start + max < all.length && { nextPageToken: String(start + max) }) } };
  };
  const relabel = (/** @type {any} */ m, /** @type {string[]} */ add = [], /** @type {string[]} */ remove = []) => {
    const unknown = [...add, ...remove].find((l) => !box.labels.some((/** @type {any} */ x) => x.id === l));
    if (unknown) throw new ApiError(400, `Invalid label: ${unknown}`);
    m.labelIds = [...new Set([...m.labelIds, ...add])].filter((l) => !remove.includes(l));
    return { body: brief(m) };
  };

  /** @type {Record<string, () => import('../api.js').Reply>} */
  const operations = {
    'GET profile': () => ({ body: { emailAddress: box.address, messagesTotal: box.messages.length, threadsTotal: new Set(box.messages.map((/** @type {any} */ m) => m.threadId)).size, historyId: '1' } }),
    'GET labels': () => ({ body: { labels: box.labels } }),
    'POST labels': () => {
      if (!body.name) throw new ApiError(400, 'Label name required');
      if (box.labels.some((/** @type {any} */ l) => l.name.toLowerCase() === body.name.toLowerCase())) throw new ApiError(409, 'Label name exists or conflicts');
      const label = { id: ctx.id('Label_'), name: body.name, type: 'user' };
      box.labels.push(label);
      return { body: label };
    },
    'GET messages': () => {
      const [q, labels] = [query.get('q') ?? '', query.getAll('labelIds')];
      const hidden = /in:(trash|spam|anywhere)/i.test(q) || query.get('includeSpamTrash') === 'true' ? [] : ['TRASH', 'SPAM'];
      const found = box.messages.filter((/** @type {any} */ m) => labels.every((l) => m.labelIds.includes(l)) && !m.labelIds.some((/** @type {string} */ l) => hidden.includes(l) && !labels.includes(l)) && search(m, q));
      return list(found.reverse().map((/** @type {any} */ m) => ({ id: m.id, threadId: m.threadId })), 'messages');
    },
    'GET messages/*': () => ({ body: view(get(box.messages, item), query.get('format')?.toLowerCase()) }),
    'POST messages/send': () => ({ body: brief(deliver(rawOf(body), body.threadId)) }),
    'POST messages/*/modify': () => relabel(get(box.messages, item), body.addLabelIds, body.removeLabelIds),
    'POST messages/*/trash': () => relabel(get(box.messages, item), ['TRASH'], ['INBOX']),
    'POST messages/*/untrash': () => relabel(get(box.messages, item), [], ['TRASH']),
    'DELETE messages/*': () => { box.messages.splice(box.messages.indexOf(get(box.messages, item)), 1); return { status: 204, body: null }; },
    'GET threads/*': () => {
      const messages = box.messages.filter((/** @type {any} */ m) => m.threadId === item);
      if (!messages.length) throw new ApiError(404, 'Requested entity was not found.');
      return { body: { id: item, messages: messages.map((/** @type {any} */ m) => view(m, query.get('format')?.toLowerCase())) } };
    },
    'GET drafts': () => list(box.drafts.map((/** @type {any} */ d) => ({ id: d.id, message: { id: d.id, threadId: d.threadId || d.id } })), 'drafts'),
    'POST drafts': () => {
      const raw = rawOf(body.message);
      const { headers } = parseMime(raw);
      const draft = { id: ctx.id('draft'), raw, threadId: body.message.threadId ?? '', to: header({ headers }, 'to'), subject: header({ headers }, 'subject') };
      box.drafts.push(draft);
      return { body: { id: draft.id, message: { id: draft.id, threadId: draft.threadId || draft.id, labelIds: ['DRAFT'] } } };
    },
    'POST drafts/send': () => {
      const draft = get(box.drafts, body.id);
      const sent = deliver(draft.raw, draft.threadId || undefined);
      box.drafts.splice(box.drafts.indexOf(draft), 1);
      return { body: brief(sent) };
    },
    'DELETE drafts/*': () => { box.drafts.splice(box.drafts.indexOf(get(box.drafts, item)), 1); return { status: 204, body: null }; },
  };
  const exact = [method, [collection, item, verb].filter(Boolean).join('/')].join(' ');
  const pattern = Object.hasOwn(operations, exact) ? exact : `${method} ${[collection, item && '*', verb].filter(Boolean).join('/')}`;
  if (!Object.hasOwn(operations, pattern)) return null;
  const last = pattern.split(' ')[1].split('/').filter((p) => p !== '*');
  const named = last.length > 1 || last[0] === 'profile' ? last.join('.') : `${last[0]}.${{ GET: item ? 'get' : 'list', POST: 'create', DELETE: 'delete' }[method]}`;
  return { operation: named, run: operations[pattern] };
}
