import { createHmac, randomBytes } from 'node:crypto';
import { normalizeSelection } from './store.js';
import { AddressedModelError, changeAddressedModel } from './addressed.js';

const scopes = ['self', 'children', 'tree', 'allChildren', 'all'];
const fields = ['sessionId', 'scope', 'nested', 'archived', 'from', 'to', 'token'];
const same = (a, b) => a?.provider === b?.provider && a?.model === b?.model && a?.reasoningEffort === b?.reasoningEffort;
function invalid() { throw new AddressedModelError('bad-request', 'Invalid model switch parameters.'); }
function stale() { throw new AddressedModelError('stale', 'Sessions changed. Preview again before applying.'); }

function options(input) {
  if (!scopes.includes(input.scope) || Object.keys(input).some(k => !fields.includes(k))
      || ['nested', 'archived'].some(k => k in input && typeof input[k] !== 'boolean')
      || ('token' in input && typeof input.token !== 'string')) invalid();
  try {
    const to = normalizeSelection(input.to);
    const from = normalizeSelection(input.from ?? null);
    if ((!to && input.scope !== 'self') || from?.reasoningEffort) invalid();
    return { sessionId: input.sessionId, scope: input.scope, nested: !!input.nested, archived: !!input.archived, from, to };
  } catch { invalid(); }
}

// Ordinary forks can also have parentSession. Only delegation edges count.
function includes(header, headers, archived, opts) {
  const { scope, sessionId, nested } = opts;
  if (scope === 'self') return header.id === sessionId;
  const seen = new Set();
  let node = header;
  while (node) {
    if (seen.has(node.id) || (!opts.archived && archived.has(node.id))) return false;
    seen.add(node.id);
    if (node.origin !== 'subagent') break;
    node = headers.get(node.parentSession);
  }
  if (!node) return false;
  if (scope === 'all' || scope === 'allChildren') {
    return (scope === 'all' || seen.size > 1) && (nested || seen.size <= 2);
  }
  if (header.id === sessionId) return scope === 'tree';
  return header.origin === 'subagent' && (nested ? seen.has(sessionId) : header.parentSession === sessionId);
}

export function createModelSwitch(ctx, pending, validate) {
  const secret = randomBytes(32);
  const agents = ctx.get('agents');
  let queue = Promise.resolve();
  async function run(input, signal) {
    signal.throwIfAborted();
    const opts = options(input);
    const { sessionId, scope, from } = opts;
    const query = ctx.get('sessionQuery');
    const live = scope === 'self' && agents.get(sessionId);
    const single = scope === 'self' && live && opts.to;
    const records = single ? [live.session] : await query.listSessions(signal);
    const headers = new Map(records.map(({ header }) => [header.id, header]));
    const anchor = headers.get(sessionId);
    if (!anchor && !(scope === 'allChildren' && sessionId === undefined)) {
      throw new AddressedModelError('session-not-found', 'Session not found.');
    }
    const archived = new Set(scope === 'self' ? [] : ctx.get('workspaceRegistry').archivedSessionIds);
    async function current(header) {
      const { id, createdAt } = header;
      const agent = agents.get(id);
      if (agent) return agent.model.current() ?? null;
      return pending.getPending(id, createdAt) ?? query.inspectSession(id, session => {
        const state = ctx.get('sessionProjections').snapshot(session, ['modelSelection']).values.modelSelection;
        return state?.pending ?? state?.lastUsed ?? null;
      }, signal);
    }
    let to = opts.to;
    if (!to) {
      const parent = anchor.origin === 'subagent' && headers.get(anchor.parentSession);
      if (!parent || !(to = await current(parent))) throw new AddressedModelError('parent-unavailable', 'No parent model to copy.');
    }
    if (input.token !== undefined) await validate(to, signal);
    let matched = 0, skipped = 0;
    const targets = [];
    for (const header of headers.values()) {
      signal.throwIfAborted();
      if (!includes(header, headers, archived, opts)) continue;
      let before;
      try { before = await current(header); }
      catch (error) {
        signal.throwIfAborted();
        if (scope === 'self') throw error;
        skipped++;
        continue;
      }
      if (from && (before?.model !== from.model || before?.provider !== from.provider)) continue;
      matched++;
      if (!same(before, to)) targets.push({ id: header.id, createdAt: header.createdAt, before });
    }
    targets.sort((a, b) => a.id.localeCompare(b.id));
    const token = createHmac('sha256', secret).update(JSON.stringify([opts, to, targets])).digest('hex');
    const count = targets.length;
    if (input.token === undefined) return { count, token, matched, to, skipped };
    if (token !== input.token) stale();
    let changed = 0, deferred = 0;
    for (const target of targets) {
      signal.throwIfAborted();
      try {
        const result = await changeAddressedModel({ agents, pending, validated: true,
          readHeader: id => headers.get(id),
          checkLive(agent) {
            if (agent.session.header.createdAt !== target.createdAt || !same(agent.model.current(), target.before)) stale();
          },
        }, target.id, to, signal);
        changed++;
        if (result.applied === 'pending') deferred++;
      } catch (error) {
        signal.throwIfAborted();
        if (scope === 'self') throw error;
      }
    }
    return { count, matched, changed, deferred, failed: count - changed };
  }
  return (input, signal) => {
    const task = queue.then(() => run(input, signal));
    queue = task.catch(() => {});
    return task;
  };
}
