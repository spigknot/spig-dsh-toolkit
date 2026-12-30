import test from 'node:test';
import { execFileSync } from 'node:child_process';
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

test('batch-search: globs and include filters', (t) => {
	const dir = makeTempDir(t);
	for (const path of ['root.js', 'src/a.js', 'src/deep/b.js', 'src/deep/c.mjs', 'src/deep/(x)+[y].js', 'docs/d.md']) {
		mkdirSync(join(dir, path, '..'), { recursive: true });
		writeFileSync(join(dir, path), 'needle\n', 'utf8');
	}
	const ask = (query) => executeBatchSearch({ queries: [query] }, dir).split('\n').slice(1).map((l) => l.replace(/:1: needle$/, '')).sort();
	for (const [pattern, expected, path] of [
		['*.js', ['root.js', 'src/a.js', 'src/deep/(x)+[y].js', 'src/deep/b.js']],
		['**/*.js', ['root.js', 'src/a.js', 'src/deep/(x)+[y].js', 'src/deep/b.js']],
		['src/**/*.js', ['src/a.js', 'src/deep/(x)+[y].js', 'src/deep/b.js']],
		['src/*.js', ['src/a.js']], ['src\\*.js', ['src/a.js']], ['src/**', ['src/a.js', 'src/deep/(x)+[y].js', 'src/deep/b.js', 'src/deep/c.mjs']],
		['?.js', ['src/a.js', 'src/deep/b.js']], ['*.{mjs,md}', ['docs/d.md', 'src/deep/c.mjs']], ['(x)+[y].*', ['src/deep/(x)+[y].js']],
		['deep/*.js', ['src/deep/(x)+[y].js', 'src/deep/b.js'], 'src'],
	]) {
		assert.deepEqual(ask({ type: 'glob', pattern, path }), expected, `glob ${pattern}`);
		assert.deepEqual(ask({ type: 'text', pattern: 'needle', include: pattern, path }), expected, `include ${pattern}`);
	}
	assert.deepEqual(ask({ type: 'glob', pattern: '*.py' }), ['(no matching files)']);
	assert.deepEqual(ask({ type: 'glob', pattern: 'DEEP/b' }), ['src/deep/b.js'], 'without wildcards it is a substring');
});

test('batch-search: a pattern with many stars stays fast', (t) => {
	const dir = makeTempDir(t);
	writeFileSync(join(dir, `${'a'.repeat(120)}.txt`), 'x', 'utf8');
	const started = performance.now();
	for (const pattern of [`${'*'.repeat(30)}Z`, `${'*a'.repeat(30)}Z`, `${'**/'.repeat(30)}Z`, `${'{a,b}'.repeat(12)}*Z`]) {
		const out = executeBatchSearch({ queries: [{ type: 'glob', pattern }, { type: 'text', pattern: 'x', include: pattern }] }, dir);
		assert.match(out, /\(no matching files\)[\s\S]*\(no matches\)/);
	}
	assert.ok(performance.now() - started < 2000);
	assert.match(executeBatchSearch({ queries: [{ type: 'glob', pattern: `${'*a'.repeat(30)}*.txt` }] }, dir), /aaa\.txt/);
});

