// Fallback for the subscriptions lifecycle journal (A7/A9 T6). When
// subscriptions is present the loader returns its real logger so compaction
// diagnostics land in the same journal; when it is physically removed the
// mounts keep working with a silent logger and a local mount id.
import { randomBytes } from 'node:crypto';

export function newMountId() {
	return randomBytes(4).toString('hex');
}

export async function lifecycleLog() {}

let cachedJournal;
export async function loadCompactionJournal() {
	if (cachedJournal) return cachedJournal;
	try {
		const m = await import('../../components/subscriptions/lib/lifecycle-journal.js');
		cachedJournal = { lifecycleLog: m.lifecycleLog, newMountId: m.newMountId };
	} catch {
		// Keep a missing optional dependency local to this attempt.
		return { lifecycleLog, newMountId };
	}
	return cachedJournal;
}
