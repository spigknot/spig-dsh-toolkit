/**
 * Opt-in compact workspace snapshot (top-level layout + read-only git summary).
 * Computed once when enabled so it stays static across turns (cache-safe).
 */
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { isSafeSnapshotCwd } from './capabilities.js';

const SKIP_ENTRIES = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', 'target', '__pycache__', '.venv', 'venv', 'coverage', '.cache']);
const MAX_ENTRIES = 40;
const MAX_SNAPSHOT_CHARS = 1800;

function runGitReadOnly(cwd, args) {
	try {
		return execFileSync(
			'git',
			['-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'gpg.program=false', ...args],
			{ cwd, encoding: 'utf8', timeout: 3000, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_CONFIG_COUNT: '0' } },
		).trim();
	} catch {
		return '';
	}
}

export function buildWorkspaceSnapshot(cwd, { android = false, git = true, platform = process.platform } = {}) {
	if (!isSafeSnapshotCwd(cwd, { android, platform })) return '';
	let entries = [];
	try {
		entries = readdirSync(cwd, { withFileTypes: true })
			.filter((e) => !SKIP_ENTRIES.has(e.name))
			.map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
			.sort();
	} catch {
		return '';
	}

	const lines = ['Workspace Snapshot (opt-in, static):'];
	const shown = entries.slice(0, MAX_ENTRIES);
	lines.push(`Top-level (${entries.length}): ${shown.join(', ')}${entries.length > shown.length ? `, ... (+${entries.length - shown.length})` : ''}`);

	if (git) {
		const status = runGitReadOnly(cwd, ['status', '--short', '-b']);
		if (status) {
			const stLines = status.split(/\r?\n/u);
			lines.push(`Git: ${stLines[0]}`);
			if (stLines.length > 1) {
				const dirty = stLines.slice(1, 13);
				lines.push(`Changed (${stLines.length - 1}): ${dirty.join('; ')}${stLines.length - 1 > dirty.length ? '; ...' : ''}`);
			}
		}

		const recent = runGitReadOnly(cwd, ['log', '-n', '5', '--oneline']);
		if (recent) {
			lines.push('Recent commits:');
			for (const row of recent.split(/\r?\n/u).slice(0, 5)) lines.push(`  ${row}`);
		}
	}

	const text = lines.join('\n');
	return text.length > MAX_SNAPSHOT_CHARS ? `${text.slice(0, MAX_SNAPSHOT_CHARS - 20)}\n[... truncated]` : text;
}
