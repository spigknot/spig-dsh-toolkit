import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
	computeWaterFillBudgets,
	detectExitZeroAlerts,
	extractTestSummary,
	filterShellOutput,
	HOST_PRUNED,
	stripAnsiAndSpinners,
} from '../src/components/operations/output-filter.js';
import { hydrateErrorContext } from '../src/components/operations/error-hydrate.js';
import { clearPathSuggestCache, suggestPaths } from '../src/components/operations/path-suggest.js';
import { detectWhitespaceMismatchHint, findClosestRegionSnippet } from '../src/components/operations/edit-hints.js';
import { enrichPostExecute, readShellStatus, resetPostExecuteState } from '../src/components/operations/post-execute.js';
import { executeBatchSearch } from '../src/components/operations/batch-search.js';
import { executeReadSlices } from '../src/components/operations/read-slices.js';

test('output-filter: strips ANSI/spinners, folds green phases, surfaces exit-0 alerts, and keeps failures whole', () => {
	assert.equal(stripAnsiAndSpinners('\x1b[32mspinner 1\rspinner 2\rDone\x1b[0m\nnext'), 'Done\nnext');
	assert.deepEqual(computeWaterFillBudgets([100, 200, 10_000], 2000), [100, 200, 1700]);
	assert.deepEqual(computeWaterFillBudgets([100, 2000, 2000], 400, 256), [100, 256, 256]);
	assert.deepEqual(computeWaterFillBudgets([1000, 1000, 1000], 0, 256), [0, 0, 0]);

	const green = [
		'Running suite...',
		...Array.from({ length: 20 }, (_, i) => `✔ test case ${i + 1} (1ms)`),
		'tests 0',
		'2 skipped',
	].join('\n');
	const filtered = filterShellOutput(green, { isError: false, exitCode: 0 });
	assert.match(filtered, /WARNING: 0 tests ran!/);
	assert.match(filtered, /Notice: 2 skipped/);
	assert.match(filtered, /passing\/progress lines folded/);

	const bigFail = Array.from({ length: 400 }, (_, i) => `error line ${i + 1}: ${'x'.repeat(60)}`).join('\n');
	const whole = filterShellOutput(bigFail, { isError: true, exitCode: 137 });
	assert.ok(whole.startsWith(bigFail), 'nothing is dropped before the DSH spill policy saves a copy');
	assert.match(whole, /OOM/);
	const jsonFail = Array.from({ length: 200 }, (_, i) => JSON.stringify({ level: 30, msg: `step ${i}` })).join('\n');
	assert.equal(filterShellOutput(jsonFail, { isError: true, exitCode: 1 }), jsonFail);

	const pruned = `foo\n${HOST_PRUNED}\nbar`;
	assert.equal(filterShellOutput(pruned, { isError: false, exitCode: 0 }), pruned);
});

test('zero-test alert and test summary read the runner, not any text that mentions tests', () => {
	const zero = 'WARNING: 0 tests ran!';
	for (const [text, expected] of [
		['collected 0 items', true], ['ℹ tests 0\nℹ pass 0', true], ['No test files found, exiting with code 0', true],
		['Ran 0 tests in 0.000s', true], ['  0 passing (2ms)', true],
		['tests 0 failed', false], ['42 tests, 0 failed', false], ['ℹ tests 224\nℹ pass 224\nℹ fail 0', false],
		['alert "WARNING: 0 tests ran!"', false], ['collected 0 items\n10 passed in 0.2s', false], ['10 passed', false],
	]) assert.equal(detectExitZeroAlerts(text).includes(zero), expected, text);

	for (const [text, expected] of [
		['✔ a\nℹ tests 3\nℹ pass 2\nℹ fail 0\nℹ skipped 1\n', 'tests 3, pass 2, fail 0, skipped 1'],
		['===== 12 passed, 1 skipped in 0.31s =====', '12 passed, 1 skipped in 0.31s'],
		['Tests:       1 failed, 41 passed, 42 total', 'Tests:       1 failed, 41 passed, 42 total'],
		['collected 0 items', 'collected 0 items'], ['Build ok', null], ['', null],
	]) assert.equal(extractTestSummary(text), expected);
});

test('output scans stay fast on large odd output', () => {
	const started = performance.now();
	for (const text of ['\n'.repeat(200_000), '- \n'.repeat(100_000), '1'.repeat(200_000), 'tests '.repeat(50_000), '[exit code: 1]\n'.repeat(20_000), '\r'.repeat(200_000)]) {
		detectExitZeroAlerts(text); extractTestSummary(text); readShellStatus(text); filterShellOutput(text, { isError: true }); filterShellOutput(text);
	}
	assert.ok(performance.now() - started < 3000);
});

