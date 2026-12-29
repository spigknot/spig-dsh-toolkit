/**
 * Read-only diagnostic summary for Antigravity route incidents.
 *
 * Usage:
 *   node scripts/diagnose-antigravity.mjs [session-id-or-substring] [--check-live]
 *
 * Never prints prompts, user messages, tool contents, or credentials.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { computeCodeFingerprint, isRoutineBudgetFit } from '../components/subscriptions/lib/lifecycle-journal.js';
import { checkLiveParity } from './antigravity-live-parity.mjs';
import { safeBudgetEvent } from '../components/subscriptions/lib/antigravity-budget-event.js';

const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
const subDir = join(dshHome, 'plugins', 'subscriptions');
const acpRoot = join(subDir, 'agy-acp');
const rawArgs = process.argv.slice(2);
const checkLive = rawArgs.includes('--check-live');
const query = rawArgs.find((a) => !a.startsWith('--'))?.trim() || '';
const diskFingerprint = computeCodeFingerprint();

if (checkLive) {
	const journalPath = process.env.DSH_SUBSCRIPTIONS_LIFECYCLE_LOG?.trim() || join(subDir, 'subscriptions-lifecycle.log');
	const { exitCode, message } = checkLiveParity({ journalPath, diskFingerprint });
	console.log(`LIVE PARITY: ${message}`);
	process.exit(exitCode);
}

function safeReadJsonl(file, tail = 10) {
	if (!existsSync(file)) return [];
	const lines = readFileSync(file, 'utf8').split(/\r?\n/u).filter(Boolean).slice(-tail);
	const out = [];
	for (const line of lines) {
		try { out.push(JSON.parse(line)); } catch {}
	}
	return out;
}

const lifecycleKinds = new Set(['subscriptions-mount:begin', 'subscriptions-mount:returned', 'subscriptions-mount:failed', 'subscriptions-unmount',
	'antigravity-register:begin', 'antigravity-register:ok', 'antigravity-register:failed', 'antigravity-unmount', 'recovery:installed', 'recovery:disposed']);
const SAFE_CODES = new Set([
	'INVALID_REQUEST', 'ANTIGRAVITY_PROMPT_TOO_LARGE', 'RATE_LIMIT', 'QUOTA', 'AUTH', 'TIMEOUT',
	'ACP_TRANSPORT', 'TRANSPORT', 'SERVER', 'NETWORK', 'OVERLOADED', 'CONTEXT_LENGTH_EXCEEDED',
	'STREAM_CLOSED', 'ABORTED', 'CANCELLED', 'INTERNAL', 'EMPTY_REQUEST', 'IMAGE_OFFLOAD_REQUIRED',
	'UNSUPPORTED_CONTENT', 'MODEL_SWITCH_COMPACTION_FAILED',
]);
const safeCode = (code) => (SAFE_CODES.has(code) ? code : 'unknown');
const timestamp = (at) => typeof at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(at) ? at : '?';

function findSessionFile(sessionsDir, needle) {
	if (!needle || !existsSync(sessionsDir)) return null;
	const stack = [sessionsDir];
	let match = null;
	while (stack.length > 0) {
		const dir = stack.pop();
		let entries;
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name.includes(needle)) {
					const zstdCandidate = join(full, 'session.v4.jsonl.zstd');
					const plainCandidate = join(full, 'session.v4.jsonl');
					const candidate = existsSync(zstdCandidate) ? zstdCandidate : existsSync(plainCandidate) ? plainCandidate : null;
					if (candidate) {
						const found = { sessionId: entry.name, file: candidate };
						if (entry.name === needle) return found;
						match = match ? { ambiguous: true } : found;
					}
				}
				stack.push(full);
			}
		}
	}
	return match;
}

console.log('=== Antigravity Route Diagnostic (read-only) ===');
console.log(`Disk code fingerprint: ${diskFingerprint.packageVersion}/${diskFingerprint.combined}`);
console.log(`agy-debug.flag: ${existsSync(join(subDir, 'agy-debug.flag'))}`);

// The same allowlist is applied when reading potentially older journal data.
const lifecyclePath = process.env.DSH_SUBSCRIPTIONS_LIFECYCLE_LOG?.trim() || join(subDir, 'subscriptions-lifecycle.log');
const rows = [...safeReadJsonl(`${lifecyclePath}.1`, Infinity), ...safeReadJsonl(lifecyclePath, Infinity)];
console.log('\n-- Lifecycle Journal (global; last 8 across sessions) --');
for (const ev of rows.filter((entry) => lifecycleKinds.has(entry?.event)).slice(-8)) {
	const fp = /^[a-f\d]{12}$/u.test(ev.code?.combined ?? '') ? ev.code.combined : '?';
	console.log(`  ${timestamp(ev.at)} pid=${Number.isSafeInteger(ev.pid) ? ev.pid : '?'} ${ev.event} code=${fp}`);
}
const budget = rows.flatMap((row) => {
	const event = safeBudgetEvent(row);
	return event ? [{ ...event, at: timestamp(row.at) }] : [];
});
console.log('\n-- Antigravity budget (global; current and rotated logs across sessions) --');
const totals = new Map();
for (const event of budget) {
	const key = `${event.transport} ${event.stage} ${event.outcome} ${event.reasonCode}`;
	totals.set(key, (totals.get(key) ?? 0) + 1);
}
if (!totals.size) console.log('  (no structured budget events recorded)');
for (const [key, count] of totals) console.log(`  ${key}: ${count}`);
for (const event of budget.filter((event) => !isRoutineBudgetFit(event)).slice(-8)) {
	const { at, transport, stage, outcome, reasonCode, fullTextBytes, essentialBytes, policyBytes, pagedCandidateBytes, deliveredTextBytes, limitBytes, archiveBytes, elapsedMs, retryAttempt, utf8Buckets, requestCorrelation } = event;
	const disposition = outcome === 'retry' && transport === 'acp' ? ' retryAcp=true' : outcome === 'fallback' ? ' fallback=true' : reasonCode.startsWith('fallback-') ? ' fallback=false' : '';
	const correlation = typeof requestCorrelation === 'string' && /^[a-f\d]{12}$/u.test(requestCorrelation) ? ` correlation=${requestCorrelation}` : '';
	console.log(`  ${at} ${transport} ${stage} ${outcome} ${reasonCode}${disposition} full=${fullTextBytes ?? '?'} essential=${essentialBytes ?? '?'} policy=${policyBytes ?? '?'} pagedCandidate=${pagedCandidateBytes ?? '?'} delivered=${deliveredTextBytes ?? '?'} limit=${limitBytes ?? '?'} archive=${archiveBytes ?? '?'} retry=${retryAttempt ?? '?'} elapsedMs=${elapsedMs ?? '?'} buckets=${JSON.stringify(utf8Buckets)}${correlation}`);
}

// 3. Resolve session (optional query)
let resolvedSessionId = query;
let sessionFile = null;
if (query) {
	const found = findSessionFile(join(dshHome, 'sessions'), query);
	if (found?.ambiguous) {
		console.log('  ambiguous session query; use an exact session ID');
		resolvedSessionId = '';
	} else if (found) {
		resolvedSessionId = found.sessionId;
		sessionFile = found.file;
	}
}
const acpKey = resolvedSessionId ? createHash('sha256').update(JSON.stringify(String(resolvedSessionId))).digest('hex') : '';

// 4. ACP bindings
console.log('\n-- ACP Bindings --');
const bindingsPath = join(acpRoot, 'agy-acp-sessions.json');
let matchedKey = acpKey;
if (existsSync(bindingsPath)) {
	try {
		const data = JSON.parse(readFileSync(bindingsPath, 'utf8'));
		const entries = Object.entries(data?.entries ?? {});
		console.log(`  global stored bindings: ${entries.length}`);
		if (acpKey && data?.entries?.[acpKey]) {
			const b = data.entries[acpKey];
			console.log(`  requested binding: present, synced=${Number.isSafeInteger(b.syncedCount) ? b.syncedCount : "?"}, bridge=${Boolean(b.bridgeTag)}`);
		} else if (query) {
			console.log('  no active binding for the requested session');
		}
	} catch (err) {
		console.log('  could not parse bindings');
	}
} else {
	console.log('  (no agy-acp-sessions.json)');
}

// 5. Latest ACP server log & archive count
let acpDir = matchedKey && existsSync(join(acpRoot, matchedKey)) ? join(acpRoot, matchedKey) : null;
if (query && !acpDir) console.log('  no matching ACP storage for the requested session');
if (!query && existsSync(acpRoot)) {
	const dirActivity = (dir) => {
		let mtime = 0;
		try { mtime = statSync(dir).mtimeMs; } catch { return 0; }
		try {
			const ctxDir = join(dir, 'context');
			if (existsSync(ctxDir)) {
				for (const name of readdirSync(ctxDir)) {
					try { mtime = Math.max(mtime, statSync(join(ctxDir, name)).mtimeMs); } catch {}
				}
			}
		} catch {}
		try {
			const logDir = join(dir, 'gemini', 'antigravity-cli', 'spig-acp', 'log');
			if (existsSync(logDir)) {
				for (const name of readdirSync(logDir)) {
					try { mtime = Math.max(mtime, statSync(join(logDir, name)).mtimeMs); } catch {}
				}
			}
		} catch {}
		return mtime;
	};
	const dirs = readdirSync(acpRoot, { withFileTypes: true })
		.filter((d) => d.isDirectory() && /^[a-f0-9]{64}$/u.test(d.name))
		.map((d) => ({ path: join(acpRoot, d.name), mtime: dirActivity(join(acpRoot, d.name)) }))
		.sort((a, b) => b.mtime - a.mtime);
	acpDir = dirs[0]?.path ?? null;
}
if (acpDir) {
	console.log(`\n-- ACP storage (${query ? 'requested session' : 'latest activity, global'}) --`);
	const ctxDir = join(acpDir, 'context');
	if (existsSync(ctxDir)) {
		const archives = readdirSync(ctxDir)
			.filter((f) => /^agy-(?:context|tool-results)-.*\.md$/u.test(f))
			.map((f) => ({ name: f, ...statSync(join(ctxDir, f)) }))
			.sort((a, b) => b.mtimeMs - a.mtimeMs);
		console.log(`  archives: ${archives.length}/32${archives.length >= 28 ? ' [WARNING: near quota]' : ''}`);
		for (const a of archives.slice(0, 3)) {
			console.log(`    ${a.size} B, ${new Date(a.mtimeMs).toISOString()}`);
		}
	}
	const logDir = join(acpDir, 'gemini', 'antigravity-cli', 'spig-acp', 'log');
	if (existsSync(logDir)) {
		const logs = readdirSync(logDir)
			.filter((f) => f.endsWith('.log'))
			.map((f) => ({ name: f, path: join(logDir, f), mtime: statSync(join(logDir, f)).mtimeMs }))
			.sort((a, b) => b.mtime - a.mtime);
		const latest = logs[0];
		if (latest) {
			const text = readFileSync(latest.path, 'utf8');
			const methods = ['initialize', 'session/new', 'session/load', 'session/prompt', 'session/cancel'];
			console.log(`  latest server log: ${statSync(latest.path).size} B`);
			for (const method of methods) {
				const count = text.split('ACP Request received: ' + method).length - 1;
				if (count) console.log(`    ${method}: ${count}`);
			}
		}
	}
}

// Node's synchronous zstd decoder consumes one frame; use its consumed-byte
// counter to walk DSH's append-only frames without guessing frame boundaries.
function* sessionLines(source, isZstd = true) {
	if (!isZstd) {
		yield* source.toString('utf8').split(/\r?\n/u);
		return;
	}
	let offset = 0;
	let partial = '';
	while (offset < source.length) {
		const { buffer, engine } = zstdDecompressSync(source.subarray(offset), { info: true });
		if (engine.bytesWritten <= 0) throw new Error('invalid session frame');
		offset += engine.bytesWritten;
		const lines = (partial + buffer.toString('utf8')).split('\n');
		partial = lines.pop();
		yield* lines;
	}
	if (partial) yield partial;
}

// 6. Optional best-effort DSH session failure/compaction summary
if (sessionFile) {
	console.log('\n-- DSH Session Summary --');
	try {
		let compactions = 0;
		let terminalErrors = 0;
		let errorAttempts = 0;
		const failures = [];
		const remember = (time, code) => {
			failures.push({ at: Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : '?', code: safeCode(code) });
			if (failures.length > 8) failures.shift();
		};
		for (const line of sessionLines(readFileSync(sessionFile), sessionFile.endsWith('.zstd'))) {
			if (!line) continue;
			let rec;
			try { rec = JSON.parse(line); } catch { continue; }
			if (rec.type === 'compaction/start') compactions += 1;
			if (rec.type === 'turn/end' && rec.data?.reason?.kind === 'error') {
				terminalErrors++;
				remember(rec.time, rec.data.reason.failure?.code ?? rec.data.reason.error?.code ?? rec.data.reason.code);
			}
			if (rec.type === 'assistant/attempt') {
				for (const c of rec.data?.stream ?? []) {
					if (c.chunk?.type === 'finish' && c.chunk.reason?.kind === 'error') {
						errorAttempts++;
						remember(rec.time, c.chunk.reason.failure?.code ?? c.chunk.reason.code ?? c.chunk.reason.error?.code);
					}
				}
			}
		}
		console.log(`  compactions: ${compactions}, error attempts: ${errorAttempts}, terminal errors: ${terminalErrors}`);
		for (const f of failures) {
			console.log(`  ${f.at} [${f.code}]`);
		}
	} catch (err) {
		console.log('  could not decode session journal');
	}
}
