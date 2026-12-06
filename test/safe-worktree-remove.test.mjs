/**
 * Permanent regression test for the 2026-12-06 incident:
 * `git worktree remove --force` followed a `node_modules` junction out of the
 * worktree and emptied the real checkout's `node_modules`, so the Subscriptions
 * bundle could no longer resolve `@deepseek-ai/schemastery` and the plugin
 * vanished from DSH.
 *
 * The guard must (1) REPORT a link that escapes the worktree and (2) DELETE only
 * the link itself, never the target's contents.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { findEscapingLinks, findLinks, removeTreeSafely } from '../scripts/safe-worktree-remove.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/safe-worktree-remove.mjs', import.meta.url));
const tempRoots = [];

function makeTempRoot(label) {
	const root = mkdtempSync(join(tmpdir(), `dsh-safe-worktree-${label}-`));
	tempRoots.push(root);
	return root;
}

/** Simulate the incident: a worktree whose node_modules is a junction to real deps. */
function makeIncident(root) {
	const worktree = join(root, 'worktree');
	const realDeps = join(root, 'real-node-modules');
	mkdirSync(join(worktree, 'src'), { recursive: true });
	mkdirSync(join(realDeps, '@deepseek-ai', 'schemastery'), { recursive: true });
	writeFileSync(join(realDeps, '@deepseek-ai', 'schemastery', 'index.js'), 'export default 1;\n');
	symlinkSync(realDeps, join(worktree, 'node_modules'), 'junction');
	writeFileSync(join(worktree, 'src', 'file.js'), 'export const a = 1;\n');
	return { worktree, realDeps };
}

after(() => {
	for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

describe('safe-worktree-remove: escaping links are detected and never followed', () => {
	it('reports the node_modules junction that points outside the worktree', () => {
		const root = makeTempRoot('detect');
		const { worktree, realDeps } = makeIncident(root);

		const escaping = findEscapingLinks(worktree);
		assert.equal(escaping.length, 1, 'exactly the junction must be reported');
		assert.equal(escaping[0].path, join(worktree, 'node_modules'));
		assert.equal(escaping[0].escapes, true);
		assert.equal(escaping[0].broken, false);
		assert.equal(escaping[0].absoluteTarget, realDeps);
	});

	it('does not flag a link that stays inside the worktree', () => {
		const root = makeTempRoot('inside');
		const worktree = join(root, 'worktree');
		mkdirSync(join(worktree, 'target'), { recursive: true });
		symlinkSync(join(worktree, 'target'), join(worktree, 'alias'), 'junction');

		assert.deepEqual(findEscapingLinks(worktree), []);
		assert.equal(findLinks(worktree).length, 1, 'the link is still enumerated');
	});

	it('removeTreeSafely deletes the junction but preserves the real dependencies', () => {
		const root = makeTempRoot('remove');
		const { worktree, realDeps } = makeIncident(root);

		removeTreeSafely(worktree);

		assert.equal(existsSync(worktree), false, 'the worktree tree is gone');
		assert.equal(existsSync(join(realDeps, '@deepseek-ai', 'schemastery', 'index.js')), true,
			'the junction target must survive — this is the exact data loss that happened');
		assert.deepEqual(readdirSync(realDeps), ['@deepseek-ai']);
	});

	it('removing the nested link alone leaves the worktree files intact', () => {
		const root = makeTempRoot('unlink');
		const { worktree, realDeps } = makeIncident(root);

		for (const link of findEscapingLinks(worktree)) removeTreeSafely(link.path);

		assert.equal(existsSync(join(worktree, 'node_modules')), false, 'the link is gone');
		assert.equal(existsSync(join(worktree, 'src', 'file.js')), true, 'real worktree files stay');
		assert.equal(existsSync(join(realDeps, '@deepseek-ai', 'schemastery', 'index.js')), true, 'target untouched');
		assert.deepEqual(findEscapingLinks(worktree), [], 'nothing escapes any more');
	});

	it('the CLI refuses without arguments instead of guessing a path', () => {
		const res = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
		assert.equal(res.status, 1, 'usage error, never a silent success');
		assert.match(res.stderr, /usage:/u);
	});

	it('the CLI refuses a path that is not a registered worktree', () => {
		const root = makeTempRoot('unregistered');
		const res = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' });
		assert.equal(res.status, 2, 'refusal, never deletion');
		assert.match(res.stderr, /not a worktree registered/u);
		assert.equal(existsSync(root), true);
	});
});