test('shell status comes from the last line only', () => {
	for (const [text, isError, failed, exitCode] of [
		['done', false, false, 0],
		['boom\n[exit code: 3]', false, true, 3],
		['[exit code: 0]\nboom\n[exit code: 1]', false, true, 1],
		['yesterday: [exit code: 1]\nall good', false, false, 0],
		['[exit code: 1]\nall good', false, false, 0],
		['x\n[timed out after 5000ms]', false, true, null],
		['x\n[killed by signal: SIGTERM]', false, true, null],
		['spawn failed', true, true, null],
	]) assert.deepEqual(readShellStatus(text, isError), { failed, exitCode }, text);
});

test('post-execute never drops shell output and raises test alerts only for checks', () => {
	const run = (command, text) => enrichPostExecute({ get: () => undefined }, { name: 'pwsh', arguments: { command }, agent: { id: 's' } },
		{ isError: false, content: [{ type: 'text', text }] }, { kind: 'accept' }).content?.[0].text ?? text;
	const log = Array.from({ length: 301 }, (_, i) => (i === 150 ? 'migration 0042 rejected: column owner_id missing' : `[worker] request ${i} got 503 upstream unavailable`)).join('\n');
	const failed = `${log}\n[output truncated; full output: C:/tmp/out.log]\n${log}\n[exit code: 1]`;
	assert.equal(run('node migrate.js', failed), failed);
	const echoed = `history: [exit code: 1]\n${log}`;
	assert.equal(run('node report.js', echoed), echoed, 'a success that prints a marker stays a success');
	assert.equal(run('Get-Content notes.md', 'collected 0 items'), 'collected 0 items');
	assert.equal(run('git commit -m "fix build and tests"', 'collected 0 items'), 'collected 0 items');
	assert.match(run('node migrate.js', 'error: first cause\rretrying\r\n[exit code: 1]'), /first cause/, 'an overwritten line may be the cause');
	assert.match(run('python -m pytest', 'collected 0 items'), /^WARNING: 0 tests ran!/);
});

