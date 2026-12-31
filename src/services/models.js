// OpenAI- and Anthropic-shaped model APIs that answer from a script. Agents can then be tested without
// a key, without cost, and with the same answer every time. They also refuse malformed conversations,
// because a missing tool result is the most common way to break an agent loop.
import { createHash } from 'node:crypto';
import { ApiError } from '../api.js';

/**
 * @typedef {{ name: string, input?: any }} ToolUse
 * @typedef {string | { text?: string, tools?: ToolUse[], when?: string, times?: number, cutOff?: boolean, refuse?: boolean }} Scripted
 */

/** Seed: `{ replies: ['Hello', { tools: [{ name: 'refund', input: { id: 1 } }] }, { when: 'invoice', text: '…' }] }` */
export const seed = (/** @type {any} */ { replies = [] }) => ({ replies: replies.map((/** @type {Scripted} */ r) => { const o = typeof r === 'string' ? { text: r } : { ...r }; return { ...o, left: o.times ?? (o.when ? null : 1) }; }) });

/** Replies with `when` answer whenever it matches. The others are used up in order. */
function next(/** @type {any} */ state, /** @type {string} */ last, /** @type {string[]} */ declared) {
  const usable = state.replies.filter((/** @type {any} */ r) => r.left === null || r.left > 0);
  const reply = usable.find((/** @type {any} */ r) => r.when && new RegExp(r.when, 'i').test(last)) ?? usable.find((/** @type {any} */ r) => !r.when);
  if (!reply) throw new ApiError(400, `mocksaas has no scripted reply left for: ${last.slice(0, 200)}`, { code: 'mocksaas_no_reply' });
  for (const t of reply.tools ?? []) if (!declared.includes(t.name)) throw new ApiError(400, `the script calls the tool "${t.name}", but the request only offers: ${declared.join(', ') || 'none'}`, { code: 'mocksaas_unknown_tool' });
  if (reply.left !== null) reply.left--;
  return reply;
}
const tokens = (/** @type {any} */ v) => Math.max(1, Math.ceil((typeof v === 'string' ? v : JSON.stringify(v ?? '')).length / 4));
const content = (/** @type {any} */ c) => typeof c === 'string' ? c : (c ?? []).map((/** @type {any} */ p) => p.text ?? (typeof p.content === 'string' ? p.content : p.content ? content(p.content) : '')).join('\n');
const pieces = (/** @type {string} */ s) => s.match(/[\s\S]{1,12}/g) ?? [];
const need = (/** @type {any} */ body, /** @type {string[]} */ keys) => { for (const k of keys) if (body[k] === undefined) throw new ApiError(400, `${k}: Field required`, { param: k }); };

/** A vector in which texts that share words are close together, so retrieval code has something to find. */
function embed(/** @type {string} */ text, /** @type {number} */ size) {
  const v = new Float32Array(size);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? ['']) { const h = createHash('md5').update(word).digest(); v[h.readUInt32LE(0) % size] += h[4] & 1 ? 1 : -1; }
  const length = Math.hypot(...v) || 1;
  return v.map((x) => x / length);
}

