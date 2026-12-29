import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
	computeWaterFillBudgets,
	filterShellOutput,
	HOST_PRUNED,
	stripAnsiAndSpinners,
} from '../src/components/operations/output-filter.js';
import { hydrateErrorContext } from '../src/components/operations/error-hydrate.js';
import { clearPathSuggestCache, suggestPaths } from '../src/components/operations/path-suggest.js';
import { detectWhitespaceMismatchHint, findClosestRegionSnippet } from '../src/components/operations/edit-hints.js';
import { enrichPostExecute, resetPostExecuteState } from '../src/components/operations/post-execute.js';
import { executeBatchSearch } from '../src/components/operations/batch-search.js';
import { executeReadSlices } from '../src/components/operations/read-slices.js';

test('output-filter: strips ANSI/spinners, folds green phases, surfaces exit-0 alerts, and head-tails failures', () => {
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
	const sliced = filterShellOutput(bigFail, { isError: true, exitCode: 137, maxBytes: 2000 });
	assert.match(sliced, /error line 1:/);
	assert.match(sliced, /error line 400:/);
	assert.match(sliced, /head 28% \/ tail 72%/);
	assert.match(sliced, /OOM/);

	const pruned = `foo\n${HOST_PRUNED}\nbar`;
	assert.equal(filterShellOutput(pruned, { isError: false, exitCode: 0 }), pruned);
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

		// 6. Single huge line obeys maxBytes in headTailFailure, and read_slices keeps truncated content
		const hugeFail = filterShellOutput('x'.repeat(30_000), { isError: true, exitCode: 1, maxBytes: 2000 });
		assert.ok(Buffer.byteLength(hugeFail, 'utf8') <= 2000);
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
