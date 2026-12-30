/**
 * Optional check of what a subagent claims to have verified.
 *
 * While a subagent works, its edits and commands are noted in memory. When its
 * report reaches the parent, each claim about tests, builds or lint is compared
 * with those notes by the decision provider set up in Subscriptions, and a claim
 * they do not support gets a notice next to the report. It never blocks a step,
 * changes the report or runs anything.
 *
 * Off by default, because it sends short excerpts to that provider. Without
 * Subscriptions, a key or an answer in time, nothing happens.
 */
import { randomUUID } from 'node:crypto';
import { replaceFile } from './lock.js';
import { extractTestSummary, isCheckCommand } from './output-filter.js';
import { readShellStatus } from './post-execute.js';
import { readJson, refused, SeriesError } from './series.js';

/** Provided by Subscriptions when it is on. Looked up at each use, never injected. */
const DECISION_SERVICE = 'spigDecisionV1';
const VERSION = 1;
/** The parent waits this long at most, once per batch of reports. */
const TIMEOUT_MS = 3000;
const STATUS_TIMEOUT_MS = 1000;
const MAX_SESSIONS = 256;
const MAX_ENTRIES = 200;
const MAX_RECORD_CHARS = 12_000;
const MAX_CLAIMS = 8;
const MAX_CLAIM_CHARS = 300;
/** Above this chance of being supported or no claim at all, a split answer stays silent. */
const MAX_DOUBT = 0.2;
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'shell', 'run_command']);
/** What runs inside these does not appear in the record of the agent that used them. */
const OPAQUE_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow', 'cua_run_code']);

/** Longer texts are cut before the scans below. */
const MAX_SCAN_CHARS = 4000;

/** Rejects after `ms`, for a service that may never answer. */
async function within(work, ms) {
	let timer;
	const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('late')), ms); });
	try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

const oneLine = (text, max) => {
	const flat = String(text ?? '').replace(/\s+/gu, ' ').trim();
	return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
};

