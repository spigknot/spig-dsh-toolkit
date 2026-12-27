/**
 * On-disk OAuth session store at `~/.dsh/plugins/subscriptions/auth.json`.
 *
 * The file is a JSON object keyed by provider id, each entry holding that
 * provider's ACCOUNTS: a map of account key → session plus the default
 * account's key. Writes are atomic (tmp file + rename) with mode 0600
 * because they carry bearer tokens. Session shapes live here (not in the
 * provider modules) because this file owns the durable format.
 *
 * Backward compatibility: entries written by single-account versions hold
 * the session fields directly (no `accounts` wrapper); reads migrate them
 * in memory, and the next write persists the new shape — existing logins
 * survive the upgrade untouched.
 */
import { createHash } from 'node:crypto';
import { decodeJwtPayload } from './jwt.js';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import { parseJsonText } from '../json-text.js';
/** Every provider route, in display order. */
export const PROVIDER_IDS = ['codex', 'claude', 'grok', 'copilot', 'antigravity', 'muse', 'typesafe', 'aistudio', 'liquid', 'commandcode', 'opencode', 'opengateway'];
/**
 * Isolated LLM route for one internal provider id. New providers never reuse
 * the bare internal id on `ctx.llm` so an active plugin (including an eventual
 * standalone opencode route) cannot collide: `commandcode` → `spig-commandcode`,
 * `opencode` → `spig-opencode`. Established providers keep `route === provider`.
 */
export const LLM_ROUTE_FOR = {
    commandcode: 'spig-commandcode',
    opencode: 'spig-opencode',
    opengateway: 'spig-opengateway',
    aistudio: 'spig-aistudio',
    liquid: 'spig-liquid',
};
/** Internal provider id for one LLM route (inverse of {@link LLM_ROUTE_FOR}). */
export function internalProviderForRoute(route) {
    for (const [provider, mapped] of Object.entries(LLM_ROUTE_FOR)) {
        if (mapped === route)
            return provider;
    }
    return route;
}
/** LLM route to register for one internal provider id. */
export function llmRouteFor(provider) {
    return LLM_ROUTE_FOR[provider] ?? provider;
}
/**
 * OpenCode lane prefix (`go/<id>` vs `zen/<id>`) applied BEFORE the pool so the
 * two PAYG lanes never mix in rotation/fallback, even when upstream ids coincide.
 * The adapter strips the prefix only at the wire boundary.
 */
export function splitLaneModelId(id) {
    const slash = id.indexOf('/');
    if (slash <= 0)
        return undefined;
    const lane = id.slice(0, slash);
    const rest = id.slice(slash + 1);
    if ((lane !== 'go' && lane !== 'zen') || !rest)
        return undefined;
    return { lane, model: rest };
}
/**
 * The stable identity of one session's account: Codex keys on workspace AND
 * user (email fallback, workspace-only for unidentified legacy sessions),
 * the others on their display identity, falling
 * back to a refresh-token hash for sessions stored before identity fields
 * existed. Logging the same account in again lands on the same key, so a
 * re-login updates in place instead of duplicating. (The hash fallback can
 * miss that dedup once for a legacy session re-logged with a now-known
 * identity — the duplicate is visible on the Settings page and can simply
 * be logged out.)
 *
 * Key-based providers never use the display identity: CommandCode hashes the
 * credential itself (`cc-` + SHA256 of the key) and OpenCode hashes lane +
 * key (`oc-` + SHA256 of mode and key), so a user label can never merge
 * distinct keys, one key saved for Go and Zen stays two accounts, and the
 * constant API-key sentinel cannot collapse every key into one entry.
 * @param provider - the provider route.
 * @param session - the session to key.
 * @returns the account map key.
 */
