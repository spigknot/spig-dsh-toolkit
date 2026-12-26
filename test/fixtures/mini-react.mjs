/**
 * Minimal React hook runtime for tests that exercise client components without
 * a browser. It implements only the hooks the components under test use, with
 * real dependency comparison so effects re-run exactly when React would.
 *
 * State updates schedule a microtask re-render, mirroring React's batched
 * render without needing react-dom. Tests drive timers and globals themselves.
 */
function sameDeps(previous, next) {
  if (previous === undefined || next === undefined) return false;
  if (previous.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) if (!Object.is(previous[i], next[i])) return false;
  return true;
}

export function createHookRuntime() {
  const slots = [];
  const committedEffects = new Map();
  const updates = [];
  let cursor = 0;
  let currentEffects = new Map();
  let scheduled = false;
  let unmounted = false;
  let renderFn = null;
  let lastTree = null;

  const scheduleRender = () => {
    if (scheduled || unmounted || renderFn === null) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!unmounted && renderFn !== null) renderFn();
    });
  };

  const react = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(9) };
    },
    useState(initial) {
      const index = cursor++;
      let slot = slots[index];
      if (slot === undefined) {
        slot = { kind: 'state', value: typeof initial === 'function' ? initial() : initial };
        slot.set = (next) => {
          if (unmounted) return;
          const previous = slot.value;
          const value = typeof next === 'function' ? next(previous) : next;
          if (Object.is(previous, value)) return;
          slot.value = value;
          updates.push({ index, previous, next: value });
          scheduleRender();
        };
        slots[index] = slot;
      }
      if (slot.kind !== 'state') throw new Error(`hook order changed at slot ${index}`);
      return [slot.value, slot.set];
    },
    useRef(initial) {
      const index = cursor++;
      let slot = slots[index];
      if (slot === undefined) {
        slot = { kind: 'ref', current: initial };
        slots[index] = slot;
      }
      if (slot.kind !== 'ref') throw new Error(`hook order changed at slot ${index}`);
      return slot;
    },
    useCallback(fn, deps) {
      const index = cursor++;
      const previous = slots[index];
      if (previous && previous.kind === 'callback' && sameDeps(previous.deps, deps)) return previous.fn;
      const slot = { kind: 'callback', fn, deps };
      slots[index] = slot;
      return fn;
    },
    useMemo(factory, deps) {
      const index = cursor++;
      const previous = slots[index];
      if (previous && previous.kind === 'memo' && sameDeps(previous.deps, deps)) return previous.value;
      const slot = { kind: 'memo', value: factory(), deps };
      slots[index] = slot;
      return slot.value;
    },
    useEffect(fn, deps) {
      currentEffects.set(cursor++, { fn, deps });
    },
    useLayoutEffect(fn, deps) {
      currentEffects.set(cursor++, { fn, deps });
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      cursor++;
      return getSnapshot();
    },
    forwardRef(render) {
      return render;
    },
    useId() {
      return `test-id-${cursor++}`;
    },
    useImperativeHandle() {
      cursor++;
    },
  };

  function commitEffects() {
    for (const [index, effect] of currentEffects) {
      const previous = committedEffects.get(index);
      if (previous && sameDeps(previous.deps, effect.deps)) continue;
      if (previous && typeof previous.cleanup === 'function') previous.cleanup();
      const cleanup = effect.fn();
      effect.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
      committedEffects.set(index, effect);
    }
    for (const [index, previous] of [...committedEffects]) {
      if (currentEffects.has(index)) continue;
      if (typeof previous.cleanup === 'function') previous.cleanup();
      committedEffects.delete(index);
    }
  }

  return {
    react,
    updates,
    mount(Component, props) {
      if (renderFn !== null) throw new Error('runtime already mounted');
      renderFn = () => {
        cursor = 0;
        currentEffects = new Map();
        lastTree = Component(props);
        commitEffects();
        return lastTree;
      };
      return renderFn();
    },
    rerender() {
      if (unmounted || renderFn === null) return lastTree;
      return renderFn();
    },
    tree() {
      return lastTree;
    },
    state(index) {
      return slots[index];
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      for (const effect of committedEffects.values()) {
        if (typeof effect.cleanup === 'function') {
          try { effect.cleanup(); } catch {}
        }
      }
      committedEffects.clear();
    },
  };
}

export function findElement(node, predicate) {
  if (!node || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (predicate(node)) return node;
  if (node.children !== undefined) {
    const found = findElement(node.children, predicate);
    if (found !== undefined) return found;
  }
  if (node.props?.children !== undefined) return findElement(node.props.children, predicate);
  return undefined;
}

export async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}