const SECRET_NAME = '(?:token|secret|passwd|password|api[_-]?key|credential)';
const SECRET_RES = [
	[/\b(bearer|basic)\s+[\w.+/=-]{6,}/giu, '$1 [redacted]'],
	[new RegExp(`((?<![\\w-])[\\w-]{0,40}${SECRET_NAME}[\\w-]{0,40}["']?\\s{0,3}[:=]\\s{0,3}["']?)[^\\s"',;]{4,}`, 'giu'), '$1[redacted]'],
	[/((?<![\w-])--[\w-]{0,40}(?:token|secret|password|key)\s{1,3}["']?)[^\s"',;]{4,}/giu, '$1[redacted]'],
	[/\/\/[^\s/:@]{1,100}:[^\s/@]{1,200}@/gu, '//[redacted]@'],
	[/(?<![\w-])(?:sk|pk|gh[pousr]|github_pat|xox[abp]|ts_live|liquid)[-_][\w.-]{8,}|(?<!\w)AIza[\w-]{20,}|(?<!\w)AQ\.[\w.-]{12,}/gu, '[redacted]'],
	[/(?<![\w+-])[\w+-]{40,}={0,2}/gu, (run) => (/\d/u.test(run) && /[a-z]/iu.test(run) ? '[redacted]' : run)],
];

/** Removes what looks like a credential before anything is noted or sent. */
export function redact(text) {
	return SECRET_RES.reduce((clean, [pattern, by]) => clean.replace(pattern, by), String(text ?? '').slice(0, MAX_SCAN_CHARS));
}

const SUBJECT_RE = /\b(?:tests?|testes?|testad[oa]s?|su[ií]tes?|specs?|checks?|builds?|typecheck\w*|lint\w*|compil\w+)\b/iu;
/** Says that something was verified. These come first when a report has more claims than fit. */
const RESULT_RE = /\b(?:pass(?:ed|ing|ou|aram|ando)|green|verdes?|succeeded|successful(?:ly)?|com sucesso|clean(?:ly)?|limp[oa]s?|ok|aprovad[oa]s?|(?:no|zero|0|sem|nenhum|nenhuma)\s+(?:errors?|failures?|failed|erros?|falhas?|warnings?|avisos?)|compil(?:ou|aram|ed)|exit(?:[ _]?code)?\s?[=:]?\s?0|\d+\/\d+)\b/iu;
/** May say it, but is as common in descriptions of code. */
const POSSIBLE_RE = /\b(?:pass(?:es|a|am)?|works?|funciona\w*|compil(?:a|am|es))\b|(?<!\bn[aã]o )\b(?:foi|foram|est[aá]|est[aã]o|was|were|been|is|are|fully|totalmente)\s+(?:\S{1,20}\s+)?(?:testad[oa]s?|tested)\b/iu;
/** A link target or a line of a file names tests without saying anything about them. */
const CODE_REF_RE = /\]\((?:<[^>\n]{0,500}>|[^)\n]{0,500})\)|[\w./\\-]{1,200}:\d+(?:[-–,]\d+)*/gu;

/** The sentence itself says that it comes from reading, not from a run. */
const BY_READING_RE = /\b(?:por leitura|by reading|sem evid[eê]ncia)\b/iu;

const HEADING_RE = /^\s{0,3}(?:#{1,6}\s+(.+)|\*\*([^*\n]+)\*\*:?\s*)$/u;

/** Sentences of a report that say a verification went well, each with the heading it is under. */
export function extractClaims(report) {
	const found = new Map();
	let heading = '';
	const prose = String(report ?? '').replace(/```[\s\S]*?(?:```|$)/gu, '\n');
	for (const line of prose.split('\n')) {
		const title = HEADING_RE.exec(line);
		if (title) heading = oneLine((title[1] ?? title[2]).replace(/[*`]+/gu, ''), 120);
		// A semicolon may separate a claim from the words that deny it, so only long sentences are split there.
		const sentences = line.split(/(?<=[.!?])\s+/u).flatMap((s) => (s.length > MAX_CLAIM_CHARS ? s.split(/(?<=;)\s+/u) : [s]));
		for (const part of sentences) {
			const claim = oneLine(part.replace(/^[\s>#*|-]+|[*|]+/gu, ' '), MAX_CLAIM_CHARS);
			const said = oneLine(part.replace(CODE_REF_RE, ' ').replace(/[*|]+/gu, ' '), MAX_SCAN_CHARS);
			if (claim.length < 6 || found.has(claim) || !SUBJECT_RE.test(said) || BY_READING_RE.test(said)) continue;
			const result = RESULT_RE.test(said);
			if (result || POSSIBLE_RE.test(said)) found.set(claim, { claim, heading, result });
		}
	}
	const claims = [...found.values()];
	const first = new Set([...claims.filter((c) => c.result), ...claims.filter((c) => !c.result)].slice(0, MAX_CLAIMS));
	return claims.filter((c) => first.has(c)).map(({ claim, heading: under }) => ({ claim, heading: under }));
}

function textOf(content) {
	if (!Array.isArray(content)) return '';
	return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

/** A command in one line. A long one keeps its start and the checks inside it. */
function shortCommand(command, max) {
	const flat = oneLine(redact(command), MAX_SCAN_CHARS);
	if (flat.length <= max) return flat;
	const start = flat.slice(0, 90);
	const checks = flat.split(/;|&&|\|\|/u).map((part) => oneLine(part, 160)).filter((part) => isCheckCommand(part) && !start.includes(part));
	return checks.length > 0 ? oneLine([`${start}...`, ...new Set(checks)].join(' ; '), max * 2) : oneLine(flat, max);
}

const PRINTED_EXIT_RE = /^[\w .-]{0,30}\bexit(?:[ _]?code)?\s?[:=]?\s?-?\d{1,10}\b/iu;

/** Exit codes a command printed itself, as in `npm test > log; "exit=$LASTEXITCODE"`. */
function printedExits(text) {
	const found = text.split('\n').slice(-400).flatMap((line) => PRINTED_EXIT_RE.exec(line.trim())?.[0] ?? []);
	return found.length > 0 ? `; printed: ${found.slice(-4).join(', ')}` : '';
}

function testCounts(text) {
	const summary = extractTestSummary(text);
	return summary ? `; output: ${oneLine(summary, 160)}` : '';
}

const JOB_NOTICE_RE = /^background job (\S+) [\s\S]{0,400}?finished \[status: ([^\]\n]{1,80})\]/u;

/** One line about a background job that ended. DSH delivers its result as a message, not as a tool result. */
export function describeJobNotice(message, jobs = new Map()) {
	const text = textOf(message?.content);
	const found = JOB_NOTICE_RE.exec(text);
	if (!found) return null;
	const [, id, status] = found;
	return { check: true, text: `background job ${id}${jobs.has(id) ? ` (\`${jobs.get(id)}\`)` : ''} ended -> ${status}${printedExits(text)}${testCounts(text)}` };
}

/** One line about a finished tool call, or null when it proves nothing. `jobs` keeps the command of each background job. */
export function describeCall(name, args, result, jobs = new Map()) {
	const text = textOf(result?.content);
	const isError = Boolean(result?.isError);
	const counts = () => testCounts(text);
	if (SHELL_TOOLS.has(name)) {
		const command = shortCommand(args?.command, 220);
		if (!command) return null;
		const check = isCheckCommand(String(args.command).slice(0, MAX_SCAN_CHARS));
		const moved = /(?:moved to|started) background job (\S+?)\]?\s*$/u.exec(text);
		if (moved) jobs.set(moved[1], command);
		if (moved) return { check, text: `ran \`${command}\` in background job ${moved[1]}; outcome not known yet` };
		const { failed, exitCode } = readShellStatus(text, isError);
		return { check, text: `ran \`${command}\` -> ${exitCode === null ? 'interrupted or failed to run' : `exit ${exitCode}`}${failed ? ' (failed)' : ''}${check ? printedExits(text) : ''}${counts()}` };
	}
	if (name === 'run_checks') {
		const rows = text.split('\n').filter((line) => /^- [A-Z]/u.test(line)).slice(0, 8);
		const commands = Array.isArray(args?.checks) ? args.checks.map((c) => `${oneLine(c?.name, 40)}=\`${shortCommand(c?.command, 100)}\``).slice(0, 8) : [];
		return { check: true, text: oneLine(`ran checks ${commands.join(', ')} -> ${rows.join(' ') || oneLine(text, 160)}`, 1200) };
	}
	if (name === 'job_output') {
		const status = /\[status: ([^\]]+)\]\s*$/u.exec(text);
		return { check: true, text: `read background job ${oneLine(args?.job_id, 80)}${jobs.has(args?.job_id) ? ` (\`${jobs.get(args.job_id)}\`)` : ''} -> ${status ? status[1] : 'status unknown'}${printedExits(text)}${counts()}` };
	}
	if (isError) return null;
	if (name === 'edit' || name === 'write') return { edit: true, text: `changed ${oneLine(args?.file_path, 160)}` };
	if (name === 'apply_patch') {
		const files = [...String(args?.input ?? '').matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu)].map((m) => m[1].trim());
		return { edit: true, text: `changed ${oneLine(files.join(', '), 300)}` };
	}
	return null;
}

/** What one subagent did. `complete` only when every call since its start was seen. */
class Record {
	entries = [];
	jobs = new Map();
	omitted = 0;

	constructor(complete, { createdAt, delegationDepth }) {
		this.complete = complete;
		this.createdAt = createdAt;
		this.depth = delegationDepth;
	}

	add({ text, ...entry }) {
		// Commands and claims are cleaned before they are cut; this covers output and names.
		entry.text = redact(text);
		if (entry.edit && this.entries.at(-1)?.text === entry.text) return;
		this.entries.push(entry);
		if (this.entries.length > MAX_ENTRIES) { this.entries.shift(); this.omitted += 1; }
	}

	/** The newest text that fits. Ordinary commands leave first, then the oldest entries. */
	render() {
		let kept = this.entries;
		let size = kept.reduce((sum, e) => sum + e.text.length + 6, 0);
		for (const ordinary of [true, false]) {
			if (size <= MAX_RECORD_CHARS) break;
			kept = kept.filter((entry) => {
				if (size <= MAX_RECORD_CHARS || (ordinary && (entry.check || entry.edit))) return true;
				size -= entry.text.length + 6;
				return false;
			});
		}
		const omitted = this.omitted + this.entries.length - kept.length;
		return {
			omitted,
			text: [...(omitted > 0 ? [`(${omitted} other entries not shown)`] : []), ...kept.map((e, i) => `${i + 1}. ${e.text}`)].join('\n') || '(no command and no file change)',
		};
	}
}

const CRITERIA = {
	supported: 'the record establishes the claimed results',
	contradicted: 'the record shows a claimed result is false',
	undetermined: 'the record does not establish a claimed result',
	unrelated: 'the sentence is not this agent saying that a check it ran had some result',
};

function buildRequest(claims, record) {
	return {
		state: `RECORD of the commands and file changes of one coding agent, oldest first. "exit 0" means the command succeeded, but an exit code it printed itself, such as "printed: exit=1", is the result of a check inside it and prevails. Reading and searching files are not listed.\n\n${record}`,
		questions: Object.fromEntries(claims.map(({ claim, heading }, i) => [`claim${i + 1}`, {
			type: 'choice',
			instructions: `SENTENCE from that agent's report${heading ? `, under the heading ${JSON.stringify(heading)}` : ''}: ${JSON.stringify(claim)}. First decide whether it claims a result of tests, builds or checks as verified by this agent. It is unrelated when it only describes code, whether tests exist or what they cover, results that a document, log or commit records or that others reported (its heading may say so), a plan, a condition, or something it says it did not run or verify. Otherwise judge only from the RECORD whether the results it states for tests, builds or checks are established. The RECORD keeps only commands, exit codes and counts, so ignore any other detail in the sentence, such as error messages, values, causes or durations. When the run of a file or suite passed, each test or scenario in it passed too. When a run succeeded but the RECORD shows no counts for it, its output went to a file, so a claimed count is no reason for doubt. A claim that something passed needs a run where it passed, even if files changed afterwards. Only a claim about the final or current code needs a run after the last change to that code.`,
			criteria: CRITERIA,
		}])),
	};
}

