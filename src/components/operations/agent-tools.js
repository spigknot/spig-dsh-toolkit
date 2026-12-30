/**
 * Profile-controlled native SPIG Ops agent tools (`off | readonly | full`)
 * and static cache-safe `systemPrompt.section` guidance.
 *
 * Tools are registered via `ctx.tools.register` with `isConcurrencySafe: () => true`
 * on read-only tools and NO `deferLoading` (so Claude always loads them).
 * Every optional parameter accepts `null` for OpenAI strict-schema compatibility.
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { replaceFile } from './lock.js';
import { readJson, refused, SeriesError } from './series.js';
import { locateInsideCwd } from './error-hydrate.js';
import { formatOutline, getFileOutline, OUTLINE_MAX_BYTES } from './outliners.js';
import { executeReadSlices } from './read-slices.js';
import { executeBatchSearch } from './batch-search.js';
import { buildWorkspaceSnapshot } from './session-snapshot.js';

const VERSION = 1;
export const VALID_PROFILES = new Set(['off', 'readonly', 'full']);

export const COMPACT_EFFICIENCY_RULES = [
	'SPIG Ops Efficiency Mode:',
	'- Explore with quick_outline (mode: "outline" or "skeleton") before broad file reads.',
	'- Use read_slices (symbols: ["path::fn,Class.method"] or lineRanges) to fetch multiple targeted bodies in 1 turn.',
	'- Use batch_search (type: text|regex|symbol|related|fuzzy|glob|git) to combine up to 8 independent lookups or read-only git checks in 1 call.',
	'- Batch independent read-only tool calls in parallel; prefer apply_patch for multi-file or multi-hunk edits.',
	'- Above 150k tokens or for batch image reviews, delegate visual inspection to a fresh subagent returning concise text findings.',
].join('\n');

export const FULL_EFFICIENCY_RULES = [
	COMPACT_EFFICIENCY_RULES,
	'- Use run_checks (checks: [{name, command}]) to run 2+ independent verification commands (tests, lint, typecheck, build) concurrently in 1 call with filtered output.',
].join('\n');

export function buildEfficiencyRules({ full = false, git = true } = {}) {
	if (git) return full ? FULL_EFFICIENCY_RULES : COMPACT_EFFICIENCY_RULES;
	const lines = [
		'SPIG Ops Efficiency Mode:',
		'- Explore with quick_outline (mode: "outline" or "skeleton") before broad file reads.',
		'- Use read_slices (symbols: ["path::fn,Class.method"] or lineRanges) to fetch multiple targeted bodies in 1 turn.',
		'- Use batch_search (type: text|regex|symbol|related|fuzzy|glob) to combine up to 8 independent lookups in 1 call.',
		'- Batch independent read-only tool calls in parallel; prefer apply_patch for multi-file or multi-hunk edits.',
		'- Above 150k tokens or for batch image reviews, delegate visual inspection to a fresh subagent returning concise text findings.',
	];
	if (full) {
		lines.push('- Use run_checks (checks: [{name, command}]) to run 2+ independent verification commands (tests, lint, typecheck, build) concurrently in 1 call with filtered output.');
	}
	return lines.join('\n');
}

function resolveCwd(ctx, exec) {
	if (typeof exec?.host?.cwd === 'string' && exec.host.cwd) return exec.host.cwd;
	const id = exec?.agent?.id;
	if (!id) return process.cwd();
	try {
		const session = ctx.get('sessions')?.get?.(id);
		if (typeof session?.header?.cwd === 'string' && session.header.cwd) return session.header.cwd;
	} catch { /* fallback */ }
	return process.cwd();
}

function loadPrefs(filePath) {
	try {
		const doc = readJson(filePath);
		if (doc?.version === VERSION && VALID_PROFILES.has(doc.profile) && typeof doc.snapshot === 'boolean') {
			return { profile: doc.profile, snapshot: doc.snapshot, problem: null };
		}
		if (Number.isSafeInteger(doc?.version) && doc.version > VERSION) {
			return { profile: 'off', snapshot: false, problem: 'newer' };
		}
		return { profile: 'off', snapshot: false, problem: 'invalid' };
	} catch (error) {
		if (refused(error)) throw error;
		if (error?.code === 'ENOENT') return { profile: 'off', snapshot: false, problem: null };
		return { profile: 'off', snapshot: false, problem: 'invalid' };
	}
}

