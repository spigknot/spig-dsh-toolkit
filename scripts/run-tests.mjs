/**
 * Test runner wrapper that isolates the test suite from live host debug logs.
 *
 * Sets DSH_AGY_DEBUG=0 by default so running `npm test` (or pre-commit) never
 * appends synthetic test events to `$DSH_HOME/plugins/subscriptions/agy-debug.log`
 * even when `agy-debug.flag` is enabled on the developer's host.
 *
 * Usage:
 *   npm test                              # runs all test/*.test.mjs
 *   npm test -- test/toolkit.test.mjs     # runs focused test file(s)
 * DSH_STRICT_INTEGRATION=1 rejects skipped, TODO, and empty test runs.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertStrictIntegrationResult, strictIntegration, strictReporter } from './strict-integration.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const userArgs = process.argv.slice(2);
if (strictIntegration && userArgs.some(arg => arg.startsWith('-'))) {
	console.error('DSH strict integration does not allow test runner options; pass only test paths');
	process.exit(1);
}

const testArgs = userArgs.length > 0
	? userArgs
	: readdirSync(join(ROOT, 'test'))
		.filter((name) => name.endsWith('.test.mjs'))
		.sort()
		.map((name) => join('test', name));

const env = { ...process.env };
if (!env.DSH_AGY_DEBUG) {
	env.DSH_AGY_DEBUG = '0';
}
// Isolate test fixture git repos from hook-exported worktree state.
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX']) {
	delete env[key];
}

const concurrency = Number.parseInt(env.SPIG_TEST_CONCURRENCY ?? '', 10);
const concurrencyArgs = Number.isInteger(concurrency) && concurrency > 0 && !userArgs.some(arg => arg.startsWith('--test-concurrency'))
	? [`--test-concurrency=${concurrency}`]
	: [];

const res = spawnSync(process.execPath, ['--test', ...concurrencyArgs, ...(strictIntegration ? [strictReporter] : []), ...testArgs], {
	cwd: ROOT,
	env,
	stdio: strictIntegration ? ['inherit', 'pipe', 'pipe'] : 'inherit',
	encoding: 'utf8',
	maxBuffer: 16 * 1024 * 1024,
});

if (strictIntegration) {
	process.stdout.write(res.stdout ?? '');
	process.stderr.write(res.stderr ?? '');
	if (res.status === 0 && !res.error) {
		try {
			assertStrictIntegrationResult(res.stdout);
		} catch (error) {
			console.error(error.message);
			process.exitCode = 1;
		}
	}
}
if (res.error) console.error(res.error.message);
process.exitCode ??= res.status ?? 1;