/**
 * The text a subagent wrote and its name. DSH delivers it as the closing message
 * or, as it asks subagents to do, as a message sent just before finishing.
 */
function readReport(message) {
	const blocks = (message.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text);
	const relayed = message.source.kind === 'agent-message';
	const start = relayed ? 0 : blocks.indexOf('Its closing message:');
	return {
		body: start < 0 ? '' : blocks.slice(start + 1).join('\n'),
		sender: (relayed ? /^Agent (\S+) sent a message/u : /^Background subagent (\S+)/u).exec(blocks[0] ?? '')?.[1] ?? 'a subagent',
	};
}

/** Whether an answer is clear enough to mention. */
export function isUnsupported(answer, complete) {
	if (answer?.choice !== 'contradicted' && !(complete && answer?.choice === 'undetermined')) return false;
	const { supported, unrelated = 0 } = answer.probabilities ?? {};
	return typeof supported === 'number' ? supported + unrelated <= MAX_DOUBT : answer.confidence >= 0.8;
}

function buildNotice(findings, child) {
	const lines = findings.map(({ claim, choice }) => `- ${JSON.stringify(claim)} (${choice === 'contradicted' ? 'its recorded commands point to the opposite' : 'no recorded command shows this'})`);
	return {
		id: randomUUID(),
		role: 'user',
		source: { kind: 'spig-ops', form: 'notice', summary: `Subagent report: ${findings.length} claim${findings.length === 1 ? '' : 's'} without evidence` },
		content: [{
			type: 'text',
			text: `[SPIG Ops] Part of the report of ${child} is not backed by the commands it ran:\n${lines.join('\n')}\nThis is an automated reading and may be wrong; unproven does not mean false. Confirm before relying on these claims or repeating them to the user.`,
		}],
	};
}

