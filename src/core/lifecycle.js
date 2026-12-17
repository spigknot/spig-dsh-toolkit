import { detectLegacyConflict, enabledBundles } from "./conflict-detector.js";
import { randomUUID } from 'node:crypto';
import { getDefaultBuildIdentity } from "./build-identity.js";

/**
 * Orchestrates mounting and unmounting of independent toolkit components
 * using isolated Cordis plugin forks (`ctx.plugin(...)` / `fork.dispose()`).
 *
 * Guarantees:
 * - Disabled components never execute `apply()`, never register hooks/adapters/tools.
 * - Enabling/disabling a component at runtime immediately mounts/unmounts its Cordis fork.
 * - Conflicting legacy plugins are detected before mounting so duplicate providers/hooks never collide.
 * - Individual component settings remain untouched when toggled off.
 */
export class ToolkitComponentManager {
  constructor(ctx, config, { registry, store, conflictDetector = detectLegacyConflict, logger, identity = getDefaultBuildIdentity() } = {}) {
    this.ctx = ctx;
    this.config = config ?? {};
    this.registry = registry;
    this.store = store;
    this.conflictDetector = conflictDetector;
    this.logger = logger ?? ctx?.logger ?? console;
    this.identity = identity;
    this.forks = new Map();
    this.errors = new Map();
    this.conflicts = new Map();
    this.changes = Promise.resolve();
    this.closed = false;
    this.instanceId = randomUUID();
    this.revision = 0;
    this._listeners = new Set();
    this._lastDigest = "";
    this._emitScheduled = false;
    this._eventDisposers = [];
    this._conflictCache = new Map();
    this._bundles = [];
    this._lifetime = new AbortController();
    if (typeof this.ctx?.on === "function") {
      for (const eventName of ["internal/service", "internal/status"]) {
        const off = this.ctx.on(eventName, () => this._scheduleEmit());
        if (typeof off === "function") this._eventDisposers.push(off);
      }
    }
  }

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  }

  _statusDigest(components) {
    return JSON.stringify([this.store.providerOrder, components.map((c) => [c.id, c.enabled, c.active, c.state, c.error, Boolean(c.conflict)])]);
  }

  /**
   * Conflict detection walks the whole plugin inventory, and a boot emits
   * hundreds of service/status events. The answer only changes when the user
   * toggles a component, so reuse it until then.
   */
  _conflictOf(component) {
    const cached = this._conflictCache.get(component.id);
    if (cached !== undefined) return cached;
    const result = this.conflictDetector(this.ctx, component, this._bundles);
    this._conflictCache.set(component.id, result);
    return result;
  }

  _invalidateConflicts() {
    this._conflictCache.clear();
  }

  _scheduleEmit() {
    if (this.closed || this._emitScheduled) return;
    this._emitScheduled = true;
    queueMicrotask(() => {
      this._emitScheduled = false;
      this._emitIfChanged();
    });
  }

  _emitIfChanged() {
    if (this.closed) return;
    const components = this.registry.list().map((component) => this.statusOf(component.id));
    const digest = this._statusDigest(components);
    if (digest === this._lastDigest) return;
    this._lastDigest = digest;
    this.revision += 1;
    const snapshot = this._snapshot(components);
    for (const listener of [...this._listeners]) {
      try { listener(snapshot); } catch {}
    }
  }

  /** Mount all components that are currently enabled and conflict-free. */
  mountEnabled() {
    if (this.closed) return;
    const inventory = enabledBundles(this.ctx, this._lifetime.signal);
    if (!inventory) return this._mountEnabled([]);
    // Toggles submitted during discovery must run after boot, never race it.
    const boot = this.changes.then(() => inventory).then(rows => this._mountEnabled(rows));
    this.changes = boot.catch(error => this.logger.warn?.(`Toolkit startup failed: ${error.message}`));
    return boot;
  }

  _mountEnabled(rows) {
    if (this.closed) return;
    this._bundles = rows;
    this._invalidateConflicts();
    for (const component of this.registry.list()) {
      if (this.store.isEnabled(component.id)) {
        this._mountComponent(component);
      }
    }
    this._emitIfChanged();
  }

  _mountComponent(component) {
    if (this.forks.has(component.id)) return true;
    this.errors.delete(component.id);

    const conflict = this._conflictOf(component);
    if (conflict.hasConflict) {
      this.conflicts.set(component.id, conflict);
      this.logger.warn?.(`[spig-dsh-toolkit] skipping "${component.id}": ${conflict.message}`);
      return false;
    }
    this.conflicts.delete(component.id);

    try {
      const componentConfig = typeof component.resolveConfig === "function"
        ? component.resolveConfig(this.config)
        : {};
      const fork = this.ctx.plugin(component.hostPlugin, componentConfig);
      this.forks.set(component.id, fork);
      this.logger.info?.(`[spig-dsh-toolkit] mounted component "${component.id}"`);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.errors.set(component.id, message);
      this.logger.warn?.(`[spig-dsh-toolkit] failed to mount component "${component.id}": ${message}`);
      return false;
    }
  }

  async _unmountComponent(id) {
    const fork = this.forks.get(id);
    if (!fork) return;
    this.forks.delete(id);
    this.errors.delete(id);
    try {
      await fork.dispose?.();
      this.logger.info?.(`[spig-dsh-toolkit] unmounted component "${id}"`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.errors.set(id, message);
      this.logger.warn?.(`[spig-dsh-toolkit] error disposing component "${id}": ${message}`);
    }
  }

  setProviderOrder(order) {
    return this._queueChange(async () => {
      if (this.closed) throw new Error('toolkit controller disposed');
      await this.store.setProviderOrder(order);
      this._emitIfChanged();
    });
  }

  setEnabled(id, enabled) {
    return this._queueChange(() => this._setEnabled(id, enabled));
  }

  _queueChange(operation) {
    const change = this.changes.then(operation);
    this.changes = change.catch(() => {});
    return change;
  }

  async _setEnabled(id, enabled) {
    if (this.closed) throw new Error('toolkit controller disposed');
    const component = this.registry.get(id);
    if (!component) {
      throw new Error(`unknown toolkit component "${id}"`);
    }
    if (enabled && component.legacyPluginNames?.length) {
      this._bundles = await enabledBundles(this.ctx, this._lifetime.signal) ?? [];
      if (this.closed) throw new Error('toolkit controller disposed');
    }
    await this.store.setEnabled(id, enabled);
    if (this.closed) throw new Error('toolkit controller disposed');
    this._invalidateConflicts();
    if (enabled) {
      this._mountComponent(component);
      // Join an in-flight activation, not future injections: Cordis await()
      // settles immediately for a pending fiber that has no lifecycle work.
      try { await this.forks.get(id)?.await?.(); }
      catch (error) { this.errors.set(id, error instanceof Error ? error.message : String(error)); }
    } else {
      await this._unmountComponent(id);
      this.conflicts.delete(id);
    }
    this._emitIfChanged();
    return this.statusOf(id);
  }

  statusOf(id) {
    const component = this.registry.get(id);
    if (!component) return undefined;
    const enabled = this.store.isEnabled(id);
    const fork = this.forks.get(id);
    // Cordis FiberState is an inlined TypeScript enum (ACTIVE = 2).
    // A retained fiber waiting for an injection has not mounted the feature.
    const active = !!fork && (fork.state === undefined || fork.state === 2);
    const conflict = enabled && !active
      ? (this.conflicts.get(id) ?? this._conflictOf(component))
      : this._conflictOf(component);
    const error = this.errors.get(id) ?? null;
    const state = !enabled
      ? "disabled"
      : conflict.hasConflict
        ? "conflict"
        : error !== null
          ? "failed"
          : active
            ? "active"
            : "waiting";
    return {
      id: component.id,
      title: component.title,
      description: component.description,
      settingsSectionId: component.settingsSectionId ?? null,
      enabled,
      active,
      state,
      conflict: conflict.hasConflict ? conflict : null,
      error,
    };
  }

  _snapshot(components) {
    return {
      instanceId: this.instanceId,
      revision: this.revision,
      providerOrder: this.store.providerOrder,
      identity: this.identity ? { version: this.identity.version, buildId: this.identity.buildId } : null,
      components,
    };
  }

  status() {
    return this._snapshot(this.registry.list().map(component => this.statusOf(component.id)));
  }

  disposeAll() {
    this.closed = true;
    this._lifetime.abort();
    while (this._eventDisposers.length) {
      try { this._eventDisposers.pop()(); } catch {}
    }
    this._listeners.clear();
    return Promise.all([this.changes, ...[...this.forks.keys()].map(id => this._unmountComponent(id))]);
  }
}
