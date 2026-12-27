/**
 * Repository static & module-load check.
 *
 * 1. Syntax-checks lib/, src/, scripts/, and Subscriptions/Antigravity host files.
 * 2. Dynamically imports every standalone Antigravity route module so missing
 *    exports or broken relative imports fail immediately.
 * 3. Runs the two map gates, one parser each:
 *    - `check-map.mjs`  → INVENTORY (orphan, missing, duplicate; set comparison).
 *    - `code-map.mjs`   → ROUTES + curated-block mirror (routes and block only).
 *
 * Both checkers are imported statically on purpose: if one is ever deleted, the
 * module resolver fails before any work happens. No extra presence check exists,
 * because ESM resolution already fails closed — there is no path where a missing
 * gate turns into a green run.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildClientBundle } from './build.mjs';
import { checkMapCoverage } from './check-map.mjs';
import { checkCodeMap } from './code-map.mjs';
import { checkPresetSnapshot } from './subagent-presets.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function collectJsFiles(dir, predicate = (name) => /\.m?js$/u.test(name)) {
	const results = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) results.push(...collectJsFiles(full, predicate));
		else if (predicate(entry)) results.push(full);
	}
	return results;
}

const syntaxTargets = [
	join(ROOT, 'lib', 'index.js'),
	join(ROOT, 'lib', 'client.js'),
	...collectJsFiles(join(ROOT, 'src')),
	...collectJsFiles(join(ROOT, 'scripts')),
	join(ROOT, 'components', 'subscriptions', 'lib', 'index.js'),
	...collectJsFiles(
		join(ROOT, 'components', 'subscriptions', 'lib'),
		(name) => /^(?:antigravity-.*|muse-.*|commandcode-.*|opencode-.*|typesafe-.*|aistudio-.*|liquid-.*|lifecycle-journal)\.js$/u.test(name),
	),
	join(ROOT, 'components', 'subscriptions', 'lib', 'tools', 'systemone.js'),
	join(ROOT, 'components', 'subscriptions', 'lib', 'translate', 'anthropic.js'),
	join(ROOT, 'components', 'subscriptions', 'lib', 'translate', 'responses.js'),
	join(ROOT, 'components', 'subscriptions', 'lib', 'translate', 'chat-completions.js'),
	join(ROOT, 'components', 'subscriptions', 'lib', 'providers', 'rate-limit.js'),
	...collectJsFiles(join(ROOT, 'components', 'thinking-provider', 'lib')),
];

for (const file of syntaxTargets) {
	execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

const importTargets = [
	'components/subscriptions/lib/antigravity-acp-client.js',
	'components/subscriptions/lib/antigravity-acp-transport.js',
	'components/subscriptions/lib/antigravity-answer-backup.js',
	'components/subscriptions/lib/antigravity-budget.js',
	'components/subscriptions/lib/antigravity-budget-event.js',
	'components/subscriptions/lib/antigravity-budget-metrics.js',
	'components/subscriptions/lib/antigravity-cli-adapter.js',
	'components/subscriptions/lib/antigravity-cli-catalog.js',
	'components/subscriptions/lib/antigravity-cli-local.js',
	'components/subscriptions/lib/antigravity-cli-recovery.js',
	'components/subscriptions/lib/antigravity-context-delivery.js',
	'components/subscriptions/lib/antigravity-timeouts.js',
	'components/subscriptions/lib/antigravity-tool-bridge.js',
	'components/subscriptions/lib/lifecycle-journal.js',
	'components/subscriptions/lib/muse-wire.js',
	'components/subscriptions/lib/muse-provider.js',
	'components/subscriptions/lib/aggregator-adapter.js',
	'components/subscriptions/lib/commandcode-provider.js',
	'components/subscriptions/lib/commandcode-login.js',
	'components/subscriptions/lib/opencode-provider.js',
	'components/subscriptions/lib/typesafe-provider.js',
	'components/subscriptions/lib/aistudio-provider.js',
	'components/subscriptions/lib/liquid-provider.js',
	'src/components/general-configs/compaction-model.js',
];

for (const rel of importTargets) {
	await import(pathToFileURL(join(ROOT, rel)).href);
}

checkPresetSnapshot(
	readFileSync(join(ROOT, 'subagent-presets.patch.yml'), 'utf8'),
	JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).engines?.dsh,
);
const expectedClient = buildClientBundle();
const actualClient = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');
if (actualClient !== expectedClient) {
	console.error('check failed: lib/client.js is out of sync with client sources. Run "npm run build" to regenerate it.');
	process.exit(1);
}

const mapResult = checkMapCoverage();
if (mapResult.errors.length > 0) {
	console.error(`check failed: MAPA-TOOLKIT.md inventory out of sync:\n- ${mapResult.errors.join('\n- ')}`);
	process.exit(1);
}

// Routes + curated block (imported statically at the top).
const routeResult = await checkCodeMap();
if (routeResult.errors.length > 0) {
	console.error(`check failed: routes/curated block out of sync:\n- ${routeResult.errors.join('\n- ')}`);
	process.exit(1);
}

console.log(`check ok: ${syntaxTargets.length} syntax-checked, ${importTargets.length} route modules imported, lib/client.js parity verified (${relative(ROOT, ROOT) || '.'}).`);
console.log(`map ok: ${mapResult.scopeFiles} sources covered by ${mapResult.cited} inventory paths (no orphan, no missing, no duplicate); routes ${routeResult.routes ?? '?'} ids, curated block mirrored.`);