export const openai = {
  claims: (/** @type {string[]} */ path) => path[0] === 'v1' && ['chat', 'responses', 'embeddings'].includes(path[1]),
  seed,
  unauthenticated: () => new ApiError(401, "You didn't provide an API key.", { code: 'invalid_api_key' }),
  failure: (/** @type {ApiError} */ e) => ({ status: e.status, body: { error: { message: e.message, type: e.status === 429 ? 'rate_limit_error' : e.status >= 500 ? 'server_error' : 'invalid_request_error', param: e.extra.param ?? null, code: e.extra.code ?? (e.status === 429 ? 'rate_limit_exceeded' : null) } } }),
  route(/** @type {import('../api.js').Request} */ { method, path, body }, /** @type {import('../api.js').Context} */ ctx) {
    const what = path.slice(1).join('/');
    if (method !== 'POST') return null;
    const created = Math.floor(Date.now() / 1000);
    if (what === 'embeddings') return { operation: 'embeddings.create', run: () => {
      need(body, ['model', 'input']);
      const inputs = [body.input].flat();
      if (!inputs.length || inputs.includes('')) throw new ApiError(400, "'$.input' is invalid. Please check the API reference.", { param: 'input' });
      const vectors = inputs.map((/** @type {any} */ t) => embed(String(t), body.dimensions ?? 1536));
      return { body: { object: 'list', model: body.model, data: vectors.map((v, index) => ({ object: 'embedding', index, embedding: body.encoding_format === 'base64' ? Buffer.from(v.buffer).toString('base64') : [...v] })), usage: { prompt_tokens: tokens(inputs), total_tokens: tokens(inputs) } } };
    } };
    if (what === 'chat/completions') return { operation: 'chat.completions.create', run: () => {
      need(body, ['model', 'messages']);
      /** @type {Set<string>} */ let open = new Set();
      for (const [i, m] of body.messages.entries()) {
        if (m.role === 'tool') { if (!open.delete(m.tool_call_id)) throw new ApiError(400, "Invalid parameter: messages with role 'tool' must be a response to a preceeding message with 'tool_calls'.", { param: `messages.[${i}].role` }); continue; }
        if (open.size) break;
        open = new Set((m.tool_calls ?? []).map((/** @type {any} */ t) => t.id));
      }
      if (open.size) throw new ApiError(400, `An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'. The following tool_call_ids did not have response messages: ${[...open].join(', ')}`, { param: 'messages' });
      const r = next(ctx.state.openai, content(body.messages.at(-1)?.content), (body.tools ?? []).map((/** @type {any} */ t) => t.function?.name));
      const tool_calls = r.tools?.map((/** @type {ToolUse} */ t) => ({ id: ctx.id('call_'), type: 'function', function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) } }));
      const finish_reason = r.cutOff ? 'length' : tool_calls ? 'tool_calls' : 'stop';
      const usage = { prompt_tokens: tokens(body.messages), completion_tokens: tokens(r), total_tokens: tokens(body.messages) + tokens(r) };
      const base = { id: ctx.id('chatcmpl-'), created, model: body.model };
      if (!body.stream) return { body: { ...base, object: 'chat.completion', choices: [{ index: 0, finish_reason, logprobs: null, message: { role: 'assistant', content: r.refuse ? null : r.text ?? null, refusal: r.refuse ? r.text ?? 'I cannot help with that.' : null, ...(tool_calls && { tool_calls }) } }], usage } };
      const chunk = (/** @type {any} */ delta, /** @type {string | null} */ finish = null) => ({ data: { ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] } });
      return { events: [
        chunk({ role: 'assistant', content: '' }), ...pieces(r.text ?? '').map((s) => chunk({ content: s })),
        // Arguments arrive in fragments that are not valid JSON on their own.
        ...(tool_calls ?? []).flatMap((/** @type {any} */ t, /** @type {number} */ index) => [chunk({ tool_calls: [{ index, id: t.id, type: 'function', function: { name: t.function.name, arguments: '' } }] }), ...pieces(t.function.arguments).map((s) => chunk({ tool_calls: [{ index, function: { arguments: s } }] }))]),
        chunk({}, finish_reason), ...(body.stream_options?.include_usage ? [{ data: { ...base, object: 'chat.completion.chunk', choices: [], usage } }] : []), { data: '[DONE]' },
      ] };
    } };
    if (what === 'responses') return { operation: 'responses.create', run: () => {
      need(body, ['model', 'input']);
      const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input;
      const answered = new Set(input.filter((/** @type {any} */ i) => i.type === 'function_call_output').map((/** @type {any} */ i) => i.call_id));
      const forgotten = input.find((/** @type {any} */ i) => i.type === 'function_call' && !answered.has(i.call_id));
      if (forgotten) throw new ApiError(400, `No tool output found for function call ${forgotten.call_id}.`, { param: 'input' });
      const end = input.at(-1);
      const r = next(ctx.state.openai, content(end?.output ?? end?.content), (body.tools ?? []).map((/** @type {any} */ t) => t.name));
      const output = [
        ...(r.text !== undefined ? [{ id: ctx.id('msg_'), type: 'message', role: 'assistant', status: r.cutOff ? 'incomplete' : 'completed', content: [r.refuse ? { type: 'refusal', refusal: r.text } : { type: 'output_text', text: r.text, annotations: [] }] }] : []),
        ...(r.tools ?? []).map((/** @type {ToolUse} */ t) => ({ id: ctx.id('fc_'), type: 'function_call', call_id: ctx.id('call_'), name: t.name, arguments: JSON.stringify(t.input ?? {}), status: 'completed' })),
      ];
      const done = { id: ctx.id('resp_'), object: 'response', created_at: created, model: body.model, status: r.cutOff ? 'incomplete' : 'completed', incomplete_details: r.cutOff ? { reason: 'max_output_tokens' } : null, error: null, output, usage: { input_tokens: tokens(input), output_tokens: tokens(r), total_tokens: tokens(input) + tokens(r) } };
      if (!body.stream) return { body: done };
      let sequence_number = 0;
      const event = (/** @type {string} */ type, /** @type {any} */ data) => ({ event: type, data: { type, sequence_number: sequence_number++, ...data } });
      return { events: [event('response.created', { response: { ...done, status: 'in_progress', output: [] } }), ...output.flatMap((item, output_index) => {
        const at = { item_id: item.id, output_index };
        const empty = item.type === 'message' ? { ...item, status: 'in_progress', content: [] } : { ...item, status: 'in_progress', arguments: '' };
        const text = item.type === 'message' ? item.content[0].text ?? item.content[0].refusal ?? '' : item.arguments;
        const name = item.type === 'message' ? 'response.output_text' : 'response.function_call_arguments';
        const part = { ...at, content_index: 0 };
        return [event('response.output_item.added', { output_index, item: empty }), ...(item.type === 'message' ? [event('response.content_part.added', { ...part, part: { type: 'output_text', text: '', annotations: [] } })] : []),
          ...pieces(text).map((delta) => event(`${name}.delta`, { ...part, delta })), event(`${name}.done`, item.type === 'message' ? { ...part, text } : { ...at, name: item.name, arguments: text }),
          ...(item.type === 'message' ? [event('response.content_part.done', { ...part, part: item.content[0] })] : []), event('response.output_item.done', { output_index, item })];
      }), event(r.cutOff ? 'response.incomplete' : 'response.completed', { response: done })] };
    } };
    return null;
  },
};