export function accountKeyOf(provider, session) {
    switch (provider) {
        case 'codex': {
            const codex = session;
            const payload = typeof codex.idToken === 'string' ? decodeJwtPayload(codex.idToken) : undefined;
            const auth = claimObject(payload?.['https://api.openai.com/auth']);
            const user = nonEmpty(auth?.chatgpt_user_id) ?? nonEmpty(auth?.user_id);
            const profile = claimObject(payload?.['https://api.openai.com/profile']);
            const email = nonEmpty(codex.emailAddress) ?? nonEmpty(payload?.email) ?? nonEmpty(profile?.email);
            if (user === undefined && email === undefined)
                return codex.accountId;
            // JSON tuple encoding avoids separator collisions and distinguishes IDs from emails.
            return JSON.stringify([codex.accountId, user === undefined ? 'email' : 'user', user ?? email.toLowerCase()]);
        }
        case 'claude':
            return session.emailAddress ?? tokenHash(session.refreshToken);
        case 'grok':
            return session.account ?? tokenHash(session.refreshToken);
        case 'antigravity':
            return session.account ?? tokenHash(session.refreshToken);
        case 'copilot':
            return session.account ?? tokenHash(session.refreshToken);
        case 'muse':
            return session.authMode === 'api_key' ? `api-key-${createHash('sha256').update(session.accessToken).digest('hex').slice(0, 16)}` : session.account ?? tokenHash(session.refreshToken);
        case 'commandcode': {
            // The key itself is the credential: hash it so distinct keys never
            // share an entry and a relabel never forks one. Never the user
            // label (collides), never the sentinel refresh token (constant).
            const fingerprint = credentialFingerprint(session.accessToken);
            if (fingerprint !== undefined)
                return `cc-${fingerprint}`;
            return session.account ?? tokenHash(session.refreshToken);
        }
        // OpenGateway persists a non-secret account reference, never the bearer.
        case 'opengateway': return session.accessToken;
        case 'opencode': {
            // One Console key may serve Go, Zen, or be saved twice with a lane
            // each: the lane is part of the identity (SHA256 of lane + key) so
            // Go/Zen never share rotation/quota state and a label collision
            // never merges distinct credentials. Relogin with the same key and
            // lane lands on the same entry.
            if (typeof session.accessToken === 'string' && session.accessToken.length > 0)
                return `oc-${sha256Hex(JSON.stringify([laneKeyOf(session), session.accessToken])).slice(0, 16)}`;
            return session.account ?? tokenHash(session.refreshToken);
        }
        case 'typesafe': {
            const fingerprint = credentialFingerprint(session.accessToken);
            if (fingerprint !== undefined)
                return `ts-${fingerprint}`;
            return session.account ?? tokenHash(session.refreshToken);
        }
        case 'aistudio': {
            const fingerprint = credentialFingerprint(session.accessToken);
            if (fingerprint !== undefined)
                return `ais-${fingerprint}`;
            return session.account ?? tokenHash(session.refreshToken);
        }
        case 'liquid': {
            const fingerprint = credentialFingerprint(session.accessToken);
            if (fingerprint !== undefined)
                return `liq-${fingerprint}`;
            return session.account ?? tokenHash(session.refreshToken);
        }
    }
}
function nonEmpty(value) {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}
function claimObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value : undefined;
}
/** Resolve only recorded aliases, not an ambiguous workspace-wide match. */
function resolveAccount(entry, key) {
    const seen = new Set();
    while (!Object.hasOwn(entry.accounts, key)
        && entry.aliases !== undefined
        && Object.hasOwn(entry.aliases, key)
        && !seen.has(key)) {
        seen.add(key);
        key = entry.aliases[key];
    }
    return key;
}
/**
 * Resolve a Codex reference that is neither a stored key nor a recorded alias:
 * a config `account` may name the login email (as the other providers' keys
 * do) or the bare workspace ID that keys stored before per-user keys. Only an
 * unambiguous match resolves; two users sharing the workspace stay apart, and
 * the reference is returned unchanged so the caller reports it as missing.
 */
