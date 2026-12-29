/**
 * Runtime host capability detection for Spig Ops (Windows, Android/Termux, Linux, macOS).
 *
 * Detects what the running DSH Host actually supports (PowerShell guard, shell executor,
 * git CLI, Antigravity transport, and safe workspace snapshot root) so Android and other
 * constrained hosts get the maximum safe subset of Spig Ops without desktop-only noise.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, parse, resolve } from 'node:path';

const PROJECT_MARKERS = [
	'.git',
	'package.json',
	'pyproject.toml',
	'Cargo.toml',
	'go.mod',
	'Makefile',
	'CMakeLists.txt',
	'pom.xml',
	'build.gradle',
	'build.gradle.kts',
	'pubspec.yaml',
	'composer.json',
	'Gemfile',
	'README.md',
];

const ANDROID_SYSTEM_ROOT_RE = /^\/(?:system|vendor|proc|sys|apex|dev|acct|odm|product|system_ext)(?:\/|$)/u;
const ANDROID_APP_DATA_RE = /^\/data\/(?:data|user(?:_de)?\/\d+)\/[^/]+(?:\/|$)/u;

export function isAndroidHost({ platform = process.platform, env = process.env } = {}) {
	if (platform === 'android') return true;
	if (!env || typeof env !== 'object') return false;
	return Boolean(env.ANDROID_ROOT || env.ANDROID_DATA || env.TERMUX_VERSION);
}

export function probeCommand(cmd, args, { env = process.env, timeoutMs = 1500 } = {}) {
	try {
		execFileSync(cmd, args, {
			stdio: 'ignore',
			timeout: timeoutMs,
			env,
		});
		return true;
	} catch {
		return false;
	}
}

export function hasUsableShell(ctx) {
	try {
		const shell = ctx?.get?.('shell');
		return Boolean(shell && typeof shell.resolve === 'function' && typeof shell.execute === 'function');
	} catch {
		return false;
	}
}

export function hasProjectMarker(dir) {
	for (const marker of PROJECT_MARKERS) {
		try {
			if (existsSync(join(dir, marker))) return true;
		} catch { /* ignore */ }
	}
	return false;
}

/**
 * Returns true when `cwd` is a reasonable project/workspace root for a static snapshot.
 * Always rejects filesystem roots (`/` or `C:\`). On Android, also rejects OS system
 * folders and app-private data roots unless they contain a real project marker.
 */
export function isSafeSnapshotCwd(cwd, { android = false, platform = process.platform } = {}) {
	if (typeof cwd !== 'string' || !cwd.trim()) return false;
	const normalized = cwd.replace(/\\/g, '/');
	// Catch POSIX root even when unit-tested on Windows.
	if (normalized === '/' || /^[A-Za-z]:\/?$/u.test(normalized)) return false;
	try {
		const abs = resolve(cwd);
		if (abs === parse(abs).root) return false;
	} catch {
		return false;
	}
	if (android || platform === 'android') {
		if (ANDROID_SYSTEM_ROOT_RE.test(normalized)) return false;
		if (ANDROID_APP_DATA_RE.test(normalized) && !hasProjectMarker(cwd)) return false;
	}
	return true;
}

export function probeAntigravityAvailable({ android = false, env = process.env, probe = probeCommand } = {}) {
	// Desktop hosts always expose the Antigravity card so users can configure it before installing `agy`.
	if (!android) return true;
	if (env?.AGY_BIN || env?.ANTIGRAVITY_CLI) return true;
	return probe('agy', ['--version'], { env, timeoutMs: 1200 });
}

/**
 * Live host capability tracker for Spig Ops.
 * Static probes (`platform`, `git`, `antigravity`) run once; `shell` tracks Cordis service lifecycle.
 */
export function createHostCapabilities(ctx, options = {}) {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const windows = platform === 'win32';
	const android = isAndroidHost({ platform, env });
	const probe = options.probe ?? probeCommand;
	const git = typeof options.hasGit === 'boolean'
		? options.hasGit
		: probe('git', ['--version'], { env: { ...env, GIT_CONFIG_COUNT: '0' } });
	const antigravity = typeof options.hasAntigravity === 'boolean'
		? options.hasAntigravity
		: probeAntigravityAvailable({ android, env, probe });

	const listeners = new Set();
	const notify = () => {
		for (const fn of [...listeners]) {
			try { fn(); } catch { /* isolate listener failures */ }
		}
	};

	let shellMounted = typeof options.hasShell === 'boolean' ? options.hasShell : hasUsableShell(ctx);
	const fixedShell = typeof options.hasShell === 'boolean';

	if (!fixedShell && typeof ctx?.inject === 'function') {
		ctx.inject(['shell'], (scope) => {
			shellMounted = hasUsableShell(scope);
			notify();
			scope.effect(() => () => {
				shellMounted = false;
				notify();
			}, 'SPIG Ops: shell capability watch');
		});
	}

	const getSnapshotCwd = () => {
		if (typeof options.snapshotCwd === 'string') return options.snapshotCwd;
		try { return process.cwd(); } catch { return ''; }
	};

	return {
		snapshot() {
			const shell = fixedShell ? shellMounted : (shellMounted || hasUsableShell(ctx));
			const snapshot = typeof options.hasSnapshot === 'boolean'
				? options.hasSnapshot
				: isSafeSnapshotCwd(getSnapshotCwd(), { android, platform });
			return { platform, windows, android, antigravity, shell, git, snapshot };
		},
		onChange(fn) {
			if (typeof fn !== 'function') return () => {};
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		close() {
			listeners.clear();
		},
	};
}
