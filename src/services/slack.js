// Slack Web API. Slack answers most failures with HTTP 200 and { ok: false }, and so does this.
import { ApiError } from '../api.js';

/** @typedef {import('../api.js').Context} Context */

const fail = (/** @type {string} */ code) => new ApiError(200, code);
export const claims = (/** @type {string[]} */ path) => path[0] === 'api';
export const unauthenticated = () => fail('not_authed');
export const failure = (/** @type {ApiError} */ e) => ({ status: e.status === 200 ? 200 : e.status, body: { ok: false, error: e.status === 429 ? 'ratelimited' : e.extra.code ?? e.message, ...(e.extra.code && { detail: e.message }) } });

export function seed(/** @type {any} */ { channels = [{ name: 'general' }], users = [{ name: 'asha', email: 'asha@example.com' }] }, /** @type {Context} */ ctx) {
  return {
    users: users.map((/** @type {any} */ u) => ({ id: ctx.id('U'), team_id: 'T000001', deleted: false, is_bot: false, real_name: u.name, ...u, profile: { email: u.email, real_name: u.name, ...u.profile } })),
    channels: channels.map((/** @type {any} */ c) => ({ id: ctx.id('C'), is_channel: true, is_private: false, is_archived: false, is_member: true, ...c })),
    messages: /** @type {any[]} */ ([]),
  };
}

export function route(/** @type {import('../api.js').Request} */ { path, query, body }, /** @type {Context} */ ctx) {
  const operation = path.slice(1).join('/');
  const args = { ...Object.fromEntries(query), ...body };
  // The SDK sends structured arguments as JSON strings inside a form.
  for (const key of ['blocks', 'attachments', 'metadata'])
    if (typeof args[key] === 'string') try { args[key] = JSON.parse(args[key]); } catch { args[key] = undefined; }

  const db = ctx.state.slack;
  const ok = (/** @type {any} */ body = {}) => ({ body: { ok: true, ...body } });
  const channel = () => {
    const wanted = String(args.channel ?? '').replace(/^#/, '');
    const found = db.channels.find((/** @type {any} */ c) => c.id === wanted || c.name === wanted) ?? (db.users.some((/** @type {any} */ u) => u.id === wanted) ? openDm(wanted) : null);
    if (!found) throw fail('channel_not_found');
    if (found.is_archived) throw fail('is_archived');
    return found;
  };
  const openDm = (/** @type {string} */ user) => {
    let dm = db.channels.find((/** @type {any} */ c) => c.is_im && c.user === user);
    if (!dm) db.channels.push(dm = { id: ctx.id('D'), is_im: true, user });
    return dm;
  };
  const message = () => {
    const at = channel().id;
    const found = db.messages.find((/** @type {any} */ m) => m.channel === at && m.ts === (args.ts ?? args.timestamp));
    if (!found) throw fail('message_not_found');
    return found;
  };
  const page = (/** @type {any[]} */ all, /** @type {string} */ key) => {
    const limit = Math.min(Number(args.limit) || 100, 1000);
    const start = args.cursor ? Number(Buffer.from(args.cursor, 'base64').toString()) : 0;
    if (!Number.isInteger(start)) throw fail('invalid_cursor');
    const more = start + limit < all.length;
    return ok({ [key]: all.slice(start, start + limit), has_more: more, response_metadata: { next_cursor: more ? Buffer.from(String(start + limit)).toString('base64') : '' } });
  };
  const visible = (/** @type {any} */ { channel: _, ...m }) => m;

  /** @type {Record<string, () => any>} */
  const methods = {
    'auth.test': () => ok({ url: 'https://example.slack.com/', team: 'Example', team_id: 'T000001', user: 'mockbot', user_id: 'UBOT', bot_id: 'BBOT' }),
    'chat.postMessage': () => {
      const to = channel();
      if (!args.text && !args.blocks?.length && !args.attachments?.length) throw fail('no_text');
      const ts = `${Math.floor(Date.now() / 1000)}.${ctx.id('')}`;
      const m = { type: 'message', channel: to.id, user: 'UBOT', bot_id: 'BBOT', ts, text: args.text ?? '', ...(args.blocks && { blocks: args.blocks }), ...(args.attachments && { attachments: args.attachments }), ...(args.thread_ts && { thread_ts: args.thread_ts }) };
      db.messages.push(m);
      return ok({ channel: to.id, ts, message: visible(m) });
    },
    'chat.update': () => {
      const m = message();
      if (args.text !== undefined) m.text = args.text;
      if (args.blocks) m.blocks = args.blocks;
      return ok({ channel: m.channel, ts: m.ts, text: m.text, message: visible(m) });
    },
    'chat.delete': () => {
      const m = message();
      db.messages.splice(db.messages.indexOf(m), 1);
      return ok({ channel: m.channel, ts: m.ts });
    },
    'reactions.add': () => {
      const m = message();
      const all = (m.reactions ??= []);
      if (all.some((/** @type {any} */ r) => r.name === args.name)) throw fail('already_reacted');
      all.push({ name: args.name, users: ['UBOT'], count: 1 });
      return ok();
    },
    'conversations.list': () => page(db.channels.filter((/** @type {any} */ c) => !c.is_im), 'channels'),
    'conversations.info': () => ok({ channel: channel() }),
    'conversations.open': () => {
      if (!db.users.some((/** @type {any} */ u) => u.id === args.users)) throw fail('user_not_found');
      return ok({ channel: { id: openDm(args.users).id } });
    },
    // Newest first, and replies are left out, as Slack does.
    'conversations.history': () => { const at = channel().id; return page(db.messages.filter((/** @type {any} */ m) => m.channel === at && (!m.thread_ts || m.thread_ts === m.ts)).reverse().map(visible), 'messages'); },
    'conversations.replies': () => { const at = channel().id; return page(db.messages.filter((/** @type {any} */ m) => m.channel === at && (m.ts === args.ts || m.thread_ts === args.ts)).map(visible), 'messages'); },
    'users.list': () => page(db.users, 'members'),
    'users.info': () => {
      const user = db.users.find((/** @type {any} */ u) => u.id === args.user);
      if (!user) throw fail('user_not_found');
      return ok({ user });
    },
    'users.lookupByEmail': () => {
      const user = db.users.find((/** @type {any} */ u) => u.email?.toLowerCase() === args.email?.toLowerCase());
      if (!user) throw fail('users_not_found');
      return ok({ user });
    },
  };
  return Object.hasOwn(methods, operation) ? { operation, run: methods[operation] } : null;
}
