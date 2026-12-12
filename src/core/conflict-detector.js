// The manager owns the asynchronous discovery boundary. A status read must
// never start discovery or put a Promise in the conflict cache.
export function enabledBundles(ctx, signal) {
  let manager;
  try { manager = ctx?.get?.('pluginManager'); } catch { return; }
  if (typeof manager?.listPlugins !== 'function' && typeof manager?.listBundles !== 'function') return;
  async function inventory() {
    // A selected bundle may contain disabled entries. Prefer the effective
    // module list to bundle selection, and fall back on older hosts.
    if (typeof manager.listPlugins === 'function') {
      try {
        const plugins = await manager.listPlugins();
        if (Array.isArray(plugins)) return plugins.filter(p => p?.enabled === true).map(p => p.moduleName);
      } catch {}
    }
    const result = await manager.listBundles?.();
    const rows = Array.isArray(result) ? result : result?.entries;
    return Array.isArray(rows) ? rows.filter(row => row?.enabled === true).map(row => row.name) : [];
  }
  return new Promise(resolve => {
    const fallback = () => finish([]);
    const timer = setTimeout(fallback, 5000);
    function finish(rows) {
      clearTimeout(timer);
      signal.removeEventListener('abort', fallback);
      resolve(rows);
    }
    signal.addEventListener('abort', fallback, { once: true });
    inventory().then(finish, fallback);
  });
}

/**
 * Detects whether a legacy standalone plugin corresponding to a toolkit
 * component is currently active in the same DSH host process.
 *
 * Defensive by design: inspects Cordis registry / loader if available without
 * requiring private APIs or failing in minimal/headless test contexts.
 */
export function detectLegacyConflict(ctx, component, bundles = []) {
  const legacyNames = component.legacyPluginNames ?? [];
  if (legacyNames.length === 0) {
    return { hasConflict: false, conflictingPlugins: [] };
  }

  const activeNames = new Set();

  // Cordis 4 maps apply callbacks to named runtimes. Older hosts expose forks.
  try {
    const registry = ctx?.root?.registry;
    if (registry && typeof registry.entries === "function") {
      for (const [plugin, fork] of registry.entries()) {
        if (!fork || fork.disposed) continue;
        const pluginName = fork.name ?? fork.runtime?.name ?? plugin?.name;
        if (typeof pluginName === "string" && pluginName.length > 0) {
          activeNames.add(pluginName);
        }
      }
    }
  } catch {}

  for (const name of bundles) activeNames.add(name);

  const conflictingPlugins = legacyNames.filter((name) => activeNames.has(name));
  if (conflictingPlugins.length === 0) {
    return { hasConflict: false, conflictingPlugins: [] };
  }

  return {
    hasConflict: true,
    conflictingPlugins,
    message: `Plugin legado ativo em paralelo (${conflictingPlugins.join(", ")}). Desative o plugin legado no Plugin Manager para evitar conflitos e ativar este componente no Spig Toolkit.`,
  };
}
