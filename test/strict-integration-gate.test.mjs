import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const runner = fileURLToPath(new URL('../scripts/run-tests.mjs', import.meta.url));
const dshFiles = ['antigravity-acp', 'antigravity-acp-attachment-names', 'antigravity-cli-overflow', 'antigravity-tool-bridge', 'model-switch-compaction', 'same-model-compaction', 'subagent-selection']
	.map(name => `test/${name}-dsh.test.mjs`);

function run(args, overrides = {}) {
	const env = { ...process.env, DSH_STRICT_INTEGRATION: '1', ...overrides };
	for (const key of ['NODE_TEST_CONTEXT', 'DSH_INSTALL_DIR', 'DSH_NODE_EXECUTABLE', 'DSH_INTEGRATION_ASAR_CHILD']) {
		if (!Object.hasOwn(overrides, key)) delete env[key];
	}
	const child = spawnSync(process.execPath, [runner, ...args], { env, encoding: 'utf8', timeout: 30_000 });
	if (child.error) throw child.error;
	return { status: child.status, output: child.stdout + child.stderr };
}

function fixtureDir(t) {
	const root = mkdtempSync(join(tmpdir(), 'dsh-strict-gate-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function fixture(t, contents) {
	const file = join(fixtureDir(t), 'fixture.test.mjs');
	writeFileSync(file, `import { test } from 'node:test';\n${contents}\n`);
	return file;
}

test('the strict runner rejects an otherwise successful run with a skipped test', (t) => {
	const file = fixture(t, `test('passes', () => {}); test.skip('integration never ran');`);
	const { status, output } = run([file]);
	assert.equal(status, 1, output);
	assert.match(output, /strict integration.*1 skipped/iu);
});

test('the strict runner rejects TODO scenarios that can pass without running', (t) => {
	const file = fixture(t, `test('passes', () => {}); test.todo('integration not implemented');`);
	const { status, output } = run([file]);
	assert.equal(status, 1, output);
	assert.match(output, /strict integration.*1 TODO/iu);
});

test('the strict runner refuses an empty test file', (t) => {
	const { status, output } = run([fixture(t, '')]);
	assert.equal(status, 1, output);
	assert.match(output, /strict integration.*no tests executed/iu);
});

test('the strict runner does not accept name filters that hide scenarios', (t) => {
	const file = fixture(t, `test('visible', () => {}); test('hidden', () => { throw new Error('not run'); });`);
	const { status, output } = run(['--test-name-pattern=visible', file]);
	assert.equal(status, 1, output);
	assert.match(output, /strict integration.*does not allow test runner options/iu);
});

test('strict wrappers explicitly require DSH_INSTALL_DIR', () => {
	const { status, output } = run(dshFiles);
	assert.equal(status, 1, output);
	for (const file of dshFiles) {
		assert.ok(output.includes(file.split('/').at(-1)), output);
	}
	assert.equal([...output.matchAll(/DSH strict integration: DSH_INSTALL_DIR is required/gu)].length, dshFiles.length, output);
});

test('strict wrappers require DSH_NODE_EXECUTABLE for an ASAR', (t) => {
	const { status, output } = run([dshFiles[0]], { DSH_INSTALL_DIR: join(fixtureDir(t), 'app.asar', 'dsh') });
	assert.equal(status, 1, output);
	assert.match(output, /DSH strict integration: DSH_NODE_EXECUTABLE is required/iu);
});

test('strict wrappers fail when an installation directory has no DSH packages', (t) => {
	const install = fixtureDir(t);
	writeFileSync(join(install, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }));
	const { status, output } = run([dshFiles[0]], { DSH_INSTALL_DIR: install });
	assert.equal(status, 1, output);
	assert.match(output, /DSH strict integration: requires installed DSH packages \(missing @deepseek-ai\/cordis\)/u);
});

test('standalone wrappers report a declared skip without an installed DSH', () => {
	const { status, output } = run(['--test-reporter=tap', dshFiles[0]], { DSH_STRICT_INTEGRATION: '0' });
	assert.equal(status, 0, output);
	assert.match(output, /SKIP DSH_INSTALL_DIR is required/iu);
});

test('an ASAR child refuses to relaunch under an executable that is not Electron', (t) => {
	const { status, output } = run([dshFiles[0]], {
		DSH_INSTALL_DIR: join(fixtureDir(t), 'app.asar', 'dsh'),
		DSH_INTEGRATION_ASAR_CHILD: '1',
	});
	assert.equal(status, 1, output);
	assert.match(output, /DSH strict integration: DSH_NODE_EXECUTABLE did not start Electron/iu);
});

test('the Electron launcher rejects skips inside an otherwise passing child', (t) => {
	const child = fixture(t, `
		if (process.env.DSH_STRICT_INTEGRATION !== '1' || process.env.ELECTRON_RUN_AS_NODE !== '1') throw new Error('missing child environment');
		test('ran in child', () => {});
		test.skip('but this one did not');
	`);
	const helper = new URL('../scripts/strict-integration.mjs', import.meta.url).href;
	const wrapper = fixture(t, `
		import { runDshIntegrationFile } from ${JSON.stringify(helper)};
		test('launcher wrapper', () => runDshIntegrationFile(process.execPath, ${JSON.stringify(pathToFileURL(child).href)}, 10_000));
	`);
	const { status, output } = run([wrapper]);
	assert.equal(status, 1, output);
	assert.match(output, /strict integration.*1 skipped/iu);
});
