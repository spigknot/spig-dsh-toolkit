/**
 * Safe Host profile tuning for the Performance component.
 *
 * Reads and updates native DSH plugin configurations exclusively through the
 * Host's `configEditor` service so:
 * - sibling keys (`path`, `openAt`, `!!js` expressions, custom fields) are
 *   always preserved;
 * - volatile fields (`experimental-inspector.captureFetch`,
 *   `experimental-inspector.profileStalls`, `ui-workspace.recentViewLimit`)
 *   take effect live via `loader/volatile-update` with zero restart;
 * - restoring a key to its inherited/default value cleanly removes our override
 *   row from `cordis.patch.yml` when the resulting config matches `base`;
 * - no raw host filesystem paths or internal error stacks ever cross the RPC
 *   boundary.
 */

const RESET_TO_INHERITED = Symbol('reset-to-inherited');

export const HOST_TARGETS = Object.freeze({
  inspectorCaptureFetch: Object.freeze({
    entryId: 'experimental-inspector',
    key: 'captureFetch',
    type: 'boolean',
    schemaDefault: true,
    recommended: false,
    volatile: true,
  }),
  inspectorProfileStalls: Object.freeze({
    entryId: 'experimental-inspector',
    key: 'profileStalls',
    type: 'boolean',
    schemaDefault: true,
    recommended: false,
    volatile: true,
  }),
  preparedSessionCacheSize: Object.freeze({
    entryId: 'session-query-sqlite',
    key: 'preparedSessionCacheSize',
    type: 'integer',
    min: 1,
    max: 256,
    presets: Object.freeze([5, 16, 32, 64]),
    schemaDefault: 5,
    recommended: 32,
    volatile: false,
  }),
  recentViewLimit: Object.freeze({
    entryId: 'ui-workspace',
    key: 'recentViewLimit',
    type: 'integer',
    min: 1,
    max: 50,
    presets: Object.freeze([3, 5, 10]),
    schemaDefault: 10,
    recommended: null,
    volatile: true,
  }),
});

export const HOST_TARGET_KEYS = Object.freeze(Object.keys(HOST_TARGETS));

function unwrapVolatile(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get();
    } catch {
      return undefined;
    }
  }
  return value;
}

function isActiveEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.options?.disabled === true) return false;
  if (!entry.fiber || typeof entry.fiber !== 'object') return false;
  return entry.fiber.state === 2;
}

export function validateHostValue(targetKey, value) {
  const spec = HOST_TARGETS[targetKey];
  if (!spec) return false;
  if (spec.type === 'boolean') return typeof value === 'boolean';
  if (spec.type === 'integer') {
    return typeof value === 'number' && Number.isInteger(value) && value >= spec.min && value <= spec.max;
  }
  return false;
}

export function validateHostPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return false;
  const keys = Object.keys(patch);
  if (keys.length === 0) return false;
  return keys.every((key) => Object.hasOwn(HOST_TARGETS, key) && validateHostValue(key, patch[key]));
}

function unavailableTarget(spec, reason) {
  return {
    installed: reason === 'not-installed' ? false : null,
    active: reason === 'not-installed' ? false : null,
    available: false,
    reason,
    live: null,
    configured: null,
    inherited: null,
    defaultValue: spec.schemaDefault,
    recommended: spec.recommended,
    volatile: spec.volatile,
    customized: false,
    ...(spec.presets ? { presets: [...spec.presets] } : {}),
  };
}

function readTargetRow(row, spec) {
  if (!row) return unavailableTarget(spec, 'not-installed');
  const active = isActiveEntry(row.entry);
  const inheritedObj = row.inherited && typeof row.inherited === 'object' ? row.inherited : {};
  const overrideObj = row.override && typeof row.override === 'object' ? row.override : {};
  const optionCfg = row.entry?.options?.config && typeof row.entry.options.config === 'object' ? row.entry.options.config : {};

  const inherited = Object.hasOwn(inheritedObj, spec.key) ? inheritedObj[spec.key] : spec.schemaDefault;
  const configured = Object.hasOwn(overrideObj, spec.key)
    ? overrideObj[spec.key]
    : (Object.hasOwn(optionCfg, spec.key) ? optionCfg[spec.key] : inherited);

  const fiberCfg = row.entry?.fiber?.config;
  const rawLive = fiberCfg && typeof fiberCfg === 'object' && Object.hasOwn(fiberCfg, spec.key)
    ? unwrapVolatile(fiberCfg[spec.key])
    : undefined;
  const live = active ? (rawLive !== undefined ? rawLive : configured) : null;

  return {
    installed: true,
    active,
    available: active,
    ...(active ? {} : { reason: 'plugin-disabled' }),
    live,
    configured,
    inherited,
    defaultValue: spec.schemaDefault,
    recommended: spec.recommended,
    volatile: spec.volatile,
    customized: configured !== inherited,
    ...(spec.presets ? { presets: [...spec.presets] } : {}),
  };
}

function applyKeyToConfig(next, base, spec, desired) {
  const hasBase = base && typeof base === 'object' && Object.hasOwn(base, spec.key);
  const inheritedVal = hasBase ? base[spec.key] : spec.schemaDefault;
  if (desired === RESET_TO_INHERITED || desired === inheritedVal) {
    if (hasBase) next[spec.key] = structuredClone(base[spec.key]);
    else delete next[spec.key];
  } else {
    next[spec.key] = desired;
  }
}