function resolveCodexReference(entry, reference) {
    const wanted = reference.trim().toLowerCase();
    if (wanted.length === 0)
        return reference;
    const matches = Object.entries(entry.accounts).filter(([, session]) => session.accountId === reference.trim() || codexEmail(session) === wanted);
    return matches.length === 1 ? matches[0][0] : reference;
}
/**
 * Resolve a persisted legacy account key to its canonical account identity.
 * For Codex, a reference that matches no key or alias also resolves through
 * a unique login email or workspace ID (see {@link resolveCodexReference}).
 */
export async function resolveAccountKey(provider, account, path = authFilePath()) {
    const entry = (await loadStore(path))[provider];
    if (entry === undefined)
        return account;
    const key = resolveAccount(entry, account);
    if (provider === 'codex' && !Object.hasOwn(entry.accounts, key)) {
        return resolveCodexReference(entry, key);
    }
    return key;
}
/** Migrate workspace-only keys once; retain collisions rather than discard credentials. */
function codexEmail(session) {
    const payload = typeof session.idToken === 'string' ? decodeJwtPayload(session.idToken) : undefined;
    const profile = claimObject(payload?.['https://api.openai.com/profile']);
    return (nonEmpty(session.emailAddress) ?? nonEmpty(payload?.email) ?? nonEmpty(profile?.email))?.toLowerCase();
}
function codexUserKey(session) {
    const key = accountKeyOf('codex', session);
    try {
        const tuple = JSON.parse(key);
        return Array.isArray(tuple) && tuple[1] === 'user' ? key : undefined;
    }
    catch {
        return undefined;
    }
}
/** Upgrade one unambiguous email fallback to the stable user key. */
function reconcileCodexIdentity(entry, session) {
    const userKey = codexUserKey(session);
    const email = codexEmail(session);
    if (userKey === undefined || email === undefined)
        return undefined;
    const emailKey = JSON.stringify([session.accountId, 'email', email]);
    const previous = entry.accounts[emailKey];
    if (previous === undefined || codexEmail(previous) !== email)
        return undefined;
    // Never merge workspace-wide: the exact normalized workspace/email pair must match.
    if (!Object.hasOwn(entry.accounts, userKey))
        entry.accounts[userKey] = previous;
    delete entry.accounts[emailKey];
    entry.aliases = { ...entry.aliases, [emailKey]: userKey };
    for (const [alias, target] of Object.entries(entry.aliases)) {
        if (target === emailKey)
            entry.aliases[alias] = userKey;
    }
    if (entry.default === emailKey)
        entry.default = userKey;
    return userKey;
}
function migrateCodex(entry) {
    for (const [oldKey, session] of Object.entries(entry.accounts)) {
        if (oldKey !== session.accountId)
            continue;
        const key = accountKeyOf('codex', session);
        if (key === oldKey || Object.hasOwn(entry.accounts, key))
            continue;
        entry.accounts[key] = session;
        delete entry.accounts[oldKey];
        entry.aliases = { ...entry.aliases, [oldKey]: key };
        if (entry.default === oldKey)
            entry.default = key;
    }
}
/** Short stable hash for sessions without an identity field. */
function tokenHash(refreshToken) {
    return `token-${createHash('sha256').update(refreshToken).digest('hex').slice(0, 16)}`;
}
/** Hex SHA256 of one non-empty string, or undefined when missing. */
function sha256Hex(value) {
    if (typeof value !== 'string' || value.length === 0)
        return undefined;
    return createHash('sha256').update(value, 'utf8').digest('hex');
}
/** Credential fingerprint: hash of the key itself, never the user label. */
function credentialFingerprint(accessToken) {
    const hex = sha256Hex(accessToken);
    return hex === undefined ? undefined : hex.slice(0, 16);
}
/**
 * Normalized lane identity of one OpenCode session: the single `mode` the key
 * was saved with (`go` or `zen`); legacy sessions without a mode stay
 * fail-open to both, matching the adapter's catalog confinement.
 */
