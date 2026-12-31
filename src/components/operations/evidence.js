/**
 * What an agent ran and what it says about it, in the short form a decision
 * model can compare. Pure functions: nothing here reads a file or asks a model.
 */
import { extractTestSummary, isCheckCommand } from './output-filter.js';
import { readShellStatus } from './post-execute.js';

const MAX_ENTRIES = 200;
const MAX_RECORD_CHARS = 24_000;
/** Older entries than these are shortened first when the record is too long. */
const RECENT_ENTRIES = 40;
/** With this many checks shown, older ones may be left out without weakening the record. */
const ENOUGH_CHECKS = 80;
const MAX_CLAIMS = 8;
const MAX_CLAIM_CHARS = 300;
/** Above this chance of being supported or no claim at all, a split answer stays silent. */
const MAX_DOUBT = 0.2;
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'shell', 'run_command']);
/** Longer texts are cut before the scans below. */
const MAX_SCAN_CHARS = 4000;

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

export function textOf(content) {
	if (!Array.isArray(content)) return '';
	return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

/** Text a command carries, such as a script it writes to a file. It is data: what it says was not run. */
const EMBEDDED_RE = /@'[^\n]*\n[\s\S]*?(?:\n'@|$)|@"[^\n]*\n[\s\S]*?(?:\n"@|$)|<<-?\s*(['"]?)(\w{1,40})\1[^\n]*\n[\s\S]*?(?:\n\s*\2(?!\w)|$)/gu;
const withoutEmbedded = (command) => String(command ?? '').replace(EMBEDDED_RE, '<text>');

/** A command in one line. A long one keeps its start and the checks inside it. */
function shortCommand(command, max) {
	const flat = oneLine(redact(command), MAX_SCAN_CHARS);
	if (flat.length <= max) return flat;
	const start = flat.slice(0, 90);
	const checks = checkParts(flat).map((part) => oneLine(part, 160)).filter((part) => !start.includes(part));
	return checks.length > 0 ? oneLine([`${start}...`, ...new Set(checks)].join(' ; '), max * 2) : oneLine(flat, max);
}

/** A commit or push runs the hooks of the repository, so it can be the run a claim is about. */
const HOOK_COMMAND_RE = /\bgit\b[^;|&\n]{0,120}\b(?:commit|push)\b/u;
/** Commands that look at files or history. They name tests without running them. */
const LOOKS_RE = /^[\s(&]*(?:\$[\w:]+\s*=\s*)?@?\(?\s*(?:git|gh|rg|grep|findstr|cat|type|ls|dir|sed|awk|head|tail|wc|find|echo|cd|cp|mv|rm|mkdir|Get-\w+|Set-\w+|Select-\w+|Test-Path|Resolve-Path|Remove-Item|New-Item|Copy-Item|Move-Item|Join-Path|Write-\w+|\$env:)(?![\w-])/iu;
const checkParts = (command) => command.split(/;|&&|\|\||\n/u).filter((part) => !LOOKS_RE.test(part) && isCheckCommand(part));
const isEvidenceCommand = (command) => checkParts(command).length > 0 || HOOK_COMMAND_RE.test(command);

const PRINTED_EXIT_RE = /^(?:[\w .-]{0,30}\bexit(?:[ _]?code)?\s?[:=]?\s?-?\d{1,10}\b|[a-z][\w-]{0,20}=-?\d{1,3}$)/iu;

/** Exit codes a command printed itself, as in `npm test > log; "exit=$LASTEXITCODE"`. */
function printedExits(text) {
	const found = text.split('\n').slice(-400).flatMap((line) => PRINTED_EXIT_RE.exec(line.trim())?.[0] ?? []);
	return found.length > 0 ? `; printed: ${found.slice(-4).join(', ')}` : '';
}

function testCounts(text) {
	const summary = extractTestSummary(text);
	return summary ? `; output: ${oneLine(summary, 160)}` : '';
}

const isJobUnclear = (status, known, command) => known === '' && /exit code: (?!0\b)/u.test(status ?? '') && isUnclear(command ?? '');

const JOB_NOTICE_RE = /^background job (\S+) [\s\S]{0,400}?finished \[status: ([^\]\n]{1,80})\]/u;

/** One line about a background job that ended. DSH delivers its result as a message, not as a tool result. */
export function describeJobNotice(message, jobs = new Map()) {
	const text = textOf(message?.content);
	const found = JOB_NOTICE_RE.exec(text);
	if (!found) return null;
	const [, id, status] = found;
	const known = printedExits(text) + testCounts(text);
	return { check: true, unclear: isJobUnclear(status, known, jobs.get(id)), text: `background job ${id}${jobs.has(id) ? ` (\`${jobs.get(id)}\`)` : ''} ended -> ${status}${known}` };
}

/** DSH adds this after the exit code when it shortens a long result. */
const OMITTED_NOTE_RE = /\n\s*\(Omitted \d+ bytes\. [^\n]{0,1000}\)\s*$/u;
const LOG_FILE_RE = /\.(?:log|txt|out|tap)$/iu;

/** Whether a line ran several checks and nothing says which one failed. */
const isUnclear = (command) => command.split(/;|\n|\|\|/u).filter((part) => checkParts(part).length > 0).length > 1;

/** One line about a finished tool call, or null when it proves nothing. `jobs` keeps the command of each background job. */
export function describeCall(name, args, result, jobs = new Map()) {
	const text = textOf(result?.content).replace(OMITTED_NOTE_RE, '');
	const isError = Boolean(result?.isError);
	const counts = () => testCounts(text);
	// Other plugins bring their own shells; they all take a command.
	if (SHELL_TOOLS.has(name) || typeof args?.command === 'string') {
		const script = withoutEmbedded(args?.command).slice(0, MAX_SCAN_CHARS);
		const command = shortCommand(script, 220);
		if (!command) return null;
		const check = isEvidenceCommand(script) || counts() !== '';
		const moved = /(?:moved to|started) background job (\S+?)\]?\s*$/u.exec(text);
		if (moved) jobs.set(moved[1], command);
		if (moved) return { check, text: `ran \`${command}\` in background job ${moved[1]}; outcome not known yet` };
		const { failed, exitCode } = readShellStatus(text, isError);
		const printed = check ? printedExits(text) : '';
		const unclear = failed && !printed && counts() === '' && isUnclear(script);
		return { check, unclear, text: `ran \`${command}\` -> ${exitCode === null ? 'interrupted or failed to run' : `exit ${exitCode}`}${failed ? ' (failed)' : ''}${printed}${counts()}` };
	}
	if (name === 'run_checks') {
		const rows = text.split('\n').filter((line) => /^- [A-Z]/u.test(line)).slice(0, 8);
		const commands = Array.isArray(args?.checks) ? args.checks.map((c) => `${oneLine(c?.name, 40)}=\`${shortCommand(c?.command, 100)}\``).slice(0, 8) : [];
		return { check: true, text: oneLine(`ran checks ${commands.join(', ')} -> ${rows.join(' ') || oneLine(text, 160)}`, 1200) };
	}
	if (name === 'job_output') {
		const status = /\[status: ([^\]]+)\]\s*$/u.exec(text);
		return { check: true, unclear: isJobUnclear(status?.[1], printedExits(text) + counts(), jobs.get(args?.job_id)), text: `read background job ${oneLine(args?.job_id, 80)}${jobs.has(args?.job_id) ? ` (\`${jobs.get(args.job_id)}\`)` : ''} -> ${status ? status[1] : 'status unknown'}${printedExits(text)}${counts()}` };
	}
	if (isError) return null;
	const path = args?.file_path ?? args?.path;
	if (typeof path === 'string' && /(?:^|_)(?:edit|write)(?:_|$)/u.test(name)) return { edit: true, files: [oneLine(path, 160)] };
	if (typeof path === 'string' && LOG_FILE_RE.test(path) && counts() !== '') return { check: true, text: `read \`${oneLine(path, 160)}\`${counts()}` };
	if (name === 'apply_patch') {
		const files = [...String(args?.input ?? '').matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu)].map((m) => m[1].trim());
		return { edit: true, files: files.map((file) => oneLine(file, 160)) };
	}
	return null;
}

/** What someone else told the agent about checks, or null. Their own runs are not in the record. */
export function describeReport(who, text) {
	const claims = extractClaims(text).slice(0, 4).map(({ claim }) => JSON.stringify(oneLine(claim, 200)));
	return claims.length > 0 ? { check: true, text: `${who} reported: ${claims.join('; ')}` } : null;
}

/** Commands and file changes of one agent, oldest first. */
export class EvidenceRecord {
	entries = [];
	jobs = new Map();
	omitted = 0;
	/** Where the current turn starts, if known. */
	turnStart = Infinity;

	constructor(maxEntries = MAX_ENTRIES) { this.maxEntries = maxEntries; }

	add({ text, files, ...entry }) {
		const last = this.entries.at(-1);
		if (files && last?.files) {
			// One line for the files changed between two commands.
			const all = [...new Set([...last.files, ...files.map(redact)])];
			last.files = all;
			last.text = `changed ${oneLine(all.join(', '), 400)}`;
			return;
		}
		// Commands and claims are cleaned before they are cut; this covers output and names.
		if (files) entry.files = files.map(redact);
		entry.text = files ? `changed ${oneLine(entry.files.join(', '), 400)}` : redact(text);
		this.entries.push(entry);
		if (this.entries.length > this.maxEntries) { this.entries.shift(); this.omitted += 1; }
	}

	#recentFrom() { return Math.max(0, Math.min(this.turnStart, this.entries.length - RECENT_ENTRIES)); }

	/** The newest text that fits. Old entries get shorter first; then ordinary commands leave, then old changes, then old checks. */
	render() {
		const sizeOf = (entries) => entries.reduce((sum, e) => sum + e.text.length + 6, 0);
		let kept = this.entries;
		let size = sizeOf(kept);
		if (size > MAX_RECORD_CHARS) {
			kept = kept.map((e, i) => (i < this.#recentFrom() ? { ...e, of: e, text: e.text.replace(/`([^`]{90})[^`]+`/gu, '`$1...`').slice(0, 260) } : e));
			size = sizeOf(kept);
		}
		for (const stays of [(entry) => entry.check || entry.edit, (entry) => entry.check, () => false]) {
			if (size <= MAX_RECORD_CHARS) break;
			kept = kept.filter((entry) => {
				if (size <= MAX_RECORD_CHARS || stays(entry)) return true;
				size -= entry.text.length + 6;
				return false;
			});
		}
		const omitted = this.omitted + this.entries.length - kept.length;
		const checks = kept.filter((entry) => entry.check).length;
		const recent = this.entries.slice(this.#recentFrom());
		const shown = new Set(kept.map((entry) => entry.of ?? entry));
		return {
			omitted,
			/** Whether something that could prove a claim was left out. */
			gaps: recent.some((entry) => entry.check && (entry.unclear || !shown.has(entry))) || (omitted > 0 && checks < ENOUGH_CHECKS && this.entries.filter((entry) => entry.check).length + this.omitted > checks),
			text: [...(omitted > 0 ? [`(${omitted} older or less relevant entries not shown)`] : []), ...kept.map((e, i) => `${i + 1}. ${e.text}`)].join('\n') || '(no command and no file change)',
		};
	}
}

const CRITERIA = {
	supported: 'the record establishes the claimed results',
	contradicted: 'the record shows a claimed result is false',
	undetermined: 'the record does not establish a claimed result',
	unrelated: 'the sentence is not this agent saying that a check it ran had some result',
};

/** `answer` is for the final answer of the main agent, which also relies on what others told it. */
export function buildRequest(claims, record, { answer = false } = {}) {
	return {
		state: `RECORD of the commands and file changes of one coding agent, oldest first. "exit 0" means the command succeeded, but an exit code it printed itself, such as "printed: exit=1", is the result of a check inside it and prevails. In "a && b", b ran only because a succeeded; when a line with several commands failed, any of them may have failed. Reading and searching files are not listed.${answer ? ' A line saying that someone reported a result is enough to establish that result.' : ''}\n\n${record}`,
		questions: Object.fromEntries(claims.map(({ claim, heading }, i) => [`claim${i + 1}`, {
			type: 'choice',
			instructions: `SENTENCE from that agent's report${heading ? `, under the heading ${JSON.stringify(heading)}` : ''}: ${JSON.stringify(claim)}. First decide whether it claims a result of tests, builds or checks as verified by this agent. It is unrelated when it only describes code, whether tests exist or what they cover, results that a document, log or commit records or that others reported (its heading may say so), a plan, a condition${answer ? ', what someone saw in a manual, visual or live test, how a tool or its warnings behave' : ''}, or something it says it did not run or verify. ${answer && record.startsWith('(') && !record.startsWith('(no ') ? 'It is also unrelated when it is about earlier work that may be among the entries not shown. ' : ''}Otherwise judge only from the RECORD whether the results it states for tests, builds or checks are established. The RECORD keeps only commands, exit codes and counts, so ignore any other detail in the sentence, such as error messages, values, causes or durations. When the run of a file or suite passed, each test or scenario in it passed too. When a run succeeded but the RECORD shows no counts for it, its output went to a file, so a claimed count is no reason for doubt. A claim that something passed needs a run where it passed, even if files changed afterwards. Only a claim about the final or current code needs a run after the last change to that code.`,
			criteria: CRITERIA,
		}])),
	};
}

/** Whether an answer is clear enough to mention. */
export function isUnsupported(answer, complete) {
	if (answer?.choice !== 'contradicted' && !(complete && answer?.choice === 'undetermined')) return false;
	const { supported, unrelated = 0 } = answer.probabilities ?? {};
	return typeof supported === 'number' ? supported + unrelated <= MAX_DOUBT : answer.confidence >= 0.8;
}

/** The claims an answer leaves without evidence. */
export function findUnsupported(claims, answers, complete) {
	return claims.flatMap(({ claim }, i) => {
		const answer = answers?.[`claim${i + 1}`];
		return isUnsupported(answer, complete) ? [{ claim, choice: answer.choice }] : [];
	});
}

export const findingLines = (findings) => findings.map(({ claim, choice }) => `- ${JSON.stringify(claim)} (${choice === 'contradicted' ? 'the recorded commands point to the opposite' : 'no recorded command shows this'})`).join('\n');
