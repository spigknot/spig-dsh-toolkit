/**
 * Optional check of what the main agent claims to have verified.
 *
 * When an answer is about to end, each claim in it about tests, builds or lint
 * is compared with the commands of the whole session by the decision provider
 * set up in Subscriptions. If they do not support one, the agent gets a notice
 * and one more step to show the evidence or correct the claim, once per answer.
 *
 * The commands come from the history DSH keeps, so work done before a restart
 * or a compaction still counts, and nothing extra is stored.
 *
 * Off by default, because it sends short excerpts to that provider. Without
 * Subscriptions, a key or an answer in time, the answer ends as usual.
 */
import { randomUUID } from 'node:crypto';
import { DecisionCheck } from './decision-check.js';
import { buildRequest, describeCall, describeJobNotice, describeReport, EvidenceRecord, extractClaims, findingLines, findUnsupported, redact, textOf } from './evidence.js';

/** Enough to hold the last message of the model and what DSH logs after it. */
const TAIL_EVENTS = 60;
/** Events read between two pauses, so a long history does not hold the Host. */
const BATCH_EVENTS = 400;
/** Programs that can run commands without leaving them in the history, when their code does so. */
const CODE_TOOLS = new Set(['cua_run_code', 'run_code']);
const RUNS_COMMANDS_RE = /child_process|\b(?:spawn|exec|execFile|execa)(?:Sync)?\s*\(/u;
const DELEGATING_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow']);
const REPORT_SOURCES = new Set(['subagent-settled', 'agent-message']);

const parse = (json) => { try { return JSON.parse(json || '{}'); } catch { return {}; } };

/** The evidence in the history of a session, oldest first. */
export async function readEvidence(events) {
	const record = new EvidenceRecord(Infinity);
	const calls = new Map();
	const add = (entry) => { if (entry) record.add(entry); };
	for (const [i, { type, data }] of events.entries()) {
		if (i % BATCH_EVENTS === BATCH_EVENTS - 1) await new Promise(setImmediate);
		if (type === 'turn/start') record.turnStart = record.entries.length;
		else if (type === 'tool/call') calls.set(data.callId, data);
		else if (type === 'tool/result') {
			const call = calls.get(data.message?.toolCallId);
			calls.delete(data.message?.toolCallId);
			if (!call) continue;
			if (CODE_TOOLS.has(call.name)) {
				// What it ran cannot be known, which only matters for recent work.
				if (RUNS_COMMANDS_RE.test(call.arguments)) add({ check: true, unclear: true, text: 'ran a program that may have run other commands; their results are not known' });
			} else if (DELEGATING_TOOLS.has(call.name)) add(describeReport(`a ${call.name}`, textOf(data.message.content)));
			else add(describeCall(call.name, parse(call.arguments), data.message, record.jobs));
		} else if (type === 'user/message') {
			const kind = data.source?.kind;
			if (REPORT_SOURCES.has(kind)) add(describeReport('a subagent', textOf(data.content)));
			else if (kind === 'tool-jobs') add(/^background job workflow-/u.test(textOf(data.content)) ? describeReport('a workflow', textOf(data.content)) : describeJobNotice(data, record.jobs));
		}
	}
	return record;
}

function buildNotice(findings) {
	return {
		id: randomUUID(),
		role: 'user',
		source: { kind: 'spig-ops', form: 'notice', summary: `Final answer: ${findings.length} claim${findings.length === 1 ? '' : 's'} without evidence` },
		content: [{
			type: 'text',
			text: `[SPIG Ops] Your answer states something the commands of this session do not back:\n${findingLines(findings)}\nThis is an automated reading and may be wrong; unproven does not mean false. If the evidence exists, say in one or two sentences where it is. If not, correct the claim for the user, or run the check if the task allows it. Do not repeat the rest of the answer.`,
		}],
	};
}

export class AnswerCheck extends DecisionCheck {
	/** Last turn checked in each session: one notice per answer, so it can never loop. */
	#checked = new WeakMap();

	constructor(ctx, filePath, options) {
		super(ctx, filePath, options);
		ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
			if (!this.enabled) return;
			try { await this.#check(agent, turn, signal); } catch { /* An answer always ends, checked or not. */ }
		});
	}

	async #check(agent, turn, signal) {
		const { session } = agent;
		const { createdAt, delegationDepth = 0 } = session.header;
		// The report of a subagent has its own check, when it reaches the parent.
		if (delegationDepth > 0 || this.#checked.get(session) === turn) return;
		const end = session.seq;
		const last = (await session.readEvents(Math.max(0, end - TAIL_EVENTS), end)).findLast((event) => event.type === 'assistant/message');
		if (last?.data?.turn !== turn) return;
		const claims = extractClaims(textOf(last.data.message?.content)).map(({ claim, heading }) => ({ claim: redact(claim), heading: redact(heading) }));
		if (claims.length === 0) return;
		this.#checked.set(session, turn);

		const { text, gaps } = (await readEvidence(await session.readEvents(0, end))).render();
		const findings = await this.ask(buildRequest(claims, text, { answer: true }), { signal, createdAt }, (answers) => findUnsupported(claims, answers, !gaps));
		if (findings.length > 0 && !signal?.aborted && this.enabled) agent.steer(buildNotice(findings));
	}
}
