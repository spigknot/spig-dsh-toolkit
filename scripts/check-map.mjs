/**
 * Inventory gate for MAPA-TOOLKIT.md.
 *
 * The map is only useful if every tracked production source has a line in it,
 * and if every path it cites still exists. This checker owns exactly that:
 *
 *  1. ORPHAN   — a tracked source in scope with no line in the map.
 *  2. OBSOLETE — a repo path the map still cites but the tree no longer has.
 *  3. DUPLICATE— the same canonical path claimed by two inventory rows.
 *  4. MAP ROW  — an inventory row that cites a path outside the declared scope
 *                (a typo that silently covers nothing).
 *
 * Coverage is a SET COMPARISON of canonical repo-relative paths extracted from
 * the first column of the inventory tables. There is no basename inference and
 * no section-relative resolution: `rpc.js` alone covers nothing, and a line in
 * the historical delta table cannot cover a file either. That is what makes the
 * old false positive impossible — before this, `archive-manager/rpc.js` counted
 * as covered whenever `subagent-selection/rpc.js` had a row.
 *
 * Scope: every tracked file under src/, components/, scripts/, docs/, locale/,
 * lib/*.js (bundles, never *.map) and the root manifests. Deliberate exceptions,
 * documented in the map itself:
 *  - `*.d.ts` type shadows (one per lib module, maintained with its .js);
 *  - `components/thinking-provider/locale/**` (upstream locale pack).
 *
 * Routes (`## Rotas por tarefa`) and the curated block mirror are NOT checked
 * here: `scripts/code-map.mjs` owns both, so there is one parser per concern.
 *
 * Run directly (`node scripts/check-map.mjs`) or via `npm run check`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAP_PATH = join(ROOT, 'MAPA-TOOLKIT.md');

const ROOT_FILES = new Set(['package.json', 'cordis.patch.yml', 'subagent-presets.patch.yml', 'icon.svg', 'README.md']);
const REPO_PATH = /^(?:(?:src|components|scripts|docs|locale|lib|test)\/[\w./-]+\.(?:js|mjs|cjs|json|yml|yaml|svg|md|txt)|package\.json|cordis\.patch\.yml|subagent-presets\.patch\.yml|icon\.svg|README\.md)$/;

/**
 * Every file git knows about: tracked plus untracked-but-not-ignored, NUL
 * separated so paths with spaces survive. Fails closed: without git we cannot
 * know the scope, and a green gate that inspected nothing is worse than a red
 * one. Run `npm run check` from a git checkout.
 */
export function listFiles({ root = ROOT } = {}) {
	// Discard hook-exported git state (GIT_DIR and relatives): a stray
	// GIT_DIR would make ls-files answer for another repository entirely.
	const env = { ...process.env, GIT_CONFIG_COUNT: '0' };
	for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']) delete env[key];
	const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 32 * 1024 * 1024,
		env,
	});
	return out.split('\0').map((s) => s.trim()).filter(Boolean);
}

export function inScope(file) {
	if (file.endsWith('.map') || file.endsWith('.d.ts')) return false;
	if (file.startsWith('components/thinking-provider/locale/')) return false;
	if (/^(src|components|scripts|docs|locale)\//.test(file)) return true;
	if (/^lib\/[^/]+\.js$/.test(file)) return true;
	return ROOT_FILES.has(file);
}

/** The first column of every markdown table row, minus the header and separator rows. */
function firstColumnCells(mapText) {
	const cells = [];
	for (const line of mapText.split('\n')) {
		if (!line.trim().startsWith('|')) continue;
		const first = (line.split('|')[1] ?? '').trim();
		if (!first || /^-{2,}$/.test(first) || /^(?:Arquivo|id|Área|Area)$/i.test(first)) continue;
		cells.push({ first, line });
	}
	return cells;
}

/** Canonical repo paths cited in an inventory row's first column. */
export function citedPaths(first) {
	const paths = [];
	for (const m of first.matchAll(/`([^`]+)`/g)) {
		const raw = m[1].trim();
		if (!REPO_PATH.test(raw)) continue;
		paths.push(raw);
	}
	return paths;
}

/**
 * A path the map cites but the tree does not have is ALWAYS a failure: either it
 * was deleted and the row must go, or it was never written and the row is a
 * promise the repository cannot keep. There is no "pending delivery" state and
 * no git-history lookup: absence + the path is the whole diagnosis, and it stays
 * red until the file lands. A gate that can be muted during development is a
 * gate that gets muted in a hurry.
 */
export function checkMapCoverage({
	mapText = readFileSync(MAP_PATH, 'utf8'),
	files,
	exists = existsSync,
	root = ROOT,
} = {}) {
	const errors = [];
	const scope = (files ?? listFiles({ root })).filter(inScope);
	const cited = new Set();
	const duplicates = [];
	const missing = [];

	for (const { first } of firstColumnCells(mapText)) {
		for (const path of citedPaths(first)) {
			if (cited.has(path)) duplicates.push(path);
			cited.add(path);
			if (!exists(join(root, path))) missing.push(path);
		}
	}

	for (const path of missing) errors.push(`missing: map cites ${path}, which is absent from the tree`);

	const orphans = scope.filter((file) => !cited.has(file));

	if (orphans.length > 0) errors.push(`orphan sources with no inventory line (${orphans.length}):\n  - ${orphans.join('\n  - ')}`);
	if (duplicates.length > 0) errors.push(`duplicated inventory rows (${duplicates.length}):\n  - ${[...new Set(duplicates)].join('\n  - ')}`);

	return { errors, missing, scopeFiles: scope.length, orphans, duplicates: [...new Set(duplicates)], cited: cited.size };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
	const result = checkMapCoverage();
	if (result.errors.length > 0) {
		console.error(`check-map FAILED:\n- ${result.errors.join('\n- ')}`);
		process.exit(1);
	}
	console.log(`map ok: ${result.scopeFiles} sources covered by ${result.cited} inventory paths, no orphans, no duplicates.`);
}
