import { readFileSync } from 'node:fs';

const PROVIDER = 'antigravity';
const ADAPTER = {
	component: 'subscriptions',
	starts: new Set(['antigravity-register:begin', 'antigravity-register:ok', 'antigravity-register:failed']),
	active: 'antigravity-register:ok',
	ends: 'antigravity-unmount',
};
const RECOVERY = {
	component: 'general-configs',
	starts: new Set(['recovery:installed']),
	active: 'recovery:installed',
	ends: 'recovery:disposed',
};

function readEvents(path) {
	try {
		return readFileSync(path, 'utf8').split(/\r?\n/u).filter((line) => line.trim()).map((line) => JSON.parse(line));
	} catch (error) {
		if (error?.code === 'ENOENT') return [];
		throw error;
	}
}

function latestMount(events, { component, starts, ends }, pid) {
	const mounts = new Map();
	for (const entry of events) {
		if (entry?.component !== component || entry.provider !== PROVIDER || (pid !== undefined && entry.pid !== pid)) continue;
		const key = JSON.stringify([entry.pid, entry.mountId]);
		// Keep attempt order, not the order of terminal events. A disposed older
		// mount does not supersede its replacement, nor do we fall back after
		// a replacement failed. Orphaned disposals are expected after rotation.
		if (starts.has(entry.event) || (entry.event === ends && mounts.has(key))) mounts.set(key, entry);
	}
	return Array.from(mounts.values()).at(-1);
}

function validFingerprint(code) {
	return typeof code?.packageVersion === 'string' && code.packageVersion.trim() && code.packageVersion !== 'unknown' &&
		[code.combined, code.indexSha256, code.antigravitySha256, code.generalConfigsSha256].every((hash) => typeof hash === 'string' && /^[a-f0-9]{12}$/u.test(hash));
}

const unknown = (reason) => ({ exitCode: 2, message: `UNKNOWN (${reason})` });

export function checkLiveParity({ journalPath, diskFingerprint, kill = process.kill }) {
	let events;
	try {
		// Journal append order is authoritative; wall-clock events can tie or go backwards.
		events = [...readEvents(`${journalPath}.1`), ...readEvents(journalPath)];
	} catch {
		return unknown('lifecycle journal unavailable or malformed');
	}
	const adapter = latestMount(events, ADAPTER);
	if (adapter?.event !== ADAPTER.active) return unknown('adapter not registered');
	const { pid } = adapter;
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return unknown('missing or invalid host PID');
	const owner = latestMount(events, RECOVERY, pid);
	if (owner?.event !== RECOVERY.active) return unknown('General Configs recovery not installed in adapter process');
	if ([adapter, owner].some(({ mountId }) => typeof mountId !== 'string' || !mountId.trim())) return unknown('missing mount identity');
	try {
		kill(pid, 0);
	} catch (error) {
		return unknown(error?.code === 'ESRCH' ? 'host PID is not alive' : 'host PID status unavailable');
	}
	if (![diskFingerprint, adapter.code, owner.code].every(validFingerprint)) return unknown('missing or invalid code fingerprint');
	const differs = (entry) => entry.code.combined !== diskFingerprint.combined || entry.code.packageVersion !== diskFingerprint.packageVersion;
	const drifted = [differs(adapter) && 'adapter', differs(owner) && 'General Configs recovery'].filter(Boolean);
	if (drifted.length) return { exitCode: 1, message: `DRIFT (${drifted.join(' and ')} fingerprint differs from disk; pid=${pid})` };
	return { exitCode: 0, message: `OK (pid=${pid}; init snapshot matches disk, plausible parity, not behavioral proof)` };
}