function laneKeyOf(session) {
    if (session?.mode === 'go' || session?.mode === 'zen')
        return session.mode;
    if (Array.isArray(session?.lanes)) {
        const lanes = session.lanes.filter((lane) => lane === 'go' || lane === 'zen');
        if (lanes.length > 0)
            return [...new Set(lanes)].sort().join(',');
    }
    return 'go,zen';
}
/**
 * Absolute path of the auth store file.
 * @returns `dshHomePath('plugins', 'subscriptions', 'auth.json')`.
 */
export function authFilePath() {
    return dshHomePath('plugins', 'subscriptions', 'auth.json');
}
/** Store location used before the plugin was renamed; migrated on first read. */
function legacyAuthFilePath() {
    return dshHomePath('plugins', 'router', 'auth.json');
}
/** Check that one durable session carries the fields every session needs. */
function assertSessionShape(provider, account, value) {
    if (typeof value !== 'object' || value === null) {
        throw new Error(`subscriptions auth store: entry "${provider}/${account}" is not an object; fix or delete the store file`);
    }
    const entry = value;
    if (typeof entry.accessToken !== 'string' || entry.accessToken.length === 0
        || typeof entry.refreshToken !== 'string' || entry.refreshToken.length === 0
        || typeof entry.expiresAt !== 'number' || !Number.isFinite(entry.expiresAt)) {
        throw new Error(`subscriptions auth store: entry "${provider}/${account}" is missing accessToken/refreshToken/expiresAt; fix or delete the store file`);
    }
    if (provider === 'antigravity'
        && (typeof entry.projectId !== 'string' || entry.projectId.length === 0)) {
        throw new Error('subscriptions auth store: entry "antigravity" is missing projectId; log out and complete Antigravity login again');
    }
}
/**
 * Read the whole store. A missing file is an empty store; malformed JSON or a
 * malformed entry throws, because silently discarding tokens would strand the
 * user without a diagnosis. Single-account entries are migrated in memory;
 * the next write persists the new shape.
 * @param path - store file path; defaults to {@link authFilePath}.
 * @returns the parsed session map.
 */
export async function loadStore(path = authFilePath()) {
    let text;
    try {
        text = await readFile(path, 'utf8');
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
        // Migrate the pre-rename store once, preserving existing logins.
        if (path !== authFilePath())
            return {};
        try {
            text = await readFile(legacyAuthFilePath(), 'utf8');
        }
        catch (legacyError) {
            if (legacyError.code === 'ENOENT')
                return {};
            throw legacyError;
        }
        const migrated = parseStore(text, legacyAuthFilePath());
        await writeStore(migrated, path);
        await rm(legacyAuthFilePath(), { force: true });
        return migrated;
    }
    return parseStore(text, path);
}
/**
 * Parse and migrate store JSON read from `path`. An ACCOUNT entry whose shape
 * is invalid (empty or missing tokens — corruption seen in the wild from a
 * broken keychain import) is SKIPPED instead of rejected: one bad entry must
 * not blind every provider's status read, and a session without tokens is
 * unusable by definition, so nothing of value is discarded. The next write
 * persists the store without the skipped entry. Structural failures (invalid
 * JSON, a non-object file) still throw — those say the file itself is broken.
 */