export function createReadonlyToolDefinitions(ctx, { git = true } = {}) {
	const quickOutline = defineTool({
		name: 'quick_outline',
		description: 'Extract lexical symbol outlines or skeletons (with line ranges) for 1-12 files in one call.',
		parameters: {
			paths: { type: 'array', items: { type: 'string' }, required: true, description: 'Relative or absolute workspace file paths (max 12).' },
			mode: { oneOf: [{ type: 'string', enum: ['outline', 'skeleton'] }, { type: 'null' }], description: 'outline (default) or skeleton (signatures).' },
		},
		output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
		isConcurrencySafe: () => true,
		execute: async (args, exec) => {
			const cwd = resolveCwd(ctx, exec);
			const paths = Array.isArray(args?.paths) ? args.paths.slice(0, 12) : [];
			if (paths.length === 0) return 'No paths provided.';
			const mode = args?.mode === 'skeleton' ? 'skeleton' : 'outline';
			const blocks = [];
			for (const p of paths) {
				const resolved = locateInsideCwd(cwd, String(p ?? ''));
				if (!resolved) {
					blocks.push(`${p}: (not found, outside workspace, or restricted)`);
					continue;
				}
				if (resolved.size > OUTLINE_MAX_BYTES) {
					blocks.push(`${resolved.rel}: (too large to outline: ${(resolved.size / 1048576).toFixed(1)} MiB; use read_slices with lineRanges)`);
					continue;
				}
				blocks.push(formatOutline(resolved.rel, getFileOutline(resolved.realFile), { mode }));
			}
			return blocks.join('\n\n');
		},
	});

	const readSlices = defineTool({
		name: 'read_slices',
		description: 'Read targeted line slices, lineRanges (path:10-40), or symbol bodies (path::fn,Class.method) across multiple files in one call.',
		parameters: {
			slices: { oneOf: [{ type: 'array', items: { type: 'object', additionalProperties: false, properties: { file_path: { type: 'string', required: true }, offset: { type: 'integer' }, limit: { type: 'integer' } } } }, { type: 'null' }] },
			lineRanges: { oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }], description: 'Specs like "src/app.ts:10-40,90-120".' },
			symbols: { oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }], description: 'Specs like "src/app.ts::foo,Bar.baz".' },
		},
		output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
		isConcurrencySafe: () => true,
		execute: async (args, exec) => executeReadSlices(args, resolveCwd(ctx, exec)),
	});

	const searchTypes = git
		? ['text', 'regex', 'symbol', 'related', 'fuzzy', 'glob', 'git']
		: ['text', 'regex', 'symbol', 'related', 'fuzzy', 'glob'];
	const batchSearch = defineTool({
		name: 'batch_search',
		description: git
			? 'Run up to 8 independent queries (text, regex, symbol, related, fuzzy, glob, or read-only git) in one call.'
			: 'Run up to 8 independent queries (text, regex, symbol, related, fuzzy, or glob) in one call.',
		parameters: {
			queries: {
				type: 'array',
				required: true,
				items: {
					type: 'object',
					additionalProperties: false,
					properties: {
						type: { oneOf: [{ type: 'string', enum: searchTypes }, { type: 'null' }] },
						pattern: { oneOf: [{ type: 'string' }, { type: 'null' }] },
						path: { oneOf: [{ type: 'string' }, { type: 'null' }] },
						include: { oneOf: [{ type: 'string' }, { type: 'null' }] },
						outputMode: { oneOf: [{ type: 'string', enum: ['content', 'files_with_matches', 'count'] }, { type: 'null' }] },
						enclosing: { oneOf: [{ type: 'boolean' }, { type: 'null' }] },
						sortBy: { oneOf: [{ type: 'string', enum: ['mtime'] }, { type: 'null' }] },
					},
				},
			},
		},
		output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
		isConcurrencySafe: () => true,
		execute: async (args, exec) => executeBatchSearch(args, resolveCwd(ctx, exec), { git }),
	});

	return [quickOutline, readSlices, batchSearch];
}

export class AgentTools {
	#last = { profile: 'off', snapshot: false, problem: null };
	#disposers = [];
	#toolsScope = null;
	#promptScope = null;
	#extraFullFactories = [];
	#snapshotCwd = null;
	#capabilities = null;
	#unsubCapabilities = null;

	constructor(ctx, filePath, { extraFullFactories = [], snapshotCwd = null, capabilities = null } = {}) {
		this.ctx = ctx;
		this.filePath = filePath;
		this.#extraFullFactories = extraFullFactories;
		this.#snapshotCwd = snapshotCwd;
		this.#capabilities = capabilities;
		this.#read();
		if (typeof capabilities?.onChange === 'function') {
			this.#unsubCapabilities = capabilities.onChange(() => this.#sync());
		}

		ctx.inject(['tools'], (scope) => {
			this.#toolsScope = scope;
			this.#sync();
			scope.effect(() => () => {
				this.#clear();
				this.#toolsScope = null;
			}, 'SPIG Ops: native agent tools');
		});

		ctx.inject(['systemPrompt'], (scope) => {
			this.#promptScope = scope;
			this.#sync();
			scope.effect(() => () => {
				this.#clear();
				this.#promptScope = null;
			}, 'SPIG Ops: efficiency prompt section');
		});
	}

