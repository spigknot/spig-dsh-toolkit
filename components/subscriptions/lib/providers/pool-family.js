/**
 * Same-subscription account routing: the picker is the union of every
 * account's catalog (deduped by wire id). A model listed by two or more
 * accounts failovers between them; a model listed by only one account is
 * sent to that account. No extra pool identity, no cross-provider
 * aggregation.
 */
/** Stable sort: ignore removed logins and append new ones in discovery order. */
export function orderedAccounts(accounts, order, keyOf = entry => entry.key) {
    if (!order?.length) return accounts;
    const rank = new Map(order.map((key, index) => [key, index]));
    return [...accounts].sort((a, b) => (rank.get(keyOf(a)) ?? order.length) - (rank.get(keyOf(b)) ?? order.length));
}
/** Advance the complete provider queue, not just this model's eligible pool. */
export function rotationQueue(accounts, order, previous, serving) {
    const keys = orderedAccounts(accounts, order).map(entry => entry.key);
    if (previous === serving || !keys.includes(serving)) return;
    const retired = keys.includes(previous) ? previous : undefined;
    const next = [serving, ...keys.filter(key => key !== serving && key !== retired)];
    if (retired !== undefined) next.push(retired);
    return next.some((key, index) => key !== keys[index]) ? next : undefined;
}
/** Walk once from the serving account, even when it is now cooling or exhausted.
 * The entry cap applies only to replacements, never to the current account.
 * Unknown usage (e.g. no metered windows) keeps normal ordered failover.
 */
export function rotationCandidates(members, quotas, current, policy) {
    const { accountOrder, rotationAtPercent, rotationNextMaxPercent } = policy;
    const enforceLimits = policy.enforceLimits !== false;
    const ordered = orderedAccounts(members, accountOrder, member => member.account);
    const index = current === undefined ? 0 : ordered.findIndex(member => member.account === current);
    const active = ordered[index];
    const cycle = [...ordered.slice(index + 1), ...ordered.slice(0, Math.max(0, index))];
    const usable = member => {
        const quota = quotas.get(member);
        return quota && !quota.exhausted && (quota.available || quota.usedPercent !== undefined || quota.creditFunded);
    };
    const belowTrigger = member => !enforceLimits || (quotas.get(member).usedPercent ?? 0) < rotationAtPercent;
    const next = cycle.filter(member => usable(member) && belowTrigger(member)
        && (!enforceLimits || (quotas.get(member).usedPercent ?? 0) <= rotationNextMaxPercent));
    if (usable(active) && (belowTrigger(active) || next.length === 0)) return [active, ...next];
    return next;
}
/** Map key for one provider's pool of one model (ids collide across providers). */
export function poolKey(provider, model) {
    return `${provider}/${model}`;
}
/**
 * Build per-provider account routes. Each model id becomes a definition of
 * the accounts that list it: two or more fail over; one is pinned to that
 * account (so a Max-only model is never sent to a Plus login). The picker
 * unions these catalogs; a logout that drops a model to one account keeps
 * the same id and pins it to whoever remains.
 * @param sources - per-account catalogs (providers with no accounts list
 *   nothing and simply never join a pool).
 * @returns `provider/model` → pool definition (not listed as an extra entry).
 */
export function buildAccountPools(sources) {
    const pools = new Map();
    for (const [provider, source] of Object.entries(sources)) {
        const byModel = new Map();
        for (const catalog of source.catalogs) {
            for (const model of catalog.models) {
                let entry = byModel.get(model.id);
                if (entry === undefined) {
                    entry = { members: [], info: model };
                    byModel.set(model.id, entry);
                }
                entry.members.push({ provider, account: catalog.account, model: model.id });
            }
        }
        for (const [id, { members, info }] of byModel) {
            pools.set(poolKey(provider, id), {
                members,
                ...info.name === undefined || info.name === id ? {} : { name: info.name },
                ...info.description === undefined ? {} : { description: info.description },
            });
        }
    }
    return pools;
}
