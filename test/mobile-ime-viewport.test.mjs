import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = name => readFileSync(new URL(`../src/client/mobile/${name}.js`, import.meta.url), 'utf8');
const sheet = name => vm.runInNewContext(source(`styles-${name}`) + `\nMOBILE_STYLE_${name.toUpperCase()}`);

test('Mobile: visible height does not cascade through chat or override the initial fallback', () => {
  const css = vm.runInNewContext(source('styles-base') + '\n typeof MOBILE_STYLE_PROPERTIES === "string" ? MOBILE_STYLE_PROPERTIES : ""');
  assert.match(css, /@property --dsha-mobile-visible-vh\s*\{\s*syntax: "\*";\s*inherits: false;\s*}/);
  assert.doesNotMatch(css, /@media|initial-value/);
});

test('Mobile: the frame tracks keyboard resize and replacement without inheriting height', () => {
  const key = '--dsha-mobile-visible-vh';
  function element() {
    const props = new Map();
    return { style: { getPropertyValue: k => props.get(k) ?? '', setProperty: (k, v) => props.set(k, v), removeProperty: k => props.delete(k) } };
  }
  let frame = element();
  const root = element();
  const window = new EventTarget();
  Object.assign(window, { innerHeight: 840, innerWidth: 428 });
  const queue = [];
  const flush = () => { while (queue.length) queue.shift()(); };
  const stop = vm.runInNewContext(source('effects-shell') + '\nsyncStableViewportHeight()', {
    document: { documentElement: root, dispatchEvent() {} }, window, CustomEvent, VISIBLE_BAND_EVENT: 'visible-band',
    getFrame: () => frame, requestAnimationFrame: fn => queue.push(fn), cancelAnimationFrame() {},
  });
  flush();
  assert.equal(frame.style.getPropertyValue(key), '840px');
  window.innerHeight = 468;
  window.dispatchEvent(new Event('resize'));
  flush();
  assert.equal(frame.style.getPropertyValue(key), '468px');
  assert.equal(root.style.getPropertyValue('--dsh-web-mobile-vh'), '840px');
  const previous = frame;
  frame = element();
  window.dispatchEvent(new Event('resize'));
  flush();
  assert.equal(previous.style.getPropertyValue(key), '');
  assert.equal(frame.style.getPropertyValue(key), '468px');
  window.innerHeight = 840;
  window.dispatchEvent(new Event('resize'));
  flush();
  assert.equal(frame.style.getPropertyValue(key), '840px');
  stop();
  assert.equal(frame.style.getPropertyValue(key), '');
  assert.equal(root.style.getPropertyValue(key), '');
});

test('Mobile: the exposed canvas uses the body theme, not the white html fallback', () => {
  const layout = sheet('layout').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(layout, /html\s*,\s*body\s*\{[^}]*background\s*:/);
  assert.match(layout, /}\s*body\s*\{\s*background:\s*var\(--dsw-alias-bg-base, #fff\) !important;/);
  assert.match(layout, /html\s*,\s*body\s*\{\s*height: 100% !important;/);
});
