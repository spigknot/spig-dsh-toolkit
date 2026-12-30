import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import { PROVIDER_IDS } from './auth/store.js';
import { parseJsonText } from './json-text.js';
import { antigravityModelId } from './antigravity-model-id.js';
import { validateDecisionPriority } from './decision-priority.js';
export const PROVIDER_TOOLS = {
    codex: ['image_generate', 'web_search'],
    claude: [],
    grok: ['image_generate', 'video_generate', 'x_search'],
    copilot: [],
    antigravity: [],
    muse: [],
    typesafe: ['systemone_decide'],
    aistudio: ['systemone_decide'],
    liquid: ['systemone_decide'],
    commandcode: [],
    opencode: [],
    opengateway: [],
};
/** Mirrors `PromptCacheTtl` in translate/anthropic.ts; kept here so the client bundle needs no translate import. */
export const PROMPT_CACHE_TTLS = ['5m', '1h'];
export function validatePreferences(provider, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new Error('settings must be an object');
    const raw = input;
    const result = {};
    const nameOf = (value) => {
        if (typeof value !== 'string' || value.trim().length > 80 || /[\u0000-\u001f\u007f]/.test(value)) {
            throw new Error('display name must be a single line of at most 80 characters');
        }
        return value.trim();
    };
    if (raw.displayName !== undefined) {
        const name = nameOf(raw.displayName);
        if (name)
            result.displayName = name;
    }
    if (raw.modelDisplayNames !== undefined) {
        if (!raw.modelDisplayNames || typeof raw.modelDisplayNames !== 'object' || Array.isArray(raw.modelDisplayNames)) {
            throw new Error('modelDisplayNames must be a model-to-name map');
        }
        const names = Object.create(null);
        for (const [id, value] of Object.entries(raw.modelDisplayNames)) {
            if (!id.trim())
                throw new Error('model display name requires a model id');
            const name = nameOf(value);
            if (name)
                names[id] = name;
        }
        if (Object.keys(names).length)
            result.modelDisplayNames = names;
    }
    if (raw.accounts !== undefined) {
        if (!raw.accounts || typeof raw.accounts !== 'object' || Array.isArray(raw.accounts))
            throw new Error('accounts must be an account-to-preferences map');
        result.accounts = Object.create(null);
        for (const [key, value] of Object.entries(raw.accounts)) {
            if (!key.trim() || !value || typeof value !== 'object' || Array.isArray(value))
                throw new Error('invalid account preferences');
            const account = value;
            const parsed = {};
            if (account.alias !== undefined) {
                if (typeof account.alias !== 'string')
                    throw new Error('account alias must be a string');
                parsed.alias = account.alias.trim();
            }
            for (const field of ['poolEnabled', 'independentEntry']) {
                if (account[field] !== undefined) {
                    if (typeof account[field] !== 'boolean')
                        throw new Error(`${field} must be a boolean`);
                    parsed[field] = account[field];
                }
            }
            if (account.poolModels !== undefined) {
                if (!Array.isArray(account.poolModels) || account.poolModels.some(id => typeof id !== 'string' || !id.trim()))
                    throw new Error('poolModels must be an array of model ids');
                parsed.poolModels = [...new Set(account.poolModels)];
            }
            result.accounts[key] = parsed;
        }
    }
    if (raw.visibleModels !== undefined) {
        if (!Array.isArray(raw.visibleModels) || raw.visibleModels.some(id => typeof id !== 'string' || !id.trim())) {
            throw new Error('visibleModels must be an array of model ids');
        }
        result.visibleModels = [...new Set(raw.visibleModels)];
    }
    for (const field of ['contextWindow', 'defaultMaxTokens']) {
        const value = raw[field];
        if (value === undefined)
            continue;
        if (provider !== 'codex')
            throw new Error(`${field} is currently supported only for Codex`);
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
            throw new Error(`${field} must be a positive safe integer`);
        }
        result[field] = value;
    }
    if (raw.contextWindows !== undefined) {
        if (provider !== 'codex')
            throw new Error('context window overrides are currently supported only for Codex');
        if (!raw.contextWindows || typeof raw.contextWindows !== 'object' || Array.isArray(raw.contextWindows)) {
            throw new Error('contextWindows must be a model-to-token map');
        }
        result.contextWindows = Object.create(null);
        for (const [model, value] of Object.entries(raw.contextWindows)) {
            if (!model.trim() || typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
                throw new Error('context windows must be positive safe integers');
            }
            result.contextWindows[model] = value;
        }
    }
    if (raw.promptCacheTtl !== undefined) {
        if (provider !== 'claude')
            throw new Error('promptCacheTtl is currently supported only for Claude');
        if (!PROMPT_CACHE_TTLS.includes(raw.promptCacheTtl)) {
            throw new Error(`promptCacheTtl must be one of ${PROMPT_CACHE_TTLS.join(', ')}`);
        }
        result.promptCacheTtl = raw.promptCacheTtl;
    }
    if (raw.claudeDeferTools !== undefined) {
        if (provider !== 'claude')
            throw new Error('claudeDeferTools is currently supported only for Claude');
        if (!Array.isArray(raw.claudeDeferTools) || raw.claudeDeferTools.some(pattern => typeof pattern !== 'string' || pattern.length === 0 || pattern !== pattern.trim() || /[\u0000-\u001f\u007f]/.test(pattern))) {
            throw new Error('claudeDeferTools must be an array of non-empty strings without surrounding whitespace');
        }
        result.claudeDeferTools = [...new Set(raw.claudeDeferTools)];
    }
    if (raw.agyTransport !== undefined) {
        if (provider !== 'antigravity')
            throw new Error('agyTransport is supported only for Antigravity');
        if (raw.agyTransport !== 'compaction' && raw.agyTransport !== 'acp')
            throw new Error('agyTransport must be compaction or acp');
        result.agyTransport = raw.agyTransport;
    }
    if (raw.agyFix !== undefined) {
        if (provider !== 'antigravity')
            throw new Error('agyFix is currently supported only for Antigravity');
        if (typeof raw.agyFix !== 'boolean')
            throw new Error('agyFix must be a boolean');
        result.agyFix = raw.agyFix;
    }
    if (raw.agyPromptGuard !== undefined) {
        if (provider !== 'antigravity')
            throw new Error('agyPromptGuard is currently supported only for Antigravity');
        if (typeof raw.agyPromptGuard !== 'boolean')
            throw new Error('agyPromptGuard must be a boolean');
        result.agyPromptGuard = raw.agyPromptGuard;
    }
    if (raw.agyToolBridge !== undefined) {
        if (provider !== 'antigravity')
            throw new Error('agyToolBridge is currently supported only for Antigravity');
        if (typeof raw.agyToolBridge !== 'boolean')
            throw new Error('agyToolBridge must be a boolean');
        result.agyToolBridge = raw.agyToolBridge;
    }
    if (raw.agyFastMode !== undefined) {
        if (provider !== 'antigravity')
            throw new Error('agyFastMode is currently supported only for Antigravity');
        if (typeof raw.agyFastMode !== 'boolean')
            throw new Error('agyFastMode must be a boolean');
        result.agyFastMode = raw.agyFastMode;
    }
    if (raw.fastAllowed !== undefined) {
        if (provider !== 'codex')
            throw new Error('fastAllowed is currently supported only for Codex');
        if (typeof raw.fastAllowed !== 'boolean')
            throw new Error('fastAllowed must be a boolean');
        result.fastAllowed = raw.fastAllowed;
    }
    if (raw.accountOrder !== undefined) {
        const order = raw.accountOrder;
        if (!Array.isArray(order) || order.some(key => typeof key !== 'string' || !key.trim()) || new Set(order).size !== order.length)
            throw new Error('accountOrder must contain unique account keys');
        result.accountOrder = [...order];
    }
    for (const [field, min] of [['rotationAtPercent', 1], ['rotationNextMaxPercent', 0]]) {
        if (raw[field] === undefined) continue;
        if (!Number.isInteger(raw[field]) || raw[field] < min || raw[field] > 100)
            throw new Error(`${field} must be an integer from ${min} to 100`);
        result[field] = raw[field];
    }
    if (raw.rotationAllowed !== undefined) {
        if (provider !== 'codex' && provider !== 'commandcode' && provider !== 'opencode' && provider !== 'opengateway' && provider !== 'aistudio' && provider !== 'liquid')
            throw new Error('rotationAllowed is currently supported only for Codex, CommandCode, OpenCode, OpenGateway, Google AI Studio and Liquid AI');
        if (typeof raw.rotationAllowed !== 'boolean')
            throw new Error('rotationAllowed must be a boolean');
        result.rotationAllowed = raw.rotationAllowed;
    }
    if (raw.subagentSpeeds !== undefined) {
        if (provider !== 'codex')
            throw new Error('subagent speeds are currently supported only for Codex');
        if (!raw.subagentSpeeds || typeof raw.subagentSpeeds !== 'object' || Array.isArray(raw.subagentSpeeds)) {
            throw new Error('subagent speeds must be a model-to-speed map');
        }
        result.subagentSpeeds = Object.create(null);
        for (const [model, tier] of Object.entries(raw.subagentSpeeds)) {
            if (!model.trim() || (tier !== 'standard' && tier !== 'fast')) {
                throw new Error('subagent speeds require a model id and either "standard" or "fast"');
            }
            result.subagentSpeeds[model] = tier;
        }
    }
    if (raw.tools !== undefined) {
        if (!raw.tools || typeof raw.tools !== 'object' || Array.isArray(raw.tools))
            throw new Error('tools must be an object');
        result.tools = {};
        for (const [tool, enabled] of Object.entries(raw.tools)) {
            if (!PROVIDER_TOOLS[provider].includes(tool) || typeof enabled !== 'boolean') {
                throw new Error(`unsupported tool setting: ${provider}/${tool}`);
            }
            result.tools[tool] = enabled;
        }
    }
    return result;
}
/** Durable user preferences, independent of expiring discovery caches. */
export class ProviderSettingsStore {
    current = { providers: {}, toolHistory: [], decisionPriority: [] };
    writes = Promise.resolve();
    path;
    constructor(path = dshHomePath('plugins', 'subscriptions', 'provider-settings.json')) {
        this.path = path;
        try {
            const raw = parseJsonText(readFileSync(path, 'utf8'));
            if (!raw.providers || !Array.isArray(raw.toolHistory))
                throw new Error('invalid settings document');
            for (const provider of PROVIDER_IDS) {
                if (Object.hasOwn(raw.providers, provider))
                    this.current.providers[provider] = validatePreferences(provider, raw.providers[provider]);
            }
            this.current.toolHistory = raw.toolHistory.map(revision => {
                if (!PROVIDER_IDS.includes(revision.provider) || !Number.isSafeInteger(revision.at) || revision.at < 0)
                    throw new Error('invalid tool history');
                const tools = validatePreferences(revision.provider, { tools: revision.tools }).tools ?? {};
                return { at: revision.at, provider: revision.provider, tools };
            }).sort((a, b) => a.at - b.at);
            if (raw.decisionPriority !== undefined) {
                this.current.decisionPriority = validateDecisionPriority(raw.decisionPriority);
            }
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw new Error(`Cannot read provider settings at ${path}`, { cause: error });
        }
    }
    get(provider) {
        return structuredClone(this.current.providers[provider] ?? {});
    }
    decisionPriority() {
        return structuredClone(this.current.decisionPriority ?? []);
    }
    setDecisionPriority(entries) {
        const validated = validateDecisionPriority(entries);
        const run = this.writes.then(async () => {
            const next = structuredClone(this.current);
            next.decisionPriority = validated;
            await mkdir(dirname(this.path), { recursive: true });
            const temporary = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
            try {
                await writeFile(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
                await rename(temporary, this.path);
            }
            finally {
                await rm(temporary, { force: true });
            }
            this.current = next;
        });
        this.writes = run.catch(() => undefined);
        return run;
    }
    visible(provider, model) {
        const selected = this.current.providers[provider]?.visibleModels;
        if (selected === undefined)
            return true;
        if (selected.includes(model))
            return true;
        // Old selections name concrete variants; the picker now enumerates families.
        return provider === 'antigravity' && antigravityModelId(model) === model
            && selected.some(id => antigravityModelId(id) === model);
    }
    modelName(provider, model, fallback) {
        const names = this.current.providers[provider]?.modelDisplayNames;
        return names && Object.hasOwn(names, model) ? names[model] : fallback;
    }
    contextWindow(model) {
        const windows = this.current.providers.codex?.contextWindows;
        return windows && Object.hasOwn(windows, model) ? windows[model] : undefined;
    }
    /** Read on every request so saved changes apply to the next subagent request. */
    subagentSpeed(model) {
        const speeds = this.current.providers.codex?.subagentSpeeds;
        return speeds && Object.hasOwn(speeds, model) ? speeds[model] : 'standard';
    }
    /** The Settings-page Claude cache TTL; undefined follows the plugin config. Read per request, so no clone. */
    promptCacheTtl() {
        return this.current.providers.claude?.promptCacheTtl;
    }
    /** The Settings-page Claude deferred tool patterns; undefined follows the plugin config. Read per request, so no clone. */
    claudeDeferTools() {
        return this.current.providers.claude?.claudeDeferTools;
    }
    /** Opt-in to persistent ACP; existing profiles keep the compaction route. */
    agyTransport() {
        return this.current.providers.antigravity?.agyTransport ?? 'compaction';
    }
    /** The Antigravity empty-reply fix; on unless the user turned it off. Read per request, so no clone. */
    agyFix() {
        return this.current.providers.antigravity?.agyFix !== false;
    }
    /** The Antigravity long-prompt guard; on unless the user turned it off. */
    agyPromptGuard() {
        return this.current.providers.antigravity?.agyPromptGuard !== false;
    }
    /** The Antigravity DSH tool bridge; on unless the user turned it off. */
    agyToolBridge() {
        return this.current.providers.antigravity?.agyToolBridge !== false;
    }
    /** The Antigravity Fast Mode; off unless the user turned it on in Settings. */
    agyFastMode() {
        return this.current.providers.antigravity?.agyFastMode === true;
    }
    /** Codex fast tier; off unless the user turned it on in Settings. */
    codexFastAllowed() {
        return this.current.providers.codex?.fastAllowed === true;
    }
    /** Codex account rotation; off unless the user turned it on in Settings. */
    codexRotationAllowed() {
        return this.current.providers.codex?.rotationAllowed === true;
    }
    /**
     * Per-provider account rotation opt-in (Codex + CommandCode/OpenCode).
     * Absent means off. Codex delegates to {@link codexRotationAllowed} so the
     * existing RPC/behavior stays verbatim; new providers read their own flag.
     */
    rotationAllowedFor(provider) {
        if (provider === 'codex')
            return this.codexRotationAllowed();
        const entry = this.current.providers[provider];
        return entry?.rotationAllowed === true;
    }
    /** Alias used by generic pool gating (preserves codexRotationAllowed verbatim). */
    accountRotationAllowed(provider) {
        return this.rotationAllowedFor(provider);
    }
    /** Creation-time policy survives restarts and never changes an existing session. */
    toolEnabled(provider, tool, createdAt = Date.now()) {
        let enabled = true;
        for (const revision of this.current.toolHistory) {
            if (revision.at > createdAt)
                break;
            if (revision.provider === provider)
                enabled = revision.tools[tool] !== false;
        }
        return enabled;
    }
    patch(provider, changes) {
        return this.set(provider, changes, true);
    }
    set(provider, input, merge = false, { fromEditor = false } = {}) {
        const validated = validatePreferences(provider, input);
        const run = this.writes.then(async () => {
            const next = structuredClone(this.current);
            const preferences = merge ? { ...next.providers[provider], ...validated } : validated;
            // SPIG Ops owns Fast Mode. The choice saved here before stays as it was.
            if (fromEditor && provider === 'antigravity') {
                const saved = next.providers[provider]?.agyFastMode;
                if (saved === undefined) delete preferences.agyFastMode;
                else preferences.agyFastMode = saved;
            }
            const before = next.providers[provider]?.tools ?? {};
            next.providers[provider] = preferences;
            if (PROVIDER_TOOLS[provider].some(tool => (before[tool] !== false) !== (preferences.tools?.[tool] !== false))) {
                next.toolHistory.push({ at: Date.now(), provider, tools: preferences.tools ?? {} });
            }
            await mkdir(dirname(this.path), { recursive: true });
            const temporary = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
            try {
                await writeFile(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
                await rename(temporary, this.path);
            }
            finally {
                await rm(temporary, { force: true });
            }
            this.current = next;
        });
        this.writes = run.catch(() => undefined);
        return run;
    }
}
