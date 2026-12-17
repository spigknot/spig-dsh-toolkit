import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Context } from '@deepseek-ai/cordis';

import { DEFAULT_COMPONENTS } from '../src/components/index.js';
import { mobileComponent } from '../src/components/mobile.js';
import { createComponentRegistry } from '../src/core/registry.js';
import { ComponentStateStore } from '../src/core/state-store.js';
import { ToolkitComponentManager } from '../src/core/lifecycle.js';
import { registerToolkitRpc } from '../src/core/rpc.js';

const ROOT = process.cwd();

function listJsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const MOBILE_FILES = [
  join(ROOT, 'src', 'components', 'mobile.js'),
  ...listJsFiles(join(ROOT, 'src', 'components', 'mobile')),
  join(ROOT, 'src', 'client', 'mobile-client.js'),
  ...listJsFiles(join(ROOT, 'src', 'client', 'mobile')),
];

describe('Mobile component — self-sufficiency & modularity', () => {
  it('has zero imports or references to any sibling toolkit component', () => {
    const forbidden = [
      'subscriptions',
      'thinking-provider',
      'session-search',
      'general-configs',
      'subagent-selection',
      'archive-manager',
      'compaction-selector',
      'trash-registry',
      'spig-general',
      'spig-archive',
      'spig-search',
      'spig-subagent',
      'spig-compaction',
    ];
    for (const file of MOBILE_FILES) {
      const src = readFileSync(file, 'utf8');
      for (const token of forbidden) {
        assert.equal(
          src.includes(token),
          false,
          `${file} must not reference sibling component token "${token}"`,
        );
      }
    }
  });

  it('is never imported or referenced by any of the other 7 components', () => {
    const siblingFiles = [
      ...listJsFiles(join(ROOT, 'src', 'components')),
      ...listJsFiles(join(ROOT, 'src', 'client')),
    ].filter((f) => {
      const norm = f.replaceAll('\\', '/');
      if (norm.includes('/mobile/') || norm.endsWith('/mobile.js') || norm.endsWith('/mobile-client.js')) return false;
      if (norm.endsWith('/src/components/index.js') || norm.endsWith('/src/client/toolkit-client.js')) return false;
      return true;
    });
    for (const file of siblingFiles) {
      const src = readFileSync(file, 'utf8');
      assert.equal(/mobile-nav|mobileComponent|createMobileClient|spigToolkit\.mobile/.test(src), false, `${file} must not reference Mobile component`);
    }
  });

  it('delegates deletion to authenticated Fetch without an HTTP prototype patch', () => {
    const runtimeSrc = readFileSync(join(ROOT, 'src', 'components', 'mobile', 'runtime.js'), 'utf8');
    assert.equal(runtimeSrc.includes('requestRejection'), false, 'runtime.js must not call connection.requestRejection');
    assert.match(runtimeSrc, /connection\.fetch\.register/);
  });

  it('enforces Exclusion (b): zero footer gear / quick-settings code or CSS anywhere in Mobile', () => {
    const banned = [
      'quick-settings',
      'quickSettings',
      'quick-menu',
      'quick-pending',
      'quick-pressed',
      'row-pressed',
      'drawer-quick-settings',
      'tablet-quick-settings',
      'DSHA_GEAR_FIT_V1',
      'triggerRow',
    ];
    for (const file of MOBILE_FILES) {
      const src = readFileSync(file, 'utf8');
      for (const token of banned) {
        assert.equal(src.includes(token), false, `${file} must not contain banned gear token "${token}"`);
      }
    }
  });

  it('enforces Exclusion (c): 100% English locales, zero CJK/Cyrillic/Arabic, zero locale.subscribe', () => {
    const localesSrc = readFileSync(join(ROOT, 'src', 'client', 'mobile', 'locales.js'), 'utf8');
    assert.equal(/[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u0400-\u04FF\u0600-\u06FF]/.test(localesSrc), false, 'locales.js must be 100% English');
    for (const file of MOBILE_FILES) {
      const src = readFileSync(file, 'utf8');
      assert.equal(src.includes('locale.subscribe'), false, `${file} must not subscribe to live locale changes`);
    }
  });

  it('wraps 100% of env(safe-area-inset-*) occurrences in var(--dsha-safe-area-inset-*) without double nesting', () => {
    const cssFiles = [
      join(ROOT, 'src', 'client', 'mobile', 'styles-base.js'),
      join(ROOT, 'src', 'client', 'mobile', 'styles-layout.js'),
      join(ROOT, 'src', 'client', 'mobile', 'styles-compat.js'),
      join(ROOT, 'src', 'client', 'mobile', 'styles-misc.js'),
      join(ROOT, 'src', 'client', 'mobile', 'components.js'),
    ];
    let totalWrapped = 0;
    for (const file of cssFiles) {
      const src = readFileSync(file, 'utf8');
      assert.equal(/var\(--dsha-safe-area-inset-[^)]*var\(--dsha-safe-area-inset-/.test(src), false, `${file} has double-nested safe-area var`);
      const re = /env\(safe-area-inset-(top|right|bottom|left)(?:,\s*0px)?\)/g;
      let m;
      while ((m = re.exec(src)) !== null) {
        const prefix = src.slice(Math.max(0, m.index - 45), m.index);
        const expected = `var(--dsha-safe-area-inset-${m[1]}, `;
        assert.ok(prefix.endsWith(expected), `${file}: bare env(safe-area-inset-${m[1]}) at offset ${m.index}`);
        totalWrapped++;
      }
    }
    assert.ok(totalWrapped >= 18, `expected at least 18 wrapped safe-area rules, found ${totalWrapped}`);
  });

  it('keeps every new source file strictly under 200 KB and LF-only', () => {
    for (const file of MOBILE_FILES) {
      const size = statSync(file).size;
      assert.ok(size < 200 * 1024, `${file} exceeds 200 KB (${size} bytes)`);
      const raw = readFileSync(file, 'utf8');
      assert.equal(raw.includes('\r'), false, `${file} must use LF line endings`);
    }
  });

  it('supports surgical plug-and-play: toolkit boots without Mobile, and Mobile boots completely alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spig-mobile-plug-'));
    try {
      const withoutRegistry = createComponentRegistry(DEFAULT_COMPONENTS.filter((c) => c.id !== 'mobile'));
      assert.equal(withoutRegistry.has('mobile'), false);
      assert.equal(withoutRegistry.list().length, DEFAULT_COMPONENTS.length - 1);
      const ctx1 = new Context();
      const store1 = new ComponentStateStore({
        filePath: join(dir, 'without.json'),
        defaults: Object.fromEntries(withoutRegistry.list().map((c) => [c.id, false])),
      });
      const mgr1 = new ToolkitComponentManager(ctx1, {}, { registry: withoutRegistry, store: store1, logger: {} });
      registerToolkitRpc(ctx1, mgr1);
      await mgr1.mountEnabled();
      assert.equal(mgr1.status().components.length, DEFAULT_COMPONENTS.length - 1);
      await mgr1.disposeAll();

      const aloneRegistry = createComponentRegistry([mobileComponent]);
      const ctx2 = new Context();
      // Confirmed-empty inventory: Mobile is exclusive (legacy dsh-web-mobile),
      // so it mounts only on a confirmed inventory.
      ctx2.reflect.provide('pluginManager', { listPlugins: async () => [] });
      const store2 = new ComponentStateStore({
        filePath: join(dir, 'alone.json'),
        defaults: aloneRegistry.defaults(),
      });
      const mgr2 = new ToolkitComponentManager(ctx2, {}, { registry: aloneRegistry, store: store2, logger: {} });
      registerToolkitRpc(ctx2, mgr2);
      await mgr2.mountEnabled();
      await new Promise((r) => setImmediate(r));
      assert.equal(mgr2.statusOf('mobile').state, 'active');
      await mgr2.setEnabled('mobile', false);
      assert.equal(mgr2.statusOf('mobile').state, 'disabled');
      await mgr2.setEnabled('mobile', true);
      assert.equal(mgr2.statusOf('mobile').state, 'active');
      await mgr2.disposeAll();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