function parseStore(text, path) {
    let parsed;
    try {
        parsed = parseJsonText(text);
    }
    catch {
        throw new Error(`subscriptions auth store at ${path} is not valid JSON; fix or delete the file`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`subscriptions auth store at ${path} must be a JSON object keyed by provider; fix or delete the file`);
    }
    const raw = parsed;
    const store = {};
    for (const provider of PROVIDER_IDS) {
        const entry = raw[provider];
        if (entry === undefined)
            continue;
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
            console.warn(`subscriptions auth store: entry "${provider}" is not an object; skipped`);
            continue;
        }
        const record = entry;
        if (typeof record.accessToken === 'string') {
            // Single-account format: wrap the bare session, preserving every field.
            if (!isValidSessionShape(record)) {
                console.warn(`subscriptions auth store: legacy entry "${provider}" has no usable tokens; skipped`);
                continue;
            }
            const session = record;
            const key = provider === 'codex' ? session.accountId : accountKeyOf(provider, session);
            store[provider] = { default: key, accounts: { [key]: session } };
            continue;
        }
        const accounts = record.accounts;
        if (typeof accounts !== 'object' || accounts === null || Array.isArray(accounts)) {
            console.warn(`subscriptions auth store: entry "${provider}" has no accounts map; skipped`);
            continue;
        }
        if (record.default !== undefined && typeof record.default !== 'string') {
            console.warn(`subscriptions auth store: entry "${provider}" default is not a string; skipped`);
            continue;
        }
        const kept = {};
        for (const [account, session] of Object.entries(accounts)) {
            if (isValidSessionShape(session)) {
                kept[account] = session;
            }
            else {
                console.warn(`subscriptions auth store: entry "${provider}/${account}" has no usable accessToken/refreshToken/expiresAt; skipped`);
            }
        }
        if (Object.keys(kept).length === 0)
            continue;
        const validDefault = record.default === undefined || record.default in kept
            ? record.default
            : Object.keys(kept)[0];
        store[provider] = { ...record, default: validDefault, accounts: kept };
    }
    if (store.codex !== undefined)
        migrateCodex(store.codex);
    return store;
}
/** Whether a value carries the fields every stored session needs (non-empty tokens). */
function isValidSessionShape(value) {
    if (typeof value !== 'object' || value === null)
        return false;
    const entry = value;
    return typeof entry.accessToken === 'string' && entry.accessToken.length > 0
        && typeof entry.refreshToken === 'string' && entry.refreshToken.length > 0
        && typeof entry.expiresAt === 'number' && Number.isFinite(entry.expiresAt);
}
/** Persist the whole store atomically with owner-only permissions. */
async function writeStore(store, path) {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
        await writeFile(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
        // An existing destination keeps its old mode through rename on some
        // filesystems; enforce 0600 on the source before the swap.
        await chmod(tmp, 0o600);
        await rename(tmp, path);
    }
    catch (error) {
        await rm(tmp, { force: true });
        throw error;
    }
}
/**
 * One write chain per store path. Every mutation is a read-modify-write of a
 * single JSON file, and the plugin has several independent writers — a login,
 * a logout, and one token refresh per provider account, each on its own
 * schedule. Overlapping them unserialized costs whichever account read the
 * store first its entry.
 *
 * A chain is dropped once nothing is queued behind it, so the map holds an
 * entry only while writes are in flight.
 */
const writeChains = new Map();
/**
 * Run one read-modify-write of a store path after every write already queued
 * for it. Callers join the chain synchronously, so call order is write order.
 * @param path - the store file being mutated.
 * @param action - the read-modify-write to run.
 * @returns whatever `action` returns.
 */
async function serialize(path, action) {
    const previous = writeChains.get(path) ?? Promise.resolve();
    // Both handlers: a failed write must not strand everything queued behind it.
    const next = previous.then(action, action);
    const tail = next.then(() => undefined, () => undefined);
    writeChains.set(path, tail);
    try {
        return await next;
    }
    finally {
        if (writeChains.get(path) === tail)
            writeChains.delete(path);
    }
}
/**
 * List one provider's accounts, default first.
 * @param provider - the provider route.
 * @param path - store file path; defaults to {@link authFilePath}.
 * @returns the account entries in stable order (empty when logged out).
 */
export async function listAccounts(provider, path = authFilePath()) {
    const entry = (await loadStore(path))[provider];
    if (entry === undefined)
        return [];
    const accounts = Object.entries(entry.accounts).map(([key, session]) => ({ key, session }));
    accounts.sort((a, b) => Number(b.key === entry.default) - Number(a.key === entry.default));
    return accounts;
}
/**
 * Read one account's session.
 * @param provider - the provider route.
 * @param account - the account key; defaults to the provider's default account.
 * @param path - store file path; defaults to {@link authFilePath}.
 * @returns the stored session, or `undefined` when absent.
 */
