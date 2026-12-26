import { detectLegacyConflict, enabledBundles, inventoryManager } from "./conflict-detector.js";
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
  constructor(ctx, config, { registry, store, conflictDetector = detectLegacyConflict, logger, identity = getDefaultBuildIdentity(), inventoryTimeoutMs } = {}) {
    this.ctx = ctx;
    this.config = config ?? {};
    this.registry = registry;
    this.store = store;
    this.conflictDetector = conflictDetector;
    this.logger = logger ?? ctx?.logger ?? console;
    this.identity = identity;
    this.forks = new Map();
    this._activations = new WeakMap();
    this._activationTimeoutMs = 5000;
    this._failedTeardowns = new Map();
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
    this._unavailable = new Map();
    this._inventoryTimeoutMs = inventoryTimeoutMs;
    this._inventory = { status: 'unknown', reason: 'pending', names: [], message: 'Plugin inventory not loaded yet.' };
    this._inventoryToken = null;
    this._revalidationScheduled = false;
    this._registryUnmountQueued = false;
    this._lifetime = new AbortController();
    if (typeof this.ctx?.on === "function") {
      for (const eventName of ["internal/service", "internal/status"]) {
        const off = this.ctx.on(eventName, fiber => {
          // internal/service carries the service name, not a fiber. Re-probe
          // through the normal inventory gate rather than trusting the event.
          if (eventName === 'internal/service' && fiber === 'pluginManager') {
            this._scheduleInventoryRevalidation();
          }
          // A pending fiber can start much later when an injection arrives.
          if (eventName === 'internal/status' && fiber && !this.closed) {
            for (const [id, fork] of this.forks) {
              // Cordis returns a thenable wrapper, but emits the underlying fiber.
              if (fork === fiber || fork.ctx?.fiber === fiber) this._observeActivation(id, fork);
            }
          }
          this._scheduleEmit();
        });
        if (typeof off === "function") this._eventDisposers.push(off);
      }
      // Inventory reloads are the supported late-change signal. They get a
      // coalesced revalidation, never a rescan per status event.
      for (const eventName of ["plugin-manager/changed", "app-boot/config-reload"]) {
        const off = this.ctx.on(eventName, () => this._scheduleInventoryRevalidation());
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
    return JSON.stringify([this.store.providerOrder, components.map((c) => [c.id, c.enabled, c.active, c.state, c.error, Boolean(c.conflict), c.unavailable?.reason ?? null])]);
  }

  _isExclusive(component) {
    return (component.legacyPluginNames?.length ?? 0) > 0;
  }

  /**
   * Only components that explicitly require a confirmed inventory
   * (today: Mobile, whose integrated namesake owns the same routes,
   * gestures and styles) are held back as unavailable. All other
   * components keep the historical semantics exactly: in particular,
   * an absent plugin manager never blocks them — the live Cordis
   * registry check in the conflict detector is their proof.
   */
  _requiresInventory(component) {
    return component.inventoryRequired === true;
  }

  _inventoryConfirmed() {
    return this._inventory?.status === 'confirmed';
  }

  _unavailableOf(component, conflict) {
    if (!this._requiresInventory(component) || this._inventoryConfirmed()) return null;
    if (this._inventory?.reason === 'pending') return null;
    const fromGate = this._unavailable.get(component.id);
    if (fromGate) return fromGate;
    if (conflict?.unavailable) return conflict.unavailable;
    return {
      reason: this._inventory?.reason ?? 'unavailable',
      message: this._inventory?.message ?? 'Plugin inventory unavailable.',
      retryable: true,
    };
  }

  _applyInventory(result) {
    this._inventory = result?.status === 'confirmed'
      ? { status: 'confirmed', names: Array.isArray(result.names) ? [...result.names] : [] }
      : {
          status: 'unknown',
          reason: typeof result?.reason === 'string' ? result.reason : 'error',
          names: [],
          message: typeof result?.message === 'string' ? result.message : 'Plugin inventory unavailable.',
        };
    this._bundles = this._inventory.names;
    this._invalidateConflicts();
    return this._inventory;
  }

  /**
   * Starts one inventory probe. Starting a new probe supersedes any
   * earlier one, so a late result from an older probe can never mount or
   * unmount over a newer verdict. A probe that timed out still reports
   * its late result through `_onLateInventory`, letting the manager
   * re-evaluate when the proof actually arrives.
   */
  _probeInventory() {
    return this._probeInventoryWithToken().then(({ result }) => result);
  }

  _probeInventoryWithToken() {
    const token = { superseded: false };
    if (this._inventoryToken) this._inventoryToken.superseded = true;
    this._inventoryToken = token;
    const options = {};
    if (this._inventoryTimeoutMs !== undefined) options.timeoutMs = this._inventoryTimeoutMs;
    options.onLateResult = (result) => this._onLateInventory(token, result);
    return Promise.resolve()
      .then(() => enabledBundles(this.ctx, this._lifetime.signal, options))
      // Deliberately generic: probe errors can carry paths or
      // secret-looking text, and this message reaches RPC status.
      .catch(() => ({
        status: 'unknown',
        reason: 'error',
        names: [],
        message: 'Plugin inventory failed.',
      }))
      .then(result => {
        if (!token.superseded && !this.closed) this._applyInventory(result);
        return { token, result };
      });
  }

  /**
   * Reacts to an inventory reload without a status loop: bursts of
   * change events coalesce into a single probe+reconcile queued on the
   * changes chain, and status reads never start a probe. Reconciliation
   * mounts/unmounts do not emit plugin-manager changes, so this cannot
   * feed back into itself.
   */
  _scheduleInventoryRevalidation() {
    if (this.closed || this._revalidationScheduled) return;
    this._revalidationScheduled = true;
    queueMicrotask(() => {
      if (this.closed) return;
      const run = this.changes.then(async () => {
        // Release the slot only when the probe starts: it covers every event
        // queued so far, and later ones still get exactly one more probe.
        this._revalidationScheduled = false;
        if (this.closed) return;
        const { token, result } = await this._probeInventoryWithToken();
        await this._reconcileWithInventory(token, result);
      });
      this.changes = run.catch(error => this.logger.warn?.(`[spig-dsh-toolkit] inventory revalidation failed: ${error instanceof Error ? error.message : String(error)}`));
    });
  }

  _onLateInventory(token, result) {
    if (this.closed || token.superseded) return;
    const run = this.changes.then(() => this._reconcileWithInventory(token, result));
    this.changes = run.catch(error => this.logger.warn?.(`[spig-dsh-toolkit] late inventory re-evaluation failed: ${error instanceof Error ? error.message : String(error)}`));
  }

  /**
   * Tears down a live mount that the current evidence no longer allows:
   * a proven legacy conflict always unmounts, and a component that
   * requires the inventory is suspended when a completed probe lost
   * exclusivity proof (unknown verdict). Suspension never rewrites the
   * user preference; a later confirmed verdict remounts it. All other
   * components are untouched by unknown verdicts.
   */
  async _unmountIfConflictedOrUnproven(component) {
    if (!this.forks.has(component.id)) return false;
    const conflict = this._conflictOf(component);
    if (conflict.hasConflict) {
      this.conflicts.set(component.id, conflict);
      this._unavailable.delete(component.id);
      await this._unmountComponent(component.id);
      this.conflicts.set(component.id, conflict);
      this.logger.warn?.(`[spig-dsh-toolkit] unmounted "${component.id}": ${conflict.message}`);
      return true;
    }
    if (this._requiresInventory(component) && !this._inventoryConfirmed()) {
      this._unavailable.delete(component.id);
      const unavailable = this._unavailableOf(component, conflict);
      await this._unmountComponent(component.id);
      if (unavailable) {
        this._unavailable.set(component.id, unavailable);
        this.logger.warn?.(`[spig-dsh-toolkit] suspended "${component.id}": ${unavailable.message}`);
      }
      return true;
    }
    return false;
  }

  /**
   * Applies a fresher inventory verdict to the live mounts, serialized
   * with user toggles on the changes chain. Proven conflicts and
   * unproven inventory-required mounts come down first (a second owner
   * must never leave the first active); eligible enabled components
   * mount afterwards, exactly once.
   */
  async _reconcileWithInventory(token, result) {
    if (this.closed || token.superseded) return;
    this._applyInventory(result);
    for (const component of this.registry.list()) {
      await this._unmountIfConflictedOrUnproven(component);
    }
    if (this.closed) return;
    for (const component of this.registry.list()) {
      if (this.store.isEnabled(component.id)) this._mountComponent(component);
    }
    this._emitIfChanged();
  }

  /**
   * Conflict detection walks the whole plugin inventory, and a boot emits
   * hundreds of service/status events. The answer only changes when the user
   * toggles a component, so reuse it until then.
   */
  _conflictOf(component) {
    const cached = this._conflictCache.get(component.id);
    if (cached !== undefined) return cached;
    const result = this.conflictDetector(this.ctx, component, this._bundles, this._inventory);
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
      this._checkMountedConflicts();
      this._emitIfChanged();
    });
  }

  /**
   * A legacy plugin mounted directly in the host after boot never changes
   * the plugin-manager inventory, so inventory revalidation cannot see
   * it. The live Cordis registry can: on the same coalesced status
   * events, re-prove mounted exclusive components against the registry
   * (no inventory rescan) and tear down only proven conflicts, ordered
   * on the changes chain. Unmounting does not re-trigger this scan for
   * the component it removed, so there is no status loop.
   */
  _checkMountedConflicts() {
    if (this.closed || this._registryUnmountQueued) return;
    const proven = [];
    const blocked = [];
    for (const component of this.registry.list()) {
      if (!this._isExclusive(component)) continue;
      if (!this.forks.has(component.id)) {
        if (this.conflicts.has(component.id) && this.store.isEnabled(component.id)) blocked.push(component);
        continue;
      }
      this._conflictCache.delete(component.id);
      const conflict = this._conflictOf(component);
      if (conflict.hasConflict) proven.push([component, conflict]);
    }
    if (!proven.length && !blocked.length) return;
    this._registryUnmountQueued = true;
    const run = this.changes.then(async () => {
      this._registryUnmountQueued = false;
      if (this.closed) return;
      for (const [component] of proven) {
        await this._unmountIfConflictedOrUnproven(component);
      }
      for (const component of blocked) {
        const { id } = component;
        if (this.closed || !this.conflicts.has(id) || !this.store.isEnabled(id) || this.forks.has(id)) continue;
        // Only a complete registry read can disprove a previous positive match.
        const evidence = {};
        const current = this.conflictDetector(this.ctx, component, this._bundles, this._inventory, evidence);
        if (!evidence.registryRead || current.hasConflict) continue;
        this._conflictCache.set(id, current);
        this._mountComponent(component);
      }
      this._emitIfChanged();
    });
    this.changes = run.catch(error => this.logger.warn?.(`[spig-dsh-toolkit] late registry conflict handling failed: ${error instanceof Error ? error.message : String(error)}`));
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
    // Absent-manager fast path: older/minimal hosts have no inventory to
    // wait for, so boot stays synchronous exactly as before. Components
    // that require the inventory become unavailable (never mounted
    // blindly, preference untouched); every other component mounts on
    // the historical registry-proof semantics.
    if (!inventoryManager(this.ctx)) {
      const token = { superseded: false };
      if (this._inventoryToken) this._inventoryToken.superseded = true;
      this._inventoryToken = token;
      this._applyInventory({
        status: 'unknown',
        reason: 'unavailable',
        names: [],
        message: 'Plugin inventory unavailable: pluginManager service not found.',
      });
      this._mountEnabled();
      return Promise.resolve();
    }
    // Toggles submitted during discovery must run after boot, never race it.
    const boot = this.changes
      .then(() => this._probeInventory())
      .then(result => this._mountEnabled(result));
    this.changes = boot.catch(error => this.logger.warn?.(`Toolkit startup failed: ${error.message}`));
    return boot;
  }

  _mountEnabled() {
    if (this.closed) return;
    for (const component of this.registry.list()) {
      if (this.store.isEnabled(component.id)) {
        this._mountComponent(component);
      }
    }
    this._emitIfChanged();
  }

  _mountComponent(component) {
    // Never register a second owner while earlier cleanup is unresolved.
    if (this.closed || this._failedTeardowns.has(component.id)) return false;
    if (this.forks.has(component.id)) return true;
    this.errors.delete(component.id);

    const conflict = this._conflictOf(component);
    if (conflict.hasConflict) {
      this.conflicts.set(component.id, conflict);
      this._unavailable.delete(component.id);
      this.logger.warn?.(`[spig-dsh-toolkit] skipping "${component.id}": ${conflict.message}`);
      return false;
    }
    this.conflicts.delete(component.id);

    // Exclusive resources (a legacy namesake exists) may only mount on a
    // confirmed inventory. An unknown inventory is reported as
    // unavailable — never as a conflict and never as a silent mount —
    // while components without legacy namesakes mount normally.
    const unavailable = this._unavailableOf(component, conflict);
    if (unavailable) {
      this._unavailable.set(component.id, unavailable);
      this.logger.warn?.(`[spig-dsh-toolkit] skipping "${component.id}": ${unavailable.message}`);
      return false;
    }
    this._unavailable.delete(component.id);

    try {
      const componentConfig = typeof component.resolveConfig === "function"
        ? component.resolveConfig(this.config)
        : {};
      const fork = this.ctx.plugin(component.hostPlugin, componentConfig);
      this.forks.set(component.id, fork);
      this._observeActivation(component.id, fork);
      this.logger.info?.(`[spig-dsh-toolkit] registered component "${component.id}"`);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.errors.set(component.id, message);
      this.logger.warn?.(`[spig-dsh-toolkit] failed to mount component "${component.id}": ${message}`);
      return false;
    }
  }

  _observeActivation(id, fork) {
    if (typeof fork?.await !== 'function') return;
    const current = this._activations.get(fork);
    if (current) return current;
    const isCurrent = () => !this.closed && this.forks.get(id) === fork;
    const observation = Promise.resolve().then(async () => {
      if (!isCurrent()) return;
      try {
        await fork.await();
        if (isCurrent()) this.errors.delete(id);
      } catch (error) {
        if (isCurrent()) this.errors.set(id, error instanceof Error ? error.message : String(error));
      } finally {
        this._activations.delete(fork);
        if (isCurrent()) this._scheduleEmit();
      }
    });
    this._activations.set(fork, observation);
    return observation;
  }

  async _unmountComponent(id) {
    const fork = this.forks.get(id) ?? this._failedTeardowns.get(id);
    if (!fork) return;
    this.forks.delete(id);
    this._failedTeardowns.delete(id);
    this.errors.delete(id);
    try {
      await fork.dispose?.();
      this.logger.info?.(`[spig-dsh-toolkit] unmounted component "${id}"`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this._failedTeardowns.set(id, fork);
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
    // An explicit retry targets the failed generation seen at command start,
    // never a new fork created by an intervening inventory reconciliation.
    const retry = enabled && this.errors.has(id) && this.forks.get(id);
    const retryTeardown = enabled && this._failedTeardowns.get(id);
    const refreshInventory = enabled && (this._isExclusive(component) || this._requiresInventory(component));
    if (refreshInventory) {
      // A probe is global evidence, even when another component initiated
      // it. Apply it before persisting the toggle, including on write failure.
      const { token, result } = await this._probeInventoryWithToken();
      await this._reconcileWithInventory(token, result);
      if (this.closed) throw new Error('toolkit controller disposed');
    }
    await this.store.setEnabled(id, enabled);
    if (this.closed) throw new Error('toolkit controller disposed');
    if (!refreshInventory) this._invalidateConflicts();
    if (enabled) {
      await this._unmountIfConflictedOrUnproven(component);
      if (retryTeardown && retryTeardown === this._failedTeardowns.get(id)) await this._unmountComponent(id);
      if (retry && retry === this.forks.get(id) && this.errors.has(id)) await this._unmountComponent(id);
      this._mountComponent(component);
      // Bound only the caller's wait. The observer retains the fork and
      // publishes its eventual result even after the queue is released.
      const activation = this._observeActivation(id, this.forks.get(id));
      if (activation && !this.closed) {
        const { signal } = this._lifetime;
        let timer, stop;
        const deadline = new Promise(resolve => {
          stop = resolve;
          timer = setTimeout(resolve, this._activationTimeoutMs);
          signal.addEventListener('abort', stop, { once: true });
        });
        try { await Promise.race([activation, deadline]); }
        finally {
          clearTimeout(timer);
          signal.removeEventListener('abort', stop);
        }
      }
    } else {
      await this._unmountComponent(id);
      this.conflicts.delete(id);
      this._unavailable.delete(id);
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
    const unavailable = enabled && !active && !conflict.hasConflict
      ? this._unavailableOf(component, conflict)
      : null;
    const state = !enabled
      ? "disabled"
      : conflict.hasConflict
        ? "conflict"
        : unavailable && !this._failedTeardowns.has(id)
          ? "unavailable"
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
      unavailable,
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
    const ids = [...this.forks.keys(), ...this._failedTeardowns.keys()];
    return Promise.all([this.changes, ...ids.map(id => this._unmountComponent(id))]);
  }
}