test('error-hydrate: extracts ±2 lines inside cwd, skips code frames and blocks sensitive/outside paths', () => {
	const dir = mkdtempSync(join(tmpdir(), 'spig-ops-hydrate-'));
	try {
		mkdirSync(join(dir, 'src'), { recursive: true });
		writeFileSync(join(dir, 'src', 'app.ts'), ['const a = 1;', 'const b = 2;', 'const c: number = "oops";', 'const d = 4;', 'export { a, b, c, d };'].join('\n'));
		writeFileSync(join(dir, '.env'), 'SECRET=123\nBAD=456\n');

		const out = 'src/app.ts(3,7): error TS2322: Type string is not assignable to type number.\n.env:1:1: error secret';
		const hydrated = hydrateErrorContext(out, dir);
		assert.ok(hydrated);
		assert.match(hydrated, /--- src\/app\.ts:3 ---/);
		assert.match(hydrated, />\s+3 \| const c: number = "oops";/);
		assert.doesNotMatch(hydrated, /SECRET=123/);

		// Already has code frame -> skipped
		assert.equal(hydrateErrorContext('> 3 | const c = 1;\nsrc/app.ts:3:1: error', dir), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('path-suggest: suggests closest workspace paths on ENOENT and stays inside cwd', () => {
	const dir = mkdtempSync(join(tmpdir(), 'spig-ops-suggest-'));
	try {
		clearPathSuggestCache();
		mkdirSync(join(dir, 'src', 'utils'), { recursive: true });
		writeFileSync(join(dir, 'src', 'utils', 'formatter.js'), 'export const f = 1;');
		writeFileSync(join(dir, 'src', 'utils', 'parser.js'), 'export const p = 1;');

		const hits = suggestPaths('src/utils/formater.js', dir);
		assert.ok(hits.includes('src/utils/formatter.js'));
		assert.deepEqual(suggestPaths('../outside.js', dir), []);
	} finally {
		clearPathSuggestCache();
		rmSync(dir, { recursive: true, force: true });
	}
});

test('edit-hints: detects tabs/spaces drift and finds closest region snippet', () => {
	const file = 'function hello() {\n\tconst x = 1;\n\treturn x + 2;\n}\n';
	const wsHint = detectWhitespaceMismatchHint(file, '  const x = 1;\n  return x + 2;');
	assert.match(wsHint ?? '', /tabs/i);

	const region = findClosestRegionSnippet(file, 'const x = 1;\nreturn x + 999;');
	assert.match(region ?? '', /Closest region/);
	assert.match(region ?? '', /return x \+ 2;/);
});

test('enrichPostExecute: integrates pwsh hydrate, ENOENT suggest, edit hints, and >150k multimodal advisory', () => {
	const dir = mkdtempSync(join(tmpdir(), 'spig-ops-post-'));
	try {
		clearPathSuggestCache();
		writeFileSync(join(dir, 'sample.js'), 'function calc() {\n\treturn 42;\n}\n');
		const fakeSession = { header: { cwd: dir } };
		const fakeCtx = {
			get(name) {
				if (name === 'sessions') return { get: () => fakeSession };
				if (name === 'tokenMeter') return { contextPressure: () => ({ pressureTokens: 165_000, contextWindow: 200_000 }) };
				return undefined;
			},
		};
		const ac = new AbortController();

		// 1. ENOENT read
		const r1 = enrichPostExecute(
			fakeCtx,
			{ name: 'read', arguments: { file_path: 'sampl.js' }, agent: { id: 's1' }, signal: ac.signal },
			{ isError: true, content: [{ type: 'text', text: 'ENOENT: no such file or directory' }] },
			{ kind: 'accept' },
		);
		assert.match(r1.content[0].text, /did you mean: sample\.js/);

		// 2. edit mismatch
		const r2 = enrichPostExecute(
			fakeCtx,
			{ name: 'edit', arguments: { file_path: 'sample.js', old_string: '  return 42;' }, agent: { id: 's1' }, signal: ac.signal },
			{ isError: true, content: [{ type: 'text', text: 'old_string not found' }] },
			{ kind: 'accept' },
		);
		assert.match(r2.content[0].text, /tabs/i);

		// 3. read_image > 150k advisory
		resetPostExecuteState();
		const r3 = enrichPostExecute(
			fakeCtx,
			{ name: 'read_image', arguments: { file_path: 'a.png' }, agent: { id: 's1' }, signal: ac.signal },
			{ isError: false, content: [{ type: 'text', text: 'ok' }] },
			{ kind: 'accept' },
		);
		assert.equal(r3.additionalContexts.length, 1);
		const advisory = r3.additionalContexts[0];
		assert.equal(advisory.role, 'user');
		assert.equal(typeof advisory.id, 'string');
		assert.ok(advisory.id.length > 0);
		assert.equal(advisory.source?.kind, 'spig-ops');
		assert.notEqual(advisory.source?.kind, 'plugin');
		assert.equal(advisory.source?.form, 'notice');
		assert.match(advisory.source?.summary ?? '', /165k tokens/);
		assert.match(advisory.content[0].text, /165k tokens/);

		// 4. Multimodal advisory throttles repeated read_image in same 50k band
		const r3Dup = enrichPostExecute(
			fakeCtx,
			{ name: 'read_image', arguments: { file_path: 'b.png' }, agent: { id: 's1' }, signal: ac.signal },
			{ isError: false, content: [{ type: 'text', text: 'ok' }] },
			{ kind: 'accept' },
		);
		assert.equal(r3Dup.additionalContexts, undefined);

		// 5. Accept-with-value decisions keep value intact (never replaced by content)
		const rVal = enrichPostExecute(
			fakeCtx,
			{ name: 'pwsh', arguments: { command: 'test' }, agent: { id: 's1' }, signal: ac.signal },
			{ isError: true, content: [{ type: 'text', text: 'src/sample.js:1:1: error boom' }] },
			{ kind: 'accept', value: { custom: true } },
		);
		assert.deepEqual(rVal, { kind: 'accept', value: { custom: true } });
		assert.equal(Object.hasOwn(rVal, 'content'), false);

		// 6. read_slices keeps truncated content of a single huge line
		writeFileSync(join(dir, 'oneliner.txt'), 'a'.repeat(30_000));
		const sliceOut = executeReadSlices({ slices: [{ file_path: 'oneliner.txt', offset: 1, limit: 1 }] }, dir);
		assert.match(sliceOut, /1: a{20,}/);

		// 7. batch_search symbol with regex metacharacters does not throw
		const symOut = executeBatchSearch({ queries: [{ type: 'symbol', pattern: '(' }] }, dir);
		assert.equal(typeof symOut, 'string');

		// 8. CRLF hint uses literal \\r\\n / \\n instead of raw newlines, and Windows/ANSI error hydration works
		const crlfHint = detectWhitespaceMismatchHint('a\r\nb\r\n', 'a\nb');
		assert.equal(crlfHint?.includes('\n'), false);
		assert.match(crlfHint ?? '', /\\r\\n/);
		const absPath = join(dir, 'sample.js');
		const ansiErr = `\x1b[31m${absPath}(2,1): error TS1000: fail\x1b[0m`;
		const rAnsi = enrichPostExecute(
			fakeCtx,
			{ name: 'pwsh', arguments: { command: 'tsc' }, agent: { id: 's1' }, signal: ac.signal },
			{ isError: true, content: [{ type: 'text', text: ansiErr }] },
			{ kind: 'accept' },
		);
		assert.match(rAnsi.content[0].text, /return 42;/);
	} finally {
		resetPostExecuteState();
		clearPathSuggestCache();
		rmSync(dir, { recursive: true, force: true });
	}
});