test('batch-search: git queries never print restricted files', (t) => {
	const dir = makeTempDir(t);
	const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, env: { ...process.env, GIT_CONFIG_COUNT: '0' }, stdio: 'pipe' });
	git('init', '-q');
	const commit = (value) => {
		writeFileSync(join(dir, '.env'), `TOKEN=${value}\n`, 'utf8');
		writeFileSync(join(dir, 'app.js'), `const v = '${value}-public';\n`, 'utf8');
		git('add', '-A', '-f'); git('commit', '-q', '-m', `set ${value}`);
	};
	commit('one'); commit('two');
	writeFileSync(join(dir, '.env'), 'TOKEN=three\n', 'utf8');
	const ask = (pattern) => executeBatchSearch({ queries: [{ type: 'git', pattern }] }, dir);
	for (const pattern of ['show HEAD:.env', 'show HEAD:./.env']) assert.match(ask(pattern), /\[rejected: restricted file\]/);
	for (const pattern of ['log -p', 'log -p --graph', 'show HEAD', 'diff', 'diff HEAD~1 HEAD', 'diff --no-prefix HEAD~1 HEAD']) {
		const out = ask(pattern);
		assert.doesNotMatch(out, /TOKEN=/, pattern);
		assert.match(out, /\[patch of a restricted file omitted\]/, pattern);
	}
	const blob = (path) => git('rev-parse', `HEAD:${path}`).toString().trim();
	for (const pattern of ['show :0:.env', 'show ":0:.env"', `show ${blob('.env')}`, `show ${blob('.env').slice(0, 10)}^{blob}`, `diff ${blob('.env')} ${blob('app.js')}`, `diff ${blob('.env')}..${blob('app.js')}`])
		assert.match(ask(pattern), /\[rejected: /, pattern);
	for (const pattern of ['diff --color=always', 'log -p --color', 'log -p --graph --color=always', 'diff --color-words', 'diff --word-diff=color', 'diff --line-prefix=ZZ', 'log -p --line-pref=diff', 'diff --src-prefix=x --dst-prefix=y', 'diff --color=always -- .env'])
		assert.doesNotMatch(ask(pattern), /TOKEN|three/, pattern);
	for (const pattern of ['diff --outp=leak.txt', 'diff --ext-d', 'log -p --textc', 'diff --no-ind a b']) assert.match(ask(pattern), /\[rejected: forbidden git flag\]/, pattern);
	assert.match(ask('diff --text HEAD~1 HEAD -- app.js'), /two-public/);
	const log = ask('log -p');
	assert.ok(['set one', 'set two', 'one-public', 'two-public'].every((text) => log.includes(text)), 'the rest of the history stays');
	assert.match(ask('show HEAD:app.js'), /two-public/);

	git('config', 'diff.external', 'node -e "console.log(12345)"');
	git('config', 'diff.x.textconv', 'node -e "console.log(12345)"');
	writeFileSync(join(dir, '.gitattributes'), '*.js diff=x\n', 'utf8');
	writeFileSync(join(dir, 'app.js'), 'changed\n', 'utf8');
	for (const pattern of ['diff', 'log -p', 'show HEAD', 'diff --stat']) assert.doesNotMatch(ask(pattern), /12345|git error/, `${pattern} runs no configured program`);
	for (const pattern of ['status --short', 'branch', 'rev-parse HEAD', 'ls-files']) assert.doesNotMatch(ask(pattern), /git error/);
});

test('batch-search: definitions found late still come first, and skipped files are named', (t) => {
	const dir = makeTempDir(t);
	writeFileSync(join(dir, 'a.js'), Array.from({ length: 200 }, () => 'foo();').join('\n'), 'utf8');
	writeFileSync(join(dir, 'z.js'), 'function foo() {}\n', 'utf8');
	const symbol = executeBatchSearch({ queries: [{ type: 'symbol', pattern: 'foo' }] }, dir).split('\n');
	assert.equal(symbol[1], 'z.js:1: function foo() {}');
	assert.equal(symbol.at(-1), '[... 161 more matches omitted]');

	writeFileSync(join(dir, 'big.js'), `${'// filler\n'.repeat(60_000)}const hidden = 1;\n`, 'utf8');
	writeFileSync(join(dir, '.env'), 'hidden=secret\n', 'utf8');
	const missed = executeBatchSearch({ queries: [{ type: 'text', pattern: 'hidden' }] }, dir);
	assert.match(missed, /\[partial coverage: 1 file\(s\) over 512 KiB not searched: big\.js; .*\]\n\(no matches in the files searched\)/);
	assert.match(executeBatchSearch({ queries: [{ type: 'text', pattern: 'hidden', path: 'big.js' }] }, dir), /big\.js:60001: const hidden = 1;/);
	assert.doesNotMatch(executeBatchSearch({ queries: [{ type: 'text', pattern: 'hidden', include: 'z.js' }] }, dir), /partial/);
	for (const path of ['.env', 'gone', '..']) {
		const out = executeBatchSearch({ queries: [{ type: 'text', pattern: 'hidden', path }, { type: 'glob', pattern: '*', path }] }, dir);
		assert.equal(out.match(/\[path not found, outside workspace, or restricted: /g).length, 2, path);
		assert.doesNotMatch(out, /secret/);
	}
});

test('read-slices: a large file is read by lines and says why its symbols are not', (t) => {
	const dir = makeTempDir(t);
	writeFileSync(join(dir, 'big.js'), `${'// filler\n'.repeat(120_000)}function late() {}\n`, 'utf8');
	writeFileSync(join(dir, 'huge.txt'), Buffer.alloc(8 * 1024 * 1024 + 1, 97));
	const out = executeReadSlices({ lineRanges: ['big.js:120001', 'huge.txt:1', 'gone.js:1'], symbols: ['big.js::late'] }, dir);
	assert.match(out, /120001: function late\(\) \{\}/);
	assert.match(out, /=== huge\.txt ===\n\[error: file too large \(8\.0 MiB, limit 8 MiB\)\]/);
	assert.match(out, /=== big\.js::late ===\n\[error: file too large to outline \(1\.1 MiB\); use lineRanges\]/);
	assert.match(out, /=== gone\.js ===\n\[error: file not found, outside workspace, or restricted\]/);
});
