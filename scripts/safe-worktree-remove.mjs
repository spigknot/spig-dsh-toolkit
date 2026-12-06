/**
 * Safe worktree removal — never deletes through a link that escapes the worktree.
 *
 * WHY THIS EXISTS (incident 2026-12-06):
 * A throwaway worktree was created to run the test suite in isolation. Because
 * the worktree had no dependencies of its own, a `node_modules` directory
 * JUNCTION was created inside it pointing at the real checkout's
 * `node_modules`. Everything worked — and then `git worktree remove --force`
 * deleted the worktree recursively, FOLLOWED THE JUNCTION, and emptied the real
 * checkout's `node_modules`. The Subscriptions bundle then failed to resolve
 * `@deepseek-ai/schemastery` at load time, so the whole plugin silently
 * disappeared from DSH until `pnpm install --frozen-lockfile` restored it.
 *
 * The rule this script enforces: a worktree may be deleted only when every
 * symlink/junction inside it resolves INSIDE that worktree. Any link that
 * points outside is reported and blocks deletion, because removing it
 * recursively would destroy data the worktree does not own.
 *
 * Usage:
 *   node scripts/safe-worktree-remove.mjs <worktree-path>            # refuse if a link escapes
 *   node scripts/safe-worktree-remove.mjs <worktree-path> --force    # unlink the escaping links, then remove
 *
 * Exit codes: 0 removed, 1 usage/IO error, 2 refused (escaping link found).
 *
 * The dependency-free helpers are exported so the permanent regression test can
 * prove the guard without creating a real git worktree.
 */
import { lstatSync, readdirSync, readlinkSync, realpathSync, rmSync, rmdirSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Whether `child` is the same path as, or nested under, `parent`. */
function isInside(parent, child) {
	const rel = relative(parent, child);
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Resolve one link's target as an absolute path (links may be relative).
 * @param {string} linkPath absolute path of the link itself.
 * @returns {string} absolute target path (not resolved to a real path yet).
 */
function linkTarget(linkPath) {
	const raw = readlinkSync(linkPath);
	return isAbsolute(raw) ? raw : resolve(dirname(linkPath), raw);
}

/**
 * Enumerate every symlink/junction under `root` (never following any of them).
 *
 * `lstat` reports Windows junctions as symbolic links, which is exactly the
 * shape that destroyed the real `node_modules` above.
 * @param {string} root directory to scan.
 * @returns {Array<{path: string, target: string, absoluteTarget: string, escapes: boolean, broken: boolean}>}
 */
export function findLinks(root) {
	const realRoot = realpathSync(root);
	const found = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir)) {
			const full = join(dir, entry);
			const stats = lstatSync(full);
			if (stats.isSymbolicLink()) {
				const absoluteTarget = linkTarget(full);
				let realTarget;
				let broken = false;
				try {
					realTarget = realpathSync(absoluteTarget);
				}
				catch {
					broken = true;
					realTarget = absoluteTarget;
				}
				found.push({
					path: full,
					target: absoluteTarget,
					absoluteTarget: realTarget,
					// A link whose target no longer exists cannot delete anything.
					escapes: !broken && !isInside(realRoot, realTarget),
					broken,
				});
				continue;
			}
			if (stats.isDirectory()) walk(full);
		}
	};
	walk(root);
	return found;
}

/** Only the links that would delete data outside `root`. */
export function findEscapingLinks(root) {
	return findLinks(root).filter((link) => link.escapes);
}

/**
 * Delete a directory tree without ever recursing through a link.
 *
 * Every link is removed as a LINK (`unlink`/`rmdir`, which drop only the
 * reparse point); its target is never traversed, so this cannot reproduce the
 * incident even when an escaping link is present.
 * @param {string} path directory or link to remove.
 */
export function removeTreeSafely(path) {
	const stats = lstatSync(path);
	if (stats.isSymbolicLink()) {
		try {
			unlinkSync(path);
		}
		catch {
			// A directory junction/file symlink may refuse unlink on Windows;
			// rmdir removes the reparse point only, never the target contents.
			rmdirSync(path);
		}
		return;
	}
	if (!stats.isDirectory()) {
		unlinkSync(path);
		return;
	}
	for (const entry of readdirSync(path)) removeTreeSafely(join(path, entry));
	rmdirSync(path);
}

/** Whether `path` is a worktree registered in this repository. */
export function isRegisteredWorktree(path) {
	const res = spawnSync('git', ['-C', ROOT, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
	if (res.status !== 0) return false;
	const wanted = realpathSync(path);
	return (res.stdout ?? '')
		.split(/\r?\n/u)
		.filter((line) => line.startsWith('worktree '))
		.map((line) => line.slice('worktree '.length).trim())
		.some((entry) => {
			try {
				return realpathSync(entry) === wanted;
			}
			catch {
				return false;
			}
		});
}

function main(argv) {
	const args = argv.filter((arg) => arg !== '--force');
	const force = args.length !== argv.length;
	const target = args[0];
	if (target === undefined) {
		console.error('usage: node scripts/safe-worktree-remove.mjs <worktree-path> [--force]');
		return 1;
	}
	const absolute = resolve(target);
	if (!isRegisteredWorktree(absolute)) {
		console.error(`refusing: ${absolute} is not a worktree registered in ${ROOT}`);
		return 2;
	}
	if (realpathSync(absolute) === realpathSync(ROOT)) {
		console.error('refusing: that is the main checkout');
		return 2;
	}

	const escaping = findEscapingLinks(absolute);
	if (escaping.length > 0 && !force) {
		console.error('REFUSING: this worktree contains links that point outside it.');
		console.error('Deleting it recursively would follow them and destroy the target contents:');
		for (const link of escaping) console.error(`  ${link.path} -> ${link.absoluteTarget}`);
		console.error('Remove the link yourself (it is only a reparse point), then retry;');
		console.error('or pass --force to unlink them as links before deleting the worktree.');
		return 2;
	}
	if (escaping.length > 0) {
		console.error('unlinking escaping links (targets are never touched):');
		for (const link of escaping) {
			console.error(`  ${link.path} -> ${link.absoluteTarget}`);
			removeTreeSafely(link.path);
		}
	}

	// At this point no link escapes, so the recursive delete cannot leave the tree.
	rmSync(absolute, { recursive: true, force: true });
	const prune = spawnSync('git', ['-C', ROOT, 'worktree', 'prune'], { encoding: 'utf8' });
	if (prune.status !== 0) console.error((prune.stderr ?? '').trim());
	console.log(`removed worktree ${absolute}`);
	return 0;
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
	process.exitCode = main(process.argv.slice(2));
}