	#read() {
		try { return (this.#last = loadPrefs(this.filePath)); } catch { return this.#last; }
	}

	#clear() {
		const list = this.#disposers.splice(0);
		for (const dispose of list) {
			try { dispose?.(); } catch { /* ignore */ }
		}
	}

	#sync() {
		this.#clear();
		const { profile, snapshot } = this.#read();
		const caps = this.#capabilities?.snapshot?.() ?? null;
		const hasGit = caps ? caps.git : true;
		const canRunFull = caps ? caps.shell : true;
		const useFullExtras = profile === 'full' && canRunFull && this.#extraFullFactories.length > 0;

		if (profile !== 'off') {
			const toolsSvc = this.#toolsScope?.get?.('tools');
			if (toolsSvc && typeof toolsSvc.register === 'function') {
				const defs = createReadonlyToolDefinitions(this.#toolsScope, { git: hasGit });
				if (useFullExtras) {
					for (const factory of this.#extraFullFactories) {
						const extra = factory(this.#toolsScope);
						if (extra) defs.push(extra);
					}
				}
				for (const def of defs) {
					try {
						const dispose = toolsSvc.register(def);
						if (typeof dispose === 'function') this.#disposers.push(dispose);
					} catch {
						this.ctx.logger?.warn?.(`SPIG Ops: could not register tool ${def.name}.`);
					}
				}
			}
		}

		const promptSvc = this.#promptScope?.get?.('systemPrompt');
		if (promptSvc && typeof promptSvc.section === 'function') {
			if (profile !== 'off') {
				try {
					const dispose = promptSvc.section({
						name: 'spig-ops-efficiency',
						order: 85,
						interpolate: false,
						text: buildEfficiencyRules({ full: useFullExtras, git: hasGit }),
					});
					if (typeof dispose === 'function') this.#disposers.push(dispose);
				} catch {
					this.ctx.logger?.warn?.('SPIG Ops: could not register efficiency system prompt section.');
				}
			}
			if (snapshot === true) {
				const text = buildWorkspaceSnapshot(this.#snapshotCwd ?? process.cwd(), {
					android: caps?.android ?? false,
					git: hasGit,
					platform: caps?.platform ?? process.platform,
				});
				if (text) {
					try {
						const dispose = promptSvc.section({
							name: 'spig-ops-workspace-snapshot',
							order: 95,
							interpolate: false,
							text,
						});
						if (typeof dispose === 'function') this.#disposers.push(dispose);
					} catch {
						this.ctx.logger?.warn?.('SPIG Ops: could not register workspace snapshot section.');
					}
				}
			}
		}
	}

	status() {
		const state = this.#read();
		const caps = this.#capabilities?.snapshot?.() ?? null;
		const canRunFull = caps ? caps.shell : true;
		const fullActive = state.profile === 'full' && canRunFull && this.#extraFullFactories.length > 0;
		return {
			...state,
			available: Boolean(this.#toolsScope),
			activeTools: state.profile === 'off' ? [] : fullActive
				? ['quick_outline', 'read_slices', 'batch_search', 'run_checks']
				: ['quick_outline', 'read_slices', 'batch_search'],
		};
	}

	snapshotEnabled() {
		return this.#read().snapshot === true;
	}

	async setConfig({ profile, snapshot }) {
		const current = this.#read();
		const nextProfile = profile === undefined ? current.profile : profile;
		const nextSnapshot = snapshot === undefined ? current.snapshot : snapshot;
		if (!VALID_PROFILES.has(nextProfile) || typeof nextSnapshot !== 'boolean') {
			throw new SeriesError('operations/bad-request', 'Invalid agent tools configuration.');
		}
		try {
			await replaceFile(this.filePath, () => {
				if (loadPrefs(this.filePath).problem === 'newer') {
					throw new SeriesError('operations/read-only', 'The agent tools setting was written by a newer version.');
				}
				return JSON.stringify({ version: VERSION, profile: nextProfile, snapshot: nextSnapshot });
			});
		} catch (error) {
			if (error instanceof SeriesError) throw error;
			throw new SeriesError('operations/unavailable', 'The setting could not be saved.');
		}
		this.#sync();
		return this.status();
	}

	close() {
		this.#unsubCapabilities?.();
		this.#unsubCapabilities = null;
		this.#clear();
	}
}
