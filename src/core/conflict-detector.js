export const INVENTORY_TIMEOUT_MS = 5000;

function confirmedInventory(names) {
  return { status: 'confirmed', names: [...names] };
}

function unknownInventory(reason, message) {
  return { status: 'unknown', reason, names: [], message };
}

/**
 * Returns the plugin manager service when the host exposes one, else
 * undefined. Exported so callers can take the synchronous absent-manager
 * path (older/minimal hosts) instead of starting async discovery.
 */
export function inventoryManager(ctx) {
  let manager;
  try { manager = ctx?.get?.('pluginManager'); } catch { return undefined; }
  return (typeof manager?.listPlugins === 'function' || typeof manager?.listBundles === 'function')
    ? manager
    : undefined;
}

/**
 * Reads the effective plugin inventory through the plugin manager.
 *
 * The result always distinguishes a confirmed inventory (possibly empty)
 * from an unknown one. Unknown covers an absent manager, a failing
 * inventory, the discovery timeout and an aborted lifetime signal: in
 * every case the caller must not treat the empty `names` list as proof
 * that no legacy plugin is active.
 *
 * When discovery outlives the timeout, `onLateResult` (if given) is
 * called exactly once with the late result so the caller can re-evaluate
 * instead of silently keeping the timeout verdict. An abort is final:
 * the owner is gone, so no late callback fires.
 */
export function enabledBundles(ctx, signal, { timeoutMs = INVENTORY_TIMEOUT_MS, onLateResult } = {}) {
  const manager = inventoryManager(ctx);
  if (!manager) {
    return Promise.resolve(unknownInventory(
      'unavailable',
      'Plugin inventory unavailable: pluginManager service not found.',
    ));
  }
  if (signal?.aborted) {
    return Promise.resolve(unknownInventory('aborted', 'Plugin inventory aborted.'));
  }

  // A payload is only a confirmed inventory when every entry is
  // well-formed. Filtering malformed entries out would silently turn a
  // broken inventory into a confirmed-empty one and could mount a
  // duplicate owner, so any malformed entry poisons the whole read.
  function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
  function pluginNames(plugins) {
    if (!Array.isArray(plugins)) throw new Error('listPlugins did not return an array');
    const names = [];
    for (const plugin of plugins) {
      if (!isRecord(plugin) || typeof plugin.enabled !== 'boolean'
        || typeof plugin.moduleName !== 'string' || plugin.moduleName.length === 0) {
        throw new Error('listPlugins returned a malformed entry');
      }
      // rc.5 reports desired enablement separately from the fiber. Only
      // explicit null proves no fiber; keep older flag-only hosts compatible.
      const hasLifecycle = 'entryId' in plugin || 'fiberPhase' in plugin;
      if (plugin.enabled || (hasLifecycle && plugin.fiberPhase !== null)) names.push(plugin.moduleName);
    }
    return names;
  }
  function bundleNames(result) {
    const rows = Array.isArray(result) ? result : result?.entries;
    if (!Array.isArray(rows)) throw new Error('listBundles did not return an array');
    const names = [];
    for (const bundle of rows) {
      if (!isRecord(bundle) || typeof bundle.enabled !== 'boolean'
        || typeof bundle.name !== 'string' || bundle.name.length === 0) {
        throw new Error('listBundles returned a malformed entry');
      }
      const rowNames = [];
      if (bundle.rows !== undefined) {
        if (!Array.isArray(bundle.rows)) throw new Error('listBundles returned malformed rows');
        for (const row of bundle.rows) {
          if (!isRecord(row)) throw new Error('listBundles returned a malformed row');
          if ('enabled' in row && typeof row.enabled !== 'boolean') {
            throw new Error('listBundles returned a malformed row');
          }
          if ('moduleName' in row && (typeof row.moduleName !== 'string' || row.moduleName.length === 0)) {
            throw new Error('listBundles returned a malformed row');
          }
          // rc.5 entryId means the Loader still knows the entry, not that
          // effects are active. Deselection alone cannot prove teardown.
          if (typeof row.moduleName !== 'string') continue;
          if (row.entryId !== undefined || row.enabled === true) {
            (bundle.enabled ? rowNames : names).push(row.moduleName);
          } else if (row.enabled !== false) {
            rowNames.push(row.moduleName);
          }
        }
      }
      if (bundle.enabled) names.push(bundle.name, ...rowNames);
    }
    return names;
  }

  async function inventory() {
    // A selected bundle may contain disabled entries. Prefer the effective
    // module list to bundle selection, and fall back on older hosts.
    let lastError;
    if (typeof manager.listPlugins === 'function') {
      try {
        return pluginNames(await manager.listPlugins());
      } catch (error) {
        lastError = error;
      }
    }
    if (typeof manager.listBundles !== 'function') throw lastError;
    try {
      return bundleNames(await manager.listBundles());
    } catch (error) {
      throw error;
    }
  }

  const delay = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : INVENTORY_TIMEOUT_MS;
  return new Promise(resolve => {
    let settled = false;
    let aborted = false;
    let lateNotified = false;
    function notifyLate(result) {
      if (aborted || lateNotified || typeof onLateResult !== 'function') return;
      lateNotified = true;
      try { onLateResult(result); } catch {}
    }
    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(result);
    }
    function onTimeout() {
      finish(unknownInventory('timeout', `Plugin inventory timed out after ${delay} ms.`));
    }
    function onAbort() {
      aborted = true;
      settled = true;
      clearTimeout(timer);
      resolve(unknownInventory('aborted', 'Plugin inventory aborted.'));
    }
    const timer = setTimeout(onTimeout, delay);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    inventory().then(
      names => {
        if (settled) return notifyLate(confirmedInventory(names));
        finish(confirmedInventory(names));
      },
      error => {
        void error;
        // Deliberately generic: manager errors can carry paths or
        // secret-looking text, and this message reaches RPC status.
        const result = unknownInventory('error', 'Plugin inventory failed.');
        if (settled) return notifyLate(result);
        finish(result);
      },
    );
  });
}