export async function getAccountSession(provider, account, path = authFilePath()) {
    const entry = (await loadStore(path))[provider];
    if (entry === undefined)
        return undefined;
    const key = account ?? entry.default;
    if (key === undefined)
        return undefined;
    return entry.accounts[resolveAccount(entry, key)];
}
/**
 * Write one account's session, preserving the others. The first account of a
 * provider becomes its default.
 *
 * The session is validated before it lands: a corrupt entry written here
 * would fail every later read of the whole store (one bad entry breaks all
 * providers' status), so the write path must be as strict as the read path.
 * @param provider - the provider route.
 * @param account - the account key (see {@link accountKeyOf}).
 * @param session - the fresh session from a login or refresh.
 * @param path - store file path; defaults to {@link authFilePath}.
 * @throws when the session is missing accessToken/refreshToken/expiresAt.
 */
export async function saveAccountSession(provider, account, session, path = authFilePath()) {
    assertSessionShape(provider, account, session);
    return serialize(path, async () => {
        const store = await loadStore(path);
        const entry = store[provider];
        if (entry !== undefined) {
            account = resolveAccount(entry, account);
            if (provider === 'codex') {
                account = reconcileCodexIdentity(entry, session) ?? accountKeyOf('codex', session);
            }
        }
        ;
        store[provider] = {
            ...entry,
            default: entry?.default ?? account,
            accounts: { ...entry?.accounts, [account]: session },
        };
        await writeStore(store, path);
    });
}
/**
 * Whether two stored sessions are the same account generation, compared
 * field by field over the whole session (tokens AND metadata): a re-login
 * that reissues identical tokens but swaps labels must not CAS-match the
 * generation a stale refresh loaded. Comparison is in place — no derived
 * string of the secrets is ever materialized. Sessions are JSON-shaped
 * data, so nested values recurse plainly.
 * @param a - the stored session.
 * @param b - the session the caller loaded earlier.
 * @returns whether every field matches.
 */
function sameStoredSession(a, b) {
    if (a === b)
        return true;
    if (a === undefined || b === undefined)
        return false;
    if (Array.isArray(a) !== Array.isArray(b))
        return false;
    if (Array.isArray(a) && a.length !== b.length)
        return false;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length)
        return false;
    return keys.every((key) => Object.hasOwn(b, key)
        && (Object.is(a[key], b[key])
            || (typeof a[key] === 'object' && typeof b[key] === 'object' && a[key] !== null && b[key] !== null
                && sameStoredSession(a[key], b[key]))));
}
/**
 * The one compare-and-swap core behind the conditional account writes:
 * inside the store's serialized write chain, load the entry, and land the
 * operation only while the stored session is still `expected` — the exact
 * session the caller loaded. A logout (entry gone) or a fresh login
 * (different generation) fails the compare and nothing is written. The
 * unconditional {@link saveAccountSession} / {@link deleteAccountSession}
 * remain the explicit login/logout paths.
 * @param provider - the provider route.
 * @param account - the account key (canonicalized under the lock).
 * @param expected - the session the caller loaded before acting.
 * @param operation - `{ kind: 'save', session }` or `{ kind: 'delete' }`.
 * @param path - store file path.
 * @returns whether the operation landed.
 */