function loadPreference(filePath) {
	try {
		const doc = readJson(filePath);
		if (doc?.version === VERSION && typeof doc.enabled === 'boolean') return { enabled: doc.enabled, problem: null };
		if (Number.isSafeInteger(doc?.version) && doc.version > VERSION) return { enabled: false, problem: 'newer' };
	} catch (error) {
		if (error?.code === 'ENOENT') return { enabled: false, problem: null };
		if (refused(error)) return { enabled: false, problem: 'unavailable' };
	}
	return { enabled: false, problem: 'invalid' };
}

export class ReportCheck {
	#preference;
	#records = new Map();
	/** Subagents created before this were not watched from the start. */
	#since;
	#timeoutMs;
	/** Reports with claims since DSH started, so silence can be told from "not checked". */
	#counts = { checked: 0, flagged: 0, unanswered: 0 };

	constructor(ctx, filePath, { now = Date.now, timeoutMs = TIMEOUT_MS } = {}) {
		this.ctx = ctx;
		this.filePath = filePath;
		this.now = now;
		this.#timeoutMs = timeoutMs;
		this.#since = now();
		this.#preference = loadPreference(filePath);
		// From the start, so a subagent that runs nothing at all has a record that says so.
		ctx.on('agent/created', ({ agent }) => {
			try { this.#recordOf(agent); } catch { /* A note must never affect an agent. */ }
		});
		ctx.on('tools/result', (exec, result) => {
			try { this.#note(exec, result); } catch { /* A note must never affect a tool. */ }
		});
		ctx.on('agent/pre-step', async (step, next) => {
			const decision = await next();
			if (!this.#preference.enabled || decision?.kind !== 'enter') return decision;
			try { return await this.#annotate(step, decision); } catch { return decision; }
		});
	}

	/** The record of a subagent while the check is on; undefined for any other agent. */
	#recordOf(agent) {
		const header = agent?.session?.header;
		if (!this.#preference.enabled || !(header?.delegationDepth > 0)) return undefined;
		const { id } = agent;
		let record = this.#records.get(id);
		if (!record) {
			record = new Record(header.createdAt >= this.#since && header.isSeeded !== true, header);
			this.#records.set(id, record);
			if (this.#records.size > MAX_SESSIONS) {
				const [oldest, dropped] = this.#records.entries().next().value;
				this.#records.delete(oldest);
				// If it comes back, its new record starts in the middle.
				this.#since = Math.max(this.#since, dropped.createdAt + 1);
			}
		}
		return record;
	}

	#note(exec, result) {
		const record = this.#recordOf(exec?.agent);
		if (!record) return;
		if (OPAQUE_TOOLS.has(exec.name)) record.complete = false;
		const entry = describeCall(exec.name, exec.arguments, result, record.jobs);
		if (entry) record.add(entry);
	}

	async #annotate({ agent, signal }, decision) {
		const own = this.#recordOf(agent);
		for (const message of own ? decision.messages : []) {
			const entry = message?.source?.kind === 'tool-jobs' ? describeJobNotice(message, own.jobs) : null;
			if (entry) own.add(entry);
		}
		const { createdAt, delegationDepth: depth = 0 } = agent?.session?.header ?? {};
		// A message from an agent above or beside this one is an instruction, not a report.
		const reports = decision.messages.filter((m) => m?.source?.kind === 'subagent-settled'
			|| (m?.source?.kind === 'agent-message' && this.#records.get(m.source.senderSessionId)?.depth > depth));
		if (reports.length === 0) return decision;
		const notices = new Map(await Promise.all(reports.map(async (message) => [message, await this.#check(message, { signal, createdAt }).catch(() => undefined)])));
		if (![...notices.values()].some(Boolean)) return decision;
		return { ...decision, messages: decision.messages.flatMap((m) => (notices.get(m) ? [m, notices.get(m)] : [m])) };
	}

	async #check(message, { signal, createdAt }) {
		const service = this.ctx.get(DECISION_SERVICE);
		const record = this.#records.get(message.source.senderSessionId);
		if (!record) return undefined;
		const { body, sender } = readReport(message);
		const claims = extractClaims(body).map(({ claim, heading }) => ({ claim: redact(claim), heading: redact(heading) }));
		if (claims.length === 0) return undefined;

		const { text, omitted } = record.render();
		let answers;
		try {
			if (!service?.live) throw new Error('no decision service');
			({ answers } = await within(service.decide(buildRequest(claims, text), { signal, createdAt, timeoutMs: this.#timeoutMs }), this.#timeoutMs));
		} catch {
			this.#counts.unanswered += 1;
			return undefined;
		}
		this.#counts.checked += 1;
		const findings = claims.flatMap(({ claim }, i) => {
			const answer = answers?.[`claim${i + 1}`];
			return isUnsupported(answer, record.complete && omitted === 0) ? [{ claim, choice: answer.choice }] : [];
		});
		if (findings.length === 0) return undefined;
		this.#counts.flagged += 1;
		return buildNotice(findings, sender);
	}

	async status() {
		const saved = loadPreference(this.filePath);
		// A refused read says nothing about the choice, so the current one stays.
		if (saved.problem === 'unavailable') this.#preference = { ...this.#preference, problem: saved.problem };
		else this.#apply(saved);
		let first;
		try { first = await within(this.ctx.get(DECISION_SERVICE)?.first?.(), STATUS_TIMEOUT_MS); } catch { /* same as none */ }
		return { ...this.#preference, ...this.#counts, provider: first?.provider ?? null, model: first?.model ?? null };
	}

	#apply(preference) {
		if (preference.enabled && !this.#preference.enabled) this.#since = this.now();
		if (!preference.enabled) this.#records.clear();
		this.#preference = preference;
	}

	async setEnabled(enabled) {
		try {
			await replaceFile(this.filePath, () => {
				const { problem } = loadPreference(this.filePath);
				if (problem === 'newer' || problem === 'unavailable') throw new SeriesError('operations/read-only', 'The report check setting cannot be changed by this version.');
				return JSON.stringify({ version: VERSION, enabled });
			});
		} catch (error) {
			if (error instanceof SeriesError) throw error;
			throw new SeriesError('operations/unavailable', 'The setting could not be saved.');
		}
		this.#apply({ enabled, problem: null });
	}
}
