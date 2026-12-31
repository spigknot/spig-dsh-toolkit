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
import { DecisionCheck } from './decision-check.js';
import { buildRequest, describeCall, describeJobNotice, EvidenceRecord, extractClaims, findingLines, findUnsupported, redact } from './evidence.js';

const MAX_SESSIONS = 256;
/** What runs inside these does not appear in the record of the agent that used them. */
const OPAQUE_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow', 'cua_run_code']);

/** What one subagent did. `complete` only when every call since its start was seen. */
class SubagentRecord extends EvidenceRecord {
	constructor(complete, { createdAt, delegationDepth }) {
		super();
		this.complete = complete;
		this.createdAt = createdAt;
		this.depth = delegationDepth;
	}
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

function buildNotice(findings, child) {
	return {
		id: randomUUID(),
		role: 'user',
		source: { kind: 'spig-ops', form: 'notice', summary: `Subagent report: ${findings.length} claim${findings.length === 1 ? '' : 's'} without evidence` },
		content: [{
			type: 'text',
			text: `[SPIG Ops] Part of the report of ${child} is not backed by the commands it ran:\n${findingLines(findings)}\nThis is an automated reading and may be wrong; unproven does not mean false. Confirm before relying on these claims or repeating them to the user.`,
		}],
	};
}

export class ReportCheck extends DecisionCheck {
	#records = new Map();
	/** Subagents created before this were not watched from the start. */
	#since;

	constructor(ctx, filePath, { now = Date.now, ...options } = {}) {
		super(ctx, filePath, options);
		this.now = now;
		this.#since = now();
		// From the start, so a subagent that runs nothing at all has a record that says so.
		ctx.on('agent/created', ({ agent }) => {
			try { this.#recordOf(agent); } catch { /* A note must never affect an agent. */ }
		});
		ctx.on('tools/result', (exec, result) => {
			try { this.#note(exec, result); } catch { /* A note must never affect a tool. */ }
		});
		ctx.on('agent/pre-step', async (step, next) => {
			const decision = await next();
			if (!this.enabled || decision?.kind !== 'enter') return decision;
			try { return await this.#annotate(step, decision); } catch { return decision; }
		});
	}

	onSwitch(enabled) {
		if (enabled) this.#since = this.now();
		else this.#records.clear();
	}

	/** The record of a subagent while the check is on; undefined for any other agent. */
	#recordOf(agent) {
		const header = agent?.session?.header;
		if (!this.enabled || !(header?.delegationDepth > 0)) return undefined;
		const { id } = agent;
		let record = this.#records.get(id);
		if (!record) {
			record = new SubagentRecord(header.createdAt >= this.#since && header.isSeeded !== true, header);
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
		const record = this.#records.get(message.source.senderSessionId);
		if (!record) return undefined;
		const { body, sender } = readReport(message);
		const claims = extractClaims(body).map(({ claim, heading }) => ({ claim: redact(claim), heading: redact(heading) }));
		if (claims.length === 0) return undefined;

		const { text, omitted } = record.render();
		const findings = await this.ask(buildRequest(claims, text), { signal, createdAt }, (answers) => findUnsupported(claims, answers, record.complete && omitted === 0));
		return findings.length > 0 ? buildNotice(findings, sender) : undefined;
	}
}
