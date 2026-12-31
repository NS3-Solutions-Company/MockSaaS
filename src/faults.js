// Failures you ask for, failures by chance, and rate limits.

/**
 * @typedef {{ on: string, times?: number, status?: number, retryAfter?: number, error?: string, lostReply?: boolean, malformed?: boolean, delayMs?: number }} Fault
 * @typedef {{ rate: number, seed?: number, kinds?: ('429' | '500' | '503' | 'lostReply' | 'malformed' | 'delay')[], only?: string[], delayMs?: number }} Chaos
 * @typedef {Record<string, { calls: number, perMs: number }>} Limits
 */

const KINDS = ['429', '500', '503', 'lostReply', 'malformed', 'delay'];

/** @returns {Fault & { left: number }} */
export function checkFault(/** @type {Fault} */ fault, /** @type {string[]} */ services) {
  const service = String(fault?.on ?? '').split(' ')[0];
  if (!services.includes(service)) throw new Error(`fault.on must start with ${services.join(', ')}, for example "slack chat.postMessage"`);
  const kinds = [fault.status, fault.error, fault.lostReply, fault.malformed, fault.delayMs].filter((v) => v !== undefined && v !== false);
  if (kinds.length !== 1) throw new Error('a fault needs exactly one of status, error, lostReply, malformed or delayMs');
  if (fault.error && service !== 'slack') throw new Error('only Slack reports failures as { ok: false, error }. Use status for the others');
  if (fault.status !== undefined && !(fault.status >= 400 && fault.status <= 599)) throw new Error('fault.status must be from 400 to 599');
  return { ...fault, left: fault.times ?? 1 };
}

/** The same seed gives the same failures, so a run that broke can be repeated. @returns {(service: string, operation: string) => Fault | undefined} */
export function chaos(/** @type {Chaos | undefined} */ options) {
  if (!options) return () => undefined;
  const { rate, seed = 1, kinds = /** @type {any} */ (KINDS), only, delayMs = 1000 } = options;
  if (!(rate >= 0 && rate <= 1)) throw new Error('chaos.rate must be from 0 to 1');
  const wrong = kinds.find((/** @type {string} */ k) => !KINDS.includes(k));
  if (wrong || !kinds.length) throw new Error(`chaos.kinds can hold ${KINDS.join(', ')}`);
  let a = seed >>> 0;
  const random = () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return (service, operation) => {
    if (only && !only.includes(service) && !only.includes(`${service} ${operation}`)) return undefined;
    // Both numbers are drawn every time, so changing `kinds` does not move every later failure.
    const [hit, pick] = [random(), random()];
    if (hit >= rate) return undefined;
    const kind = kinds[Math.floor(pick * kinds.length)];
    const on = `${service} ${operation}`;
    return kind === 'lostReply' ? { on, lostReply: true } : kind === 'malformed' ? { on, malformed: true } : kind === 'delay' ? { on, delayMs } : { on, status: Number(kind), ...(kind === '429' && { retryAfter: 1 }) };
  };
}

/** @returns {(service: string, operation: string) => Fault | undefined} */
export function limiter(/** @type {Limits} */ limits) {
  /** @type {Map<string, number[]>} */ const seen = new Map();
  return (service, operation) => {
    for (const key of [`${service} ${operation}`, service]) {
      const limit = limits[key];
      if (!limit) continue;
      const now = Date.now();
      const recent = (seen.get(key) ?? []).filter((t) => t > now - limit.perMs);
      seen.set(key, recent);
      if (recent.length >= limit.calls) return { on: key, status: 429, retryAfter: Math.max(1, Math.ceil((recent[0] + limit.perMs - now) / 1000)) };
      recent.push(now);
    }
    return undefined;
  };
}