async function compareAndSwapAccount(provider, account, expected, operation, path) {
    return serialize(path, async () => {
        const store = await loadStore(path);
        const entry = store[provider];
        if (entry === undefined)
            return false;
        account = resolveAccount(entry, account);
        const current = entry.accounts[account];
        if (current === undefined || !sameStoredSession(current, expected))
            return false;
        if (operation.kind === 'save') {
            const session = operation.session;
            if (provider === 'codex') {
                account = reconcileCodexIdentity(entry, session) ?? accountKeyOf('codex', session);
            }
            ;
            store[provider] = {
                ...entry,
                default: entry.default ?? account,
                accounts: { ...entry.accounts, [account]: session },
            };
        }
        else {
            const accounts = { ...entry.accounts };
            delete accounts[account];
            if (Object.keys(accounts).length === 0) {
                delete store[provider];
            }
            else {
                ;
                store[provider] = {
                    ...entry,
                    ...entry.default === account ? { default: Object.keys(accounts)[0] } : { default: entry.default },
                    accounts,
                };
            }
        }
        await writeStore(store, path);
        return true;
    });
}
/**
 * Compare-and-swap write of one account's session, executed inside the
 * store's serialized write chain (`serialize`): the replacement lands only
 * while the stored credential is still `expected` — the exact session a
 * token refresh was spending. A logout during the refresh (entry gone) or
 * a fresh login landing first (different session generation) makes the
 * compare fail and nothing is written, so a stale refresh can neither
 * resurrect a logged-out account nor overwrite the newer login. The plain
 * {@link saveAccountSession} stays unconditional for explicit logins.
 * @param provider - the provider route.
 * @param account - the account key (see {@link accountKeyOf}).
 * @param expected - the session the caller loaded before its refresh.
 * @param session - the refreshed session to persist on a successful swap.
 * @param path - store file path; defaults to {@link authFilePath}.
 * @returns whether the replacement landed.
 */
export async function replaceAccountSession(provider, account, expected, session, path = authFilePath()) {
    assertSessionShape(provider, account, session);
    return compareAndSwapAccount(provider, account, expected, { kind: 'save', session }, path);
}
/**
 * Conditional delete of one account's session under the same serialized
 * write chain: the entry is removed only while it is still `expected`.
 * A re-login that landed after the caller loaded `expected` is a
 * different session generation and survives; the unconditional
 * {@link deleteAccountSession} remains the explicit-logout path.
 * @param provider - the provider route.
 * @param account - the account key.
 * @param expected - the session the caller loaded (e.g. the one whose
 *   refresh token was permanently rejected).
 * @param path - store file path; defaults to {@link authFilePath}.
 * @returns whether the session was removed.
 */
export async function deleteAccountSessionIfCurrent(provider, account, expected, path = authFilePath()) {
    return compareAndSwapAccount(provider, account, expected, { kind: 'delete' }, path);
}
/**
 * Delete one account's session (logout). Deleting the default moves the badge
 * to the next remaining account.
 * @param provider - the provider route.
 * @param account - the account key.
 * @param path - store file path; defaults to {@link authFilePath}.
 */
export async function deleteAccountSession(provider, account, path = authFilePath()) {
    return serialize(path, async () => {
        const store = await loadStore(path);
        const entry = store[provider];
        if (entry === undefined)
            return;
        account = resolveAccount(entry, account);
        if (!Object.hasOwn(entry.accounts, account))
            return;
        const accounts = { ...entry.accounts };
        delete accounts[account];
        if (Object.keys(accounts).length === 0) {
            delete store[provider];
        }
        else {
            ;
            store[provider] = {
                ...entry,
                ...entry.default === account ? { default: Object.keys(accounts)[0] } : { default: entry.default },
                accounts,
            };
        }
        await writeStore(store, path);
    });
}
/**
 * Pin the account direct (non-pool) routes serve.
 * @param provider - the provider route.
 * @param account - the account key; must exist.
 * @param path - store file path; defaults to {@link authFilePath}.
 */
export async function setDefaultAccount(provider, account, path = authFilePath()) {
    return serialize(path, async () => {
        const store = await loadStore(path);
        const entry = store[provider];
        if (entry !== undefined)
            account = resolveAccount(entry, account);
        if (entry === undefined || !Object.hasOwn(entry.accounts, account)) {
            throw new Error(`no ${provider} account "${account}" is logged in`);
        }
        ;
        store[provider] = { ...entry, default: account };
        await writeStore(store, path);
    });
}