function classifyEditError(error) {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  if (/overridden by a home patch|command-line overlay/i.test(msg)) return 'overridden';
  if (/no longer available|no longer active|changed during reload/i.test(msg)) return 'plugin-disabled';
  if (/invalid|expected|must be|validation|schema|INSPECTOR_INVALID_CONFIG/i.test(msg)) return 'validation-failed';
  return 'save-failed';
}

function typedError(reason, fallbackMessage) {
  const err = new Error(fallbackMessage);
  err.code = `performance/${reason}`;
  return err;
}

export function createHostTuner(ctx, { configEditor: overrideEditor } = {}) {
  let queue = Promise.resolve();

  const getEditor = () => overrideEditor ?? ctx?.get?.('configEditor') ?? null;

  const indexRows = (editor) => {
    const rows = editor.configuration();
    const byId = new Map();
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const id = row?.entry?.options?.id;
        if (typeof id === 'string' && id.length > 0) byId.set(id, row);
      }
    }
    return byId;
  };

  const readStatus = () => {
    const editor = getEditor();
    if (!editor || typeof editor.configuration !== 'function') {
      const targets = {};
      for (const key of HOST_TARGET_KEYS) {
        targets[key] = unavailableTarget(HOST_TARGETS[key], 'config-editor-unavailable');
      }
      return { available: false, reason: 'config-editor-unavailable', targets };
    }
    let byId;
    try {
      byId = indexRows(editor);
    } catch {
      const targets = {};
      for (const key of HOST_TARGET_KEYS) {
        targets[key] = unavailableTarget(HOST_TARGETS[key], 'read-failed');
      }
      return { available: false, reason: 'read-failed', targets };
    }
    const targets = {};
    for (const key of HOST_TARGET_KEYS) {
      const spec = HOST_TARGETS[key];
      targets[key] = readTargetRow(byId.get(spec.entryId), spec);
    }
    return { available: true, reason: null, targets };
  };

  const serialize = (task) => {
    const run = queue.catch(() => {}).then(task);
    queue = run.catch(() => {});
    return run;
  };

  const applyEntries = (entriesMap, { skipUnavailable = false } = {}) => serialize(async () => {
    const editor = getEditor();
    if (!editor || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') {
      if (!skipUnavailable) {
        throw typedError('config-editor-unavailable', 'Host config editor is unavailable.');
      }
      const results = {};
      for (const keys of entriesMap.values()) {
        for (const [targetKey] of keys) results[targetKey] = { status: 'skipped', reason: 'config-editor-unavailable' };
      }
      return { host: readStatus(), results };
    }

    const results = {};
    for (const [entryId, changes] of entriesMap) {
      let byId;
      try {
        byId = indexRows(editor);
      } catch {
        if (!skipUnavailable) throw typedError('read-failed', 'Could not read host configuration.');
        for (const [targetKey] of changes) results[targetKey] = { status: 'failed', reason: 'read-failed' };
        continue;
      }
      const row = byId.get(entryId);
      if (!row) {
        if (!skipUnavailable) throw typedError('not-installed', `Host target "${entryId}" is not installed.`);
        for (const [targetKey] of changes) results[targetKey] = { status: 'skipped', reason: 'not-installed' };
        continue;
      }
      if (!isActiveEntry(row.entry)) {
        if (!skipUnavailable) throw typedError('plugin-disabled', `Host target "${entryId}" is currently disabled.`);
        for (const [targetKey] of changes) results[targetKey] = { status: 'skipped', reason: 'plugin-disabled' };
        continue;
      }
      try {
        await editor.edit(row.entry, (current, base) => {
          const next = current && typeof current === 'object' ? structuredClone(current) : {};
          for (const [targetKey, desired] of changes) {
            applyKeyToConfig(next, base ?? {}, HOST_TARGETS[targetKey], desired);
          }
          return next;
        });
        for (const [targetKey, desired] of changes) {
          results[targetKey] = { status: 'applied', value: desired === RESET_TO_INHERITED ? 'inherited' : desired };
        }
      } catch (error) {
        const reason = classifyEditError(error);
        if (!skipUnavailable) throw typedError(reason, `Could not update host setting (${reason}).`);
        for (const [targetKey] of changes) results[targetKey] = { status: 'failed', reason };
      }
    }
    return { host: readStatus(), results };
  });

  const groupByEntry = (pairs) => {
    const grouped = new Map();
    for (const [targetKey, desired] of pairs) {
      const { entryId } = HOST_TARGETS[targetKey];
      if (!grouped.has(entryId)) grouped.set(entryId, []);
      grouped.get(entryId).push([targetKey, desired]);
    }
    return grouped;
  };

  const applyUpdates = (patch, options = {}) => {
    if (!validateHostPatch(patch)) {
      return Promise.reject(typedError('bad-request', 'Invalid host tuning request.'));
    }
    return applyEntries(groupByEntry(Object.entries(patch)), options);
  };

  const applyRecommended = () => {
    const pairs = [];
    for (const key of HOST_TARGET_KEYS) {
      const rec = HOST_TARGETS[key].recommended;
      if (rec !== null && rec !== undefined) pairs.push([key, rec]);
    }
    return applyEntries(groupByEntry(pairs), { skipUnavailable: true });
  };

  const resetDefaults = () => {
    const pairs = HOST_TARGET_KEYS.map((key) => [key, RESET_TO_INHERITED]);
    return applyEntries(groupByEntry(pairs), { skipUnavailable: true });
  };

  return {
    readStatus,
    applyUpdates,
    applyRecommended,
    resetDefaults,
  };
}
