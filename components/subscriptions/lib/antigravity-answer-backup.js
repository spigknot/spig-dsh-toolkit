/**
 * Public-answer backup for the `antigravity` ACP route.
 *
 * When a turn ends with public text and issued NO tool call at all, the text
 * exists only in session history. If history is later compacted, truncated,
 * or misread, the person experiences "the answer was not saved, the file is
 * gone". This module persists that final public text to a stable
 * per-session-turn file inside the session's own ACP directory, so the answer
 * survives even when no deliverable was produced.
 *
 * Text produced alongside tool calls is deliberately excluded: it is often
 * an echo of tool results (prompt wrappers, archive quotes), not a final
 * answer, and turns with calls already have their own trail.
 *
 * This is NOT proof that a file mentioned in the answer was written: the
 * backup holds the turn's own public text, and says so in its header.
 *
 * Rules: never overwrite, never delete. The primary name is stable
 * (`agy-answer-t<N>.md`); on collision (a rebuilt turn that already stored
 * one) a `-rK` suffix is tried, then a UUID fallback — still with `wx`, so a
 * winner never clobbers an existing file. Pure module except for the injected
 * `writeFile`; everything here is unit-testable.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { writeFile as fsWriteFile } from 'node:fs/promises';

/** Stable file name of a turn's public-answer backup. */
export function publicAnswerFileName(turnNo) {
	const n = Number(turnNo);
	if (!Number.isSafeInteger(n) || n < 0) throw new TypeError(`Antigravity answer backup needs a non-negative integer turn, got ${String(turnNo)}`);
	return `agy-answer-t${n}.md`;
}

/**
 * Whether this turn's public text deserves a backup file: non-empty text and
 * zero tool calls observed in the step. Denials and empty answers never do.
 */
export function needsPublicAnswerBackup({ text, callNames }) {
	if (typeof text !== 'string' || text.trim().length === 0) return false;
	if ((callNames ?? []).length > 0) return false;
	return true;
}

/** File body: a header that states exactly what the file is, then the text. */
export function publicAnswerDocument({ turnNo, text }) {
	return [
		'# Antigravity public answer backup',
		'',
		`turn: ${Number(turnNo)}`,
		'This file holds the final public text of one Antigravity turn. It is not proof that any file mentioned in the text was written: this turn issued no tool calls, so the text itself is the deliverable and it is stored here.',
		'The same text is also in session history.',
		'',
		'---',
		'',
		String(text),
		'',
	].join('\n');
}

/**
 * Store the backup when warranted. Returns the stored path, or `undefined`
 * when no backup was needed. Never overwrites or deletes an existing file.
 * Failures (other than the name race, which falls back to `-rK` and then a
 * UUID name) propagate to the caller, which must treat them as best-effort
 * warnings, never as turn failures.
 */
export async function savePublicAnswerIfNeeded({ dir, turnNo, text, callNames, writeFile = fsWriteFile }) {
	if (!needsPublicAnswerBackup({ text, callNames })) return undefined;
	if (typeof dir !== 'string' || !path.isAbsolute(dir)) {
		throw new TypeError('Antigravity answer backup needs an absolute directory');
	}
	const body = publicAnswerDocument({ turnNo, text });
	const base = publicAnswerFileName(turnNo).replace(/\.md$/u, '');
	const candidates = [() => `${base}.md`];
	for (let retry = 2; retry <= 10; retry += 1) candidates.push(() => `${base}-r${retry}.md`);
	for (let uuidTries = 0; uuidTries < 3; uuidTries += 1) candidates.push(() => `${base}-${randomUUID().replace(/-/gu, '').slice(0, 12)}.md`);
	for (const nameOf of candidates) {
		const fileName = nameOf();
		const file = path.join(dir, fileName);
		try {
			await writeFile(file, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
			return { path: file, fileName, bytes: Buffer.byteLength(body, 'utf8') };
		} catch (error) {
			if (error?.code !== 'EEXIST') throw error;
		}
	}
	throw new Error('Antigravity answer backup could not find a free file name');
}
