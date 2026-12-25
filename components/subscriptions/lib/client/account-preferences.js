/** Missing allowlist follows discovery; explicit [] must remain empty. */
export function accountPoolSelection(account, models) {
    return new Set(account.poolModels ?? models.map(model => model.id));
}
/** Retain unavailable saved IDs so a temporary catalog failure cannot erase them. */
export function accountModelRows(account, preferences) {
    const known = new Set(account.models.map(model => model.id));
    return [
        ...account.models.map(model => ({ ...model, unavailable: false })),
        ...(preferences.poolModels ?? []).filter(id => !known.has(id)).map(id => ({ id, name: id, unavailable: true })),
    ];
}
/** Keep the pending order stable across refreshes, adding new accounts at the end. */
export function reconcileAccountOrder(order, keys) {
    const available = new Set(keys);
    const seen = new Set();
    const next = [];
    for (const key of Array.isArray(order) ? order : []) {
        if (available.has(key) && !seen.has(key)) {
            next.push(key);
            seen.add(key);
        }
    }
    for (const key of keys) {
        if (!seen.has(key)) {
            next.push(key);
            seen.add(key);
        }
    }
    return next;
}
/** Move one account a bounded keyboard step, returning the same array on no-op. */
export function moveAccountKey(order, key, delta) {
    const index = order.indexOf(key);
    const target = index + delta;
    if (index === -1 || delta === 0 || target < 0 || target >= order.length || target === index)
        return order;
    const next = [...order];
    next[index] = order[target];
    next[target] = order[index];
    return next;
}
/** Move one account onto a drag target's position, returning the same array on no-op. */
export function moveAccountKeyTo(order, fromKey, toKey) {
    const from = order.indexOf(fromKey);
    const to = order.indexOf(toKey);
    if (from === -1 || to === -1 || from === to)
        return order;
    const next = order.filter(key => key !== fromKey);
    next.splice(to, 0, fromKey);
    return next;
}
/** Whole percentages only; each field owns its lower bound (1 or 0), both end at 100. */
export function parseRotationPercent(value, min) {
    let parsed;
    if (typeof value === 'number')
        parsed = value;
    else if (typeof value === 'string') {
        const text = value.trim();
        if (!/^[0-9]+$/.test(text))
            return undefined;
        parsed = Number(text);
    }
    else
        return undefined;
    return Number.isSafeInteger(parsed) && parsed >= min && parsed <= 100 ? parsed : undefined;
}
/** Save the order; percentages belong to the same request only while rotation is on. */
export function rotationPreferencesPayload(provider, accountOrder, rotationAllowed, rotationAtPercent, rotationNextMaxPercent) {
    return {
        provider,
        accountOrder: [...accountOrder],
        ...(rotationAllowed === true ? { rotationAtPercent, rotationNextMaxPercent } : {}),
    };
}
/** The model editor owns everything except the separately managed accounts. */
export function mergeLatestAccounts(draft, latest) {
    const { accounts: _accounts, agyTransport: _transport, agyFix: _fix, agyPromptGuard: _guard, agyToolBridge: _bridge, agyFastMode: _fastMode, fastAllowed: _fast, rotationAllowed: _rotation, accountOrder: _order, rotationAtPercent: _at, rotationNextMaxPercent: _next, ...settings } = draft;
    return {
        ...settings,
        ...(latest.accounts === undefined ? {} : { accounts: latest.accounts }),
        ...(latest.agyTransport === undefined ? {} : { agyTransport: latest.agyTransport }),
        ...(latest.agyFix === undefined ? {} : { agyFix: latest.agyFix }),
        ...(latest.agyPromptGuard === undefined ? {} : { agyPromptGuard: latest.agyPromptGuard }),
        ...(latest.agyToolBridge === undefined ? {} : { agyToolBridge: latest.agyToolBridge }),
        ...(latest.agyFastMode === undefined ? {} : { agyFastMode: latest.agyFastMode }),
        ...(latest.fastAllowed === undefined ? {} : { fastAllowed: latest.fastAllowed }),
        ...(latest.rotationAllowed === undefined ? {} : { rotationAllowed: latest.rotationAllowed }),
        ...(latest.accountOrder === undefined ? {} : { accountOrder: latest.accountOrder }),
        ...(latest.rotationAtPercent === undefined ? {} : { rotationAtPercent: latest.rotationAtPercent }),
        ...(latest.rotationNextMaxPercent === undefined ? {} : { rotationNextMaxPercent: latest.rotationNextMaxPercent }),
    };
}
/** Only touched accounts replace their latest preferences; other settings survive. */
export function mergeAccountChanges(latest, changes) {
    return { ...latest, accounts: { ...latest.accounts, ...changes } };
}
