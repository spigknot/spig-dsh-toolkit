import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';

import { clearOutlineCache, formatOutline, getFileOutline, parseOutline } from '../src/components/operations/outliners.js';
import { executeReadSlices } from '../src/components/operations/read-slices.js';
import { executeBatchSearch } from '../src/components/operations/batch-search.js';
import { AgentTools, COMPACT_EFFICIENCY_RULES } from '../src/components/operations/agent-tools.js';

function makeTempDir(t) {
	const dir = mkdtempSync(join(tmpdir(), 'spig-ops-tools-'));
	t.after(() => {
		clearOutlineCache();
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

test('outliners: parses JS/TS, Python, Rust, Markdown and invalidates LRU cache on edit', (t) => {
	const dir = makeTempDir(t);
	const jsFile = join(dir, 'app.ts');
	writeFileSync(jsFile, [
		'export class Engine {', 
		'  async start(port: number) {', 
		'    return port;', 
		'  }', 
		'}', 
		'export function helper(x: number) {', 
		'  return x + 1;', 
		'}',
	].join('\n'), 'utf8');

	const entry = getFileOutline(jsFile);
	assert.equal(entry.language, 'ts');
	assert.deepEqual(entry.symbols.map((s) => `${s.kind}:${s.parent ? `${s.parent}.` : ''}${s.name}:L${s.startLine}-${s.endLine}`), [
		'class:Engine:L1-5',
		'method:Engine.start:L2-4',
		'fn:helper:L6-8',
	]);

	const skel = formatOutline('app.ts', entry, { mode: 'skeleton' });
	assert.match(skel, /L2-4: async start\(port: number\)/);

	// Edit file -> cache must invalidate
	writeFileSync(jsFile, 'export function renamed() { return 1; }\n', 'utf8');
	const updated = getFileOutline(jsFile);
	assert.deepEqual(updated.symbols.map((s) => s.name), ['renamed']);

	// Python & Markdown
	const py = parseOutline('class A:\n    def run(self):\n        return 1\n\ndef top():\n    pass\n', 'mod.py');
	assert.deepEqual(py.map((s) => `${s.kind}:${s.parent ? `${s.parent}.` : ''}${s.name}`), ['class:A', 'fn:A.run', 'fn:top']);
	const md = parseOutline('# Title\nintro\n## Sub\nbody\n', 'README.md');
	assert.deepEqual(md.map((s) => `${s.kind}:${s.name}:L${s.startLine}-${s.endLine}`), ['h1:Title:L1-4', 'h2:Sub:L3-4']);
});

test('read-slices: fetches symbols, lineRanges, slices and blocks outside/sensitive paths', (t) => {
	const dir = makeTempDir(t);
	mkdirSync(join(dir, 'src'), { recursive: true });
	writeFileSync(join(dir, 'src', 'math.js'), [
		'export class Calc {', 
		'  add(a, b) {', 
		'    return a + b;', 
		'  }', 
		'}', 
		'export function mul(a, b) {', 
		'  return a * b;', 
		'}',
	].join('\n'), 'utf8');
	writeFileSync(join(dir, '.env'), 'SECRET=123\n', 'utf8');

	const out = executeReadSlices({
		symbols: ['src/math.js::Calc.add,mul'],
		lineRanges: ['src/math.js:1-2'],
		slices: [{ file_path: '.env', offset: 1, limit: 10 }],
	}, dir);

	assert.match(out, /=== src\/math\.js::Calc\.add \(L2-4\) ===/);
	assert.match(out, /return a \+ b;/);
	assert.match(out, /=== src\/math\.js::mul \(L6-8\) ===/);
	assert.match(out, /=== \.env ===\n\[error: file not found, outside workspace, or restricted\]/);
});

test('batch-search: runs symbol (def-first + enclosing), related, fuzzy, glob, and hardened git', (t) => {
	const dir = makeTempDir(t);
	mkdirSync(join(dir, 'src'), { recursive: true });
	mkdirSync(join(dir, 'test'), { recursive: true });
	writeFileSync(join(dir, 'src', 'core.js'), 'export function computeScore(n) {\n  return n * 2;\n}\n', 'utf8');
	writeFileSync(join(dir, 'src', 'caller.js'), 'import { computeScore } from "./core.js";\nexport function run() {\n  return computeScore(5);\n}\n', 'utf8');
	writeFileSync(join(dir, 'test', 'core.test.mjs'), 'import { computeScore } from "../src/core.js";\ncomputeScore(1);\n', 'utf8');

	const out = executeBatchSearch({
		queries: [
			{ type: 'symbol', pattern: 'computeScore', enclosing: true },
			{ type: 'related', path: 'src/core.js' },
			{ type: 'fuzzy', pattern: 'core test' },
			{ type: 'git', pattern: 'push origin main' },
			{ type: 'git', pattern: 'diff --output=evil.txt' },
			{ type: 'git', pattern: 'diff --output evil.txt' },
			{ type: 'git', pattern: 'branch -D main' },
			{ type: 'git', pattern: 'branch evil-new-branch' },
		],
	}, dir);

	// Def-first: src/core.js:1 appears before src/caller.js:3 and test/core.test.mjs
	const defIdx = out.indexOf('src/core.js:1');
	const callIdx = out.indexOf('src/caller.js:3');
	assert.ok(defIdx > 0 && callIdx > defIdx, 'definition should rank before call site');
	assert.match(out, /\[in fn run L2-4\]/);
	assert.match(out, /importers: .*src\/caller\.js/);
	assert.match(out, /tests: test\/core\.test\.mjs/);
	assert.match(out, /test\/core\.test\.mjs/);
	assert.match(out, /\[rejected: only read-only git subcommands allowed/);
	assert.match(out, /\[rejected: forbidden git flag\]/);
	assert.match(out, /#6 \[git\] diff --output evil\.txt ===\n\[rejected: forbidden git flag\]/);
	assert.match(out, /#7 \[git\] branch -D main ===\n\[rejected: forbidden git flag\]/);
	assert.match(out, /#8 \[git\] branch evil-new-branch ===\n\[rejected: git branch only allows read-only listing\]/);

	// Also reject --no-index, --exec with space, -o attached, and branch -f
	const extra = executeBatchSearch({
		queries: [
			{ type: 'git', pattern: 'diff --no-index a.txt b.txt' },
			{ type: 'git', pattern: 'log --exec evil' },
			{ type: 'git', pattern: 'diff -oevil.txt' },
			{ type: 'git', pattern: 'branch -f main' },
		],
	}, dir);
	assert.equal((extra.match(/\[rejected: forbidden git flag\]/g) ?? []).length, 4);
});

test('AgentTools: registers readonly tools + systemPrompt section on profile change and cleans up', async (t) => {
	const dir = makeTempDir(t);
	const prefsPath = join(dir, 'operations-agent-tools.json');
	const host = new Context();
	const registeredTools = new Map();
	const registeredSections = new Map();

	host.reflect.provide('tools', {
		register(def) {
			registeredTools.set(def.name, def);
			return () => registeredTools.delete(def.name);
		},
	});
	host.reflect.provide('systemPrompt', {
		section(sec) {
			registeredSections.set(sec.name, sec);
			return () => registeredSections.delete(sec.name);
		},
	});

	const agentTools = new AgentTools(host, prefsPath);
	await new Promise(setImmediate);
	assert.equal(agentTools.status().profile, 'off');
	assert.equal(registeredTools.size, 0);
	assert.equal(registeredSections.size, 0);

	await agentTools.setConfig({ profile: 'readonly', snapshot: true });
	assert.deepEqual([...registeredTools.keys()].sort(), ['batch_search', 'quick_outline', 'read_slices']);
	const sampleArgs = {
		quick_outline: { paths: ['a.js'] },
		read_slices: {},
		batch_search: { queries: [{ pattern: 'foo' }] },
	};
	for (const def of registeredTools.values()) {
		assert.equal(def.isConcurrencySafe(sampleArgs[def.name]), true);
		assert.equal(def.deferLoading, undefined);
	}
	assert.equal(registeredSections.get('spig-ops-efficiency')?.text, COMPACT_EFFICIENCY_RULES);
	assert.equal(agentTools.snapshotEnabled(), true);

	await agentTools.setConfig({ profile: 'off', snapshot: false });
	assert.equal(registeredTools.size, 0);
	assert.equal(registeredSections.size, 0);

	agentTools.close();
});
