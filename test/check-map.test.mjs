/**
 * Permanent regression tests for the map INVENTORY gate (`scripts/check-map.mjs`).
 *
 * The map is a navigation index: a source it does not cite is a source nobody
 * will find, and a path it cites after deletion sends the reader to a dead end.
 * The gate therefore compares two exact sets and nothing else.
 *
 * History this locks in: the first version matched a bare basename anywhere in
 * the text, so `components/archive-manager/rpc.js` was "covered" by the
 * `rpc.js` row of another component, and the historical delta table could cover
 * a live file by accident. Canonical paths plus a first-column-only extraction
 * are what make that impossible.
 *
 * Routes and the curated block are the other gate's business
 * (`scripts/code-map.mjs`); these fixtures assert we do not silently swallow
 * them or duplicate that parser here.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkMapCoverage, citedPaths, inScope } from '../scripts/check-map.mjs';

/**
 * Existence follows the declared file list by default, so a cited path that is
 * not in `files` behaves exactly like a missing one; fixtures can override.
 * `files` is the full scope (what the map must cover); `onDisk` is what exists.
 */
const cover = ({ mapText, files, exists, onDisk = files }) => checkMapCoverage({
	mapText,
	files,
	// Windows joins with `\`, so normalize before comparing against repo-relative paths.
	exists: exists ?? ((abs) => {
		const normalized = abs.replaceAll('\\', '/');
		return onDisk.some((rel) => normalized === rel || normalized.endsWith(`/${rel}`));
	}),
});

test('a namesake in another directory does not cover a missing file', () => {
	const mapText = `## 5. Subagent Selection

| Arquivo | Exports | Função |
|---|---|---|
| \`src/components/subagent-selection/rpc.js\` | \`registerSubagentSelectionRpc\` | RPC. |
`;
	const result = cover({
		mapText,
		files: ['src/components/subagent-selection/rpc.js', 'src/components/archive-manager/rpc.js'],
	});
	assert.deepEqual(result.orphans, ['src/components/archive-manager/rpc.js']);
	assert.match(result.errors.join('\n'), /orphan sources with no inventory line/);
});

test('a bare basename covers nothing, not even itself', () => {
	const mapText = `| Arquivo | Função |
|---|---|
| \`rpc.js\` | atalho ambíguo. |
`;
	const result = cover({ mapText, files: ['src/components/archive-manager/rpc.js'] });
	assert.deepEqual(result.orphans, ['src/components/archive-manager/rpc.js']);
});

test('a canonical path covers its file from any section', () => {
	const mapText = `## 7. Archive Manager

| \`src/components/archive-manager/rpc.js\` | RPC. |
| \`README.md\` | entrada. |
`;
	const result = cover({ mapText, files: ['src/components/archive-manager/rpc.js', 'README.md'] });
	assert.deepEqual(result.orphans, []);
	assert.deepEqual(result.errors, []);
});

test('a path cited after deletion is reported as absent, not silently forgiven', () => {
	const mapText = `| \`scripts/gone.mjs\` | script removido. |
`;
	const result = cover({
		mapText,
		files: ['scripts/check.mjs'],
		onDisk: ['scripts/check.mjs'],
	});
	assert.match(result.errors.join('\n'), /missing: map cites scripts\/gone\.mjs, which is absent from the tree/);
});

test('a path that never existed is a typo, not a deletion', () => {
	const mapText = `| \`scripts/typo.mjs\` | caminho errado. |
`;
	const result = cover({ mapText, files: ['scripts/check.mjs'], onDisk: ['scripts/check.mjs'] });
	assert.match(result.errors.join('\n'), /missing: map cites scripts\/typo\.mjs, which is absent from the tree/);
});

test('a cited path that is absent is a hard failure, with no pending state', () => {
	const mapText = `| \`scripts/check.mjs\` | gate de inventário. |
| \`scripts/code-map.mjs\` | gate de rotas, ainda não entregue. |
`;
	const result = cover({ mapText, files: ['scripts/check.mjs'], onDisk: ['scripts/check.mjs'] });
	assert.equal(result.errors.length, 1);
	assert.match(result.errors[0], /missing: map cites scripts\/code-map\.mjs, which is absent from the tree/);
	assert.deepEqual(result.missing, ['scripts/code-map.mjs']);
	assert.equal(result.warnings, undefined, 'the gate must not carry a warnings channel');
});

test('the same canonical path claimed twice is a duplicate', () => {
	const mapText = `| \`scripts/check.mjs\` | primeira linha. |

## 11. Scripts

| \`scripts/check.mjs\` | segunda linha. |
`;
	const result = cover({ mapText, files: ['scripts/check.mjs'] });
	assert.deepEqual(result.duplicates, ['scripts/check.mjs']);
	assert.match(result.errors.join('\n'), /duplicated inventory rows/);
});

test('the delta table cannot cover a live source', () => {
	// Historical text mentioning the path outside the first column is not a row.
	const mapText = `## 0. Delta

| Área | Mudança |
|---|---|
| Build | rebuild de \`scripts/build.mjs\` refletindo os irmãos. |
`;
	const result = cover({ mapText, files: ['scripts/build.mjs'] });
	assert.deepEqual(result.orphans, ['scripts/build.mjs']);
});

test('scope keeps the documented exceptions out of the inventory', () => {
	assert.equal(inScope('components/subscriptions/lib/providers/pool.d.ts'), false);
	assert.equal(inScope('components/thinking-provider/locale/zh/pack.json'), false);
	assert.equal(inScope('lib/client.js.map'), false);
	assert.equal(inScope('components/subscriptions/lib/providers/pool.js'), true);
	assert.equal(inScope('lib/client.js'), true);
	assert.equal(inScope('package.json'), true);
	assert.equal(inScope('docs/ARCHITECTURE.md'), true);
});

test('citedPaths reads canonical paths from the first column only', () => {
	assert.deepEqual(citedPaths('`src/core/rpc.js` / `src/core/lifecycle.js`'), ['src/core/rpc.js', 'src/core/lifecycle.js']);
	assert.deepEqual(citedPaths('`ToolCallId` — símbolo, não arquivo'), []);
	assert.deepEqual(citedPaths('`src/core/` — diretório, não arquivo'), []);
});

test('the real map covers every tracked source in scope', () => {
	const result = checkMapCoverage();
	assert.deepEqual(result.orphans, []);
	assert.deepEqual(result.duplicates, []);
	assert.ok(result.scopeFiles > 200);
});

/**
 * The integration contract, without extra machinery: `check.mjs` imports both
 * checkers statically, so deleting one is a module-resolution failure before any
 * work runs — it can never degrade into a skipped gate. Exercised on a copy in a
 * temp dir so the repo is never mutated.
 */
test('check.mjs cannot run when a checker it imports is deleted', () => {
	const root = mkdtempSync(join(tmpdir(), 'check-integration-'));
	const scripts = join(root, 'scripts');
	mkdirSync(scripts, { recursive: true });
	writeFileSync(join(scripts, 'check.mjs'), readFileSync(new URL('../scripts/check.mjs', import.meta.url), 'utf8'));

	const result = spawnSync(process.execPath, [join(scripts, 'check.mjs')], { cwd: root, encoding: 'utf8' });
	assert.notEqual(result.status, 0, 'missing checkers must fail the run');
	assert.match(`${result.stderr}${result.stdout}`, /ERR_MODULE_NOT_FOUND/);
	assert.doesNotMatch(`${result.stderr}${result.stdout}`, /check ok/);
});
