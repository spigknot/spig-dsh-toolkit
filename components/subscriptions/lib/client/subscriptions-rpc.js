import { publishUsage, failUsage, retainUsageAccounts, publishRoster } from './usage-cache.js';
/**
 * The node half mounts every endpoint as an exact POST route on the shared
 * `/api` channel (`/api/subscriptions-auth.<endpoint>`), so the browser
 * reaches it through the `/api` channel with a prefixed endpoint name.
 * A dedicated channel is no longer used: since dsh 0.1.5 `rpc.handle`
 * cannot register one from a plugin (see `src/auth/rpc.ts`).
 */
const SUBSCRIPTIONS_AUTH_CHANNEL = '/api';
const SUBSCRIPTIONS_AUTH_PREFIX = 'subscriptions-auth.';

// Share a single light roster poll while either multi-account list is visible.
// Do not fetch usage or CLI/catalog data just to observe a rotation.
const orderPolls = new WeakMap();
export function watchAccountOrder(rpc, listener) {
    let poll = orderPolls.get(rpc);
    if (!poll) {
        const listeners = new Set();
        let pending = false;
        const update = async () => {
            if (pending || document.hidden) return;
            pending = true;
            try {
                const { providers } = await callSubscriptionsAuth(rpc, 'statusAccounts', {});
                for (const notify of listeners) notify(providers);
            } catch { /* A failed read must not reset the last known queue. */ }
            finally { pending = false; }
        };
        poll = { listeners, timer: setInterval(update, 3000), update };
        orderPolls.set(rpc, poll);
    }
    poll.listeners.add(listener);
    void poll.update();
    return () => {
        poll.listeners.delete(listener);
        if (!poll.listeners.size) {
            clearInterval(poll.timer);
            orderPolls.delete(rpc);
        }
    };
}
/** Reorder existing rows and sync roster metadata (such as isDefault) without reassigning cached usage. */
export function syncAccountOrder(view, status) {
    const rows = view.accounts;
    const order = status?.accounts;
    if (!order || rows.length !== order.length) return view;
    const keyed = new Map(rows.map(row => [row.key, row]));
    let changed = false;
    const accounts = [];
    for (let i = 0; i < order.length; i++) {
        const next = order[i];
        const existing = keyed.get(next.key);
        if (!existing) return view;
        const nextDefault = next.isDefault === true;
        const nextAccount = next.account !== undefined ? next.account : existing.account;
        const nextPlan = next.plan !== undefined ? next.plan : existing.plan;
        const rowChanged = existing.isDefault !== nextDefault
            || existing.account !== nextAccount
            || (existing.usage?.plan === undefined && existing.plan !== nextPlan);
        if (rows[i]?.key !== next.key || rowChanged) changed = true;
        accounts.push(rowChanged ? {
            ...existing,
            isDefault: nextDefault,
            ...(nextAccount === undefined ? {} : { account: nextAccount }),
            ...(existing.usage?.plan === undefined && nextPlan !== undefined ? { plan: nextPlan } : {}),
        } : existing);
    }
    return changed ? { ...view, accounts } : view;
}
/** True when any provider gained or lost an account key between two snapshots. */
export function rosterMembershipChanged(previousProviders, nextProviders) {
    if (!previousProviders || !nextProviders) return false;
    const ids = new Set([...Object.keys(previousProviders), ...Object.keys(nextProviders)]);
    for (const id of ids) {
        const prev = previousProviders[id]?.accounts ?? [];
        const next = nextProviders[id]?.accounts ?? [];
        if (prev.length !== next.length) return true;
        const prevKeys = new Set(prev.map(account => account.key));
        for (const account of next)
            if (!prevKeys.has(account.key)) return true;
    }
    return false;
}
/** Business error returned by a `subscriptions-auth` endpoint (error branch message). */
export class SubscriptionsAuthError extends Error {
}
/**
 * Call one `subscriptions-auth` endpoint and unwrap the business result.
 * Shared by the settings section, the composer Speed toggle, the usage
 * badge, and the image/video toolviews.
 * @param rpc - Connection RPC caller.
 * @param endpoint - endpoint name (`status`, `usage`, `image`, ...).
 * @param payload - endpoint-owned request payload.
 * @returns the success value, cast by the caller to the endpoint's shape.
 */
export async function callSubscriptionsAuth(rpc, endpoint, payload) {
    const request = payload;
    const usageKey = endpoint === 'usage' && request?.provider && request.account ? `${request.provider}:${request.account}` : undefined;
    let result;
    try {
        result = await rpc.call(SUBSCRIPTIONS_AUTH_CHANNEL, `${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint}`, payload);
    }
    catch (error) {
        if (usageKey)
            failUsage(rpc, usageKey);
        // The transport rejected rather than answering; surface the same way.
        throw new SubscriptionsAuthError(error instanceof Error ? error.message : String(error));
    }
    if (!result.ok) {
        if (usageKey)
            failUsage(rpc, usageKey);
        throw new SubscriptionsAuthError(result.error.message);
    }
    let value = result.value;
    if (usageKey) {
        // The server may return cached usage even for force=true. Keep receipt
        // time separate; never manufacture fetchedAt or reset server freshness.
        value = { ...value, receivedAt: Date.now() };
        publishUsage(rpc, usageKey, value);
    }
    if (endpoint === 'status') {
        const status = result.value;
        retainUsageAccounts(rpc, new Set(Object.entries(status.providers).flatMap(([provider, state]) => state.accounts.map(account => `${provider}:${account.key}`))));
        publishRoster(rpc, status.providers);
    }
    else if (endpoint === 'logout' || endpoint === 'setDefault') {
        publishRoster(rpc, undefined);
    }
    return value;
}
