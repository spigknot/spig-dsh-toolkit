import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function runDshIntegrationFile(executable, file, timeout) {
	const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_INTEGRATION_ASAR_CHILD: '1' };
	delete env.NODE_TEST_CONTEXT;
	const result = spawnSync(executable, ['--test', ...(strictIntegration ? [strictReporter] : []), fileURLToPath(file)], {
		env, encoding: 'utf8', timeout, windowsHide: true,
	});
	if (result.error) throw result.error;
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	if (strictIntegration) {
		const count = assertStrictIntegrationResult(result.stdout);
		console.log(`DSH strict integration child: ${count} passed, 0 skipped`);
	}
}

export function dshIntegrationRuntime(packages) {
	const runtime = process.env.DSH_INSTALL_DIR;
	if (!runtime) return unavailable('DSH_INSTALL_DIR is required');
	const executable = process.env.DSH_NODE_EXECUTABLE;
	if (/\.asar(?:[\\/]|$)/iu.test(runtime) && !process.versions.electron) {
		if (process.env.DSH_INTEGRATION_ASAR_CHILD === '1') {
			throw new Error('DSH strict integration: DSH_NODE_EXECUTABLE did not start Electron to read the ASAR');
		}
		return executable ? { executable } : unavailable('DSH_NODE_EXECUTABLE is required to read the ASAR');
	}
	const requireDsh = createRequire(join(runtime, 'package.json'));
	for (const name of packages) {
		try { requireDsh.resolve(name); }
		catch (error) {
			if (error.code !== 'MODULE_NOT_FOUND') throw error;
			return unavailable(`requires installed DSH packages (missing ${name})`);
		}
	}
	return { requireDsh, skip: false };
}

function unavailable(reason) {
	if (strictIntegration) throw new Error(`DSH strict integration: ${reason}`);
	return { skip: reason };
}

export const strictIntegration = process.env.DSH_STRICT_INTEGRATION === '1';
export const strictReporter = `--test-reporter=${new URL('./strict-integration-reporter.mjs', import.meta.url).href}`;

export function assertStrictIntegrationResult(stdout) {
	const line = /^# DSH strict integration summary: (.+)\r?$/mu.exec(stdout)?.[1];
	if (!line) throw new Error('DSH strict integration: missing test summary');
	const { files, suite } = JSON.parse(line);
	if (suite.skipped !== 0) throw new Error(`DSH strict integration: ${suite.skipped} skipped tests`);
	if (suite.todo !== 0) throw new Error(`DSH strict integration: ${suite.todo} TODO tests`);
	if (!files.length || files.some(passed => passed === 0)) {
		throw new Error('DSH strict integration: no tests executed in at least one requested file');
	}
	return suite.passed;
}