/**
 * Detects whether a legacy standalone plugin corresponding to a toolkit
 * component is currently active in the same DSH host process.
 *
 * `bundles` accepts either a plain array of active plugin names (the
 * historical confirmed-inventory form, kept for direct callers) or an
 * inventory result from {@link enabledBundles}. The returned
 * `inventoryStatus` distinguishes a confirmed inventory from an unknown
 * one, and an unproven exclusive component under an unknown inventory
 * carries `unavailable` instead of a conflict verdict. A legacy plugin
 * proven in the live Cordis registry is always a conflict, even when the
 * inventory itself could not be read.
 *
 * Defensive by design: inspects Cordis registry / loader if available without
 * requiring private APIs or failing in minimal/headless test contexts.
 */
export function detectLegacyConflict(ctx, component, bundles = [], inventoryArg, evidence) {
  const legacyNames = component.legacyPluginNames ?? [];
  if (legacyNames.length === 0) {
    return { hasConflict: false, conflictingPlugins: [], inventoryStatus: 'not-required' };
  }

  const inventory = inventoryArg !== undefined
    ? inventoryArg
    : Array.isArray(bundles)
      ? confirmedInventory(bundles.filter(name => typeof name === 'string'))
      : bundles;
  const inventoryStatus = inventory?.status === 'confirmed' ? 'confirmed' : 'unknown';

  const activeNames = new Set();

  // Cordis 4 maps apply callbacks to named runtimes. Older hosts expose forks.
  try {
    const registry = ctx?.[Symbol.for('cordis.root')]?.registry;
    if (registry && typeof registry.entries === "function") {
      for (const [plugin, fork] of registry.entries()) {
        if (!fork || fork.disposed) continue;
        const pluginName = fork.name ?? fork.runtime?.name ?? plugin?.name;
        if (typeof pluginName === "string" && pluginName.length > 0) {
          activeNames.add(pluginName);
        }
      }
      if (evidence) evidence.registryRead = true;
    }
  } catch {}

  if (inventoryStatus === 'confirmed' && Array.isArray(inventory.names)) {
    for (const name of inventory.names) activeNames.add(name);
  }

  const conflictingPlugins = legacyNames.filter((name) => activeNames.has(name));
  if (conflictingPlugins.length === 0) {
    // Only components that explicitly require the inventory (today: the
    // Mobile component, via `inventoryRequired`) are held to an
    // unavailable verdict. Every other component keeps the historical
    // semantics: an unreadable inventory is not a conflict, and mounts
    // already proven by the live registry above are unaffected.
    if (inventoryStatus === 'confirmed' || component.inventoryRequired !== true) {
      return { hasConflict: false, conflictingPlugins: [], inventoryStatus };
    }
    return {
      hasConflict: false,
      conflictingPlugins: [],
      inventoryStatus,
      unavailable: {
        reason: inventory?.reason ?? 'unavailable',
        message: inventory?.message ?? 'Plugin inventory unavailable.',
        retryable: true,
      },
    };
  }

  return {
    hasConflict: true,
    conflictingPlugins,
    inventoryStatus,
    message: `Plugin legado ativo em paralelo (${conflictingPlugins.join(", ")}). Desative o plugin legado no Plugin Manager para evitar conflitos e ativar este componente no Spig Toolkit.`,
  };
}