const TYPES = /** @type {Record<number, string>} */ ({ 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 429: 'rate_limit_error', 500: 'api_error', 529: 'overloaded_error' });
export const anthropic = {
  claims: (/** @type {string[]} */ path) => path[0] === 'v1' && path[1] === 'messages',
  seed,
  unauthenticated: () => new ApiError(401, 'x-api-key header is required'),
  failure: (/** @type {ApiError} */ e) => ({ status: e.status, body: { type: 'error', error: { type: TYPES[e.status] ?? 'invalid_request_error', message: e.message } } }),
  route(/** @type {import('../api.js').Request} */ { method, path, body, headers }, /** @type {import('../api.js').Context} */ ctx) {
    if (method !== 'POST' || path.length !== 2) return null;
    return { operation: 'messages.create', run: () => {
      need(body, ['model', 'max_tokens', 'messages']);
      if (!headers['anthropic-version']) throw new ApiError(400, 'anthropic-version: header is required');
      const { messages } = body;
      if (messages[0]?.role !== 'user') throw new ApiError(400, 'messages: first message must use the "user" role');
      messages.forEach((/** @type {any} */ m, /** @type {number} */ i) => {
        const blocks = Array.isArray(m.content) ? m.content : [];
        const uses = m.role === 'assistant' ? blocks.filter((/** @type {any} */ b) => b.type === 'tool_use').map((/** @type {any} */ b) => b.id) : [];
        const results = (Array.isArray(messages[i + 1]?.content) ? messages[i + 1].content : []).filter((/** @type {any} */ b) => b.type === 'tool_result').map((/** @type {any} */ b) => b.tool_use_id);
        const lost = uses.filter((/** @type {string} */ id) => !results.includes(id));
        if (lost.length) throw new ApiError(400, `messages.${i}: \`tool_use\` ids were found without \`tool_result\` blocks immediately after: ${lost.join(', ')}. Each \`tool_use\` block must have a corresponding \`tool_result\` block in the next message.`);
      });
      const r = next(ctx.state.anthropic, content(messages.at(-1).content), (body.tools ?? []).map((/** @type {any} */ t) => t.name));
      const blocks = [...(r.text !== undefined ? [{ type: 'text', text: r.text, citations: null }] : []), ...(r.tools ?? []).map((/** @type {ToolUse} */ t) => ({ type: 'tool_use', id: ctx.id('toolu_'), name: t.name, input: t.input ?? {} }))];
      const message = { id: ctx.id('msg_'), type: 'message', role: 'assistant', model: body.model, content: blocks, stop_reason: r.cutOff ? 'max_tokens' : r.refuse ? 'refusal' : r.tools ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: tokens([body.system, messages]), output_tokens: tokens(r), cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
      if (!body.stream) return { body: message };
      const event = (/** @type {string} */ type, /** @type {any} */ data = {}) => ({ event: type, data: { type, ...data } });
      return { events: [event('message_start', { message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 1 } } }), ...blocks.flatMap((b, index) => [
        event('content_block_start', { index, content_block: b.type === 'text' ? { ...b, text: '' } : { ...b, input: {} } }),
        ...pieces('text' in b ? b.text : JSON.stringify(b.input)).map((s) => event('content_block_delta', { index, delta: b.type === 'text' ? { type: 'text_delta', text: s } : { type: 'input_json_delta', partial_json: s } })),
        event('content_block_stop', { index }),
      ]), event('message_delta', { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: message.usage.output_tokens } }), event('message_stop')] };
    } };
  },
};
