/**
 * Optional `check_screen` tool: yes or no questions about a screenshot, answered
 * by the decision provider set up in Subscriptions.
 *
 * The image never enters the conversation, only the short answers do. The file is
 * read through the DSH file service, so the access rules of the session apply, and
 * only what really is an image leaves this computer.
 *
 * Off by default: a screenshot may show anything, and nothing can be removed from
 * it first. While off, the tool does not exist for any agent.
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { DecisionCheck } from './decision-check.js';

const TIMEOUT_MS = 30_000;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_QUESTIONS = 8;
const MAX_TEXT_CHARS = 600;
/** Between these two chances of "yes" the answer is a guess, and says so. */
const SURE_NO = 0.2;
const SURE_YES = 0.8;

const starts = (data, at, text) => Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('latin1', at, at + text.length) === text;

/** The media type the bytes declare, or null. A name proves nothing about a file. */
export function imageType(data) {
	if (starts(data, 0, '\x89PNG\r\n\x1a\n')) return 'image/png';
	if (starts(data, 0, '\xff\xd8\xff')) return 'image/jpeg';
	if (starts(data, 0, 'RIFF') && starts(data, 8, 'WEBP')) return 'image/webp';
	return null;
}

/** One line per question. */
export function describeAnswers(questions, answers) {
	const lines = questions.map((question, i) => {
		const yes = answers[`q${i + 1}`]?.noul;
		if (typeof yes !== 'number') return `- no answer: ${question}`;
		const verdict = yes >= SURE_YES ? 'yes' : yes <= SURE_NO ? 'no' : 'unsure';
		return `- ${verdict} (${Math.round(yes * 100)}% yes): ${question}`;
	});
	return `${lines.join('\n')}\nThis is an automated reading and may be wrong. Look at the image yourself when an answer is unsure or decides something important.`;
}

export class ScreenCheck extends DecisionCheck {
	#scope = null;
	#dispose = null;

	constructor(ctx, filePath, { timeoutMs = TIMEOUT_MS } = {}) {
		super(ctx, filePath, { timeoutMs });
		ctx.inject(['tools'], (scope) => {
			this.#scope = scope;
			this.onSwitch(this.enabled);
			scope.effect(() => () => {
				this.onSwitch(false);
				this.#scope = null;
			}, 'SPIG Ops: check_screen tool');
		});
	}

	onSwitch(enabled) {
		this.#dispose?.();
		this.#dispose = enabled && this.#scope ? this.#scope.get('tools').register(this.#tool()) : null;
	}

	/** It answers questions and finds nothing by itself, so there are no notices to count. */
	async status() {
		const { flagged, ...status } = await super.status();
		return status;
	}

	#tool() {
		return defineTool({
			name: 'check_screen',
			description: 'Ask yes or no questions about a screenshot file and get short answers with their probability, without loading the image into the conversation. Use it to verify a user interface you changed: cut or overlapping text, covered controls, wrong colors, missing elements. Ask about each possible defect by name: a general question such as "Is anything wrong?" misses subtle ones. Use read_image instead when you need to explore or describe the image.',
			parameters: {
				image_path: { type: 'string', required: true, description: 'Path of a PNG, JPEG or WebP file up to 4 MB.' },
				questions: { type: 'array', items: { type: 'string' }, required: true, description: `1 to ${MAX_QUESTIONS} questions, each about one visible fact and answerable with yes or no, such as "Is any button label cut off?".` },
				context: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'What the screen is and what is expected on it, in a sentence or two.' },
			},
			output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
			isConcurrencySafe: () => true,
			execute: (args, exec) => this.#check(args, exec),
		});
	}

	async #check(args, exec) {
		if (!this.enabled) throw new Error('check_screen was turned off in the SPIG Ops settings.');
		const questions = (Array.isArray(args?.questions) ? args.questions : []).map((q) => String(q ?? '').trim()).filter(Boolean);
		if (questions.length === 0 || questions.length > MAX_QUESTIONS) throw new Error(`check_screen needs 1 to ${MAX_QUESTIONS} questions.`);
		if ([...questions, args.context ?? ''].some((text) => text.length > MAX_TEXT_CHARS)) throw new Error(`check_screen accepts up to ${MAX_TEXT_CHARS} characters in each question and in the context.`);
		const image = await this.#read(args.image_path, exec);
		const session = exec?.agent?.session;
		const answers = await this.decide({
			state: `A screenshot of a user interface.${args.context ? ` ${args.context}` : ''}`,
			images: [image],
			questions: Object.fromEntries(questions.map((question, i) => [`q${i + 1}`, { type: 'noul', instructions: `Judge only what is visible in the image. ${question}` }])),
		}, { signal: exec?.signal, createdAt: session?.header?.createdAt });
		return describeAnswers(questions, answers);
	}

	async #read(path, exec) {
		const fs = this.ctx.get('fs');
		if (!fs) throw new Error('The DSH file service is unavailable.');
		if (exec?.host) throw new Error('check_screen reads only files of the computer that runs DSH.');
		const session = exec?.agent?.session;
		const cwd = (session && this.ctx.get('workingDirectory')?.get(session)) ?? session?.header?.cwd;
		const target = await fs.resolve(String(path ?? ''), { ...(cwd ? { cwd } : {}), signal: exec?.signal });
		const info = await fs.stat(target, exec?.signal);
		if (info?.type !== 'file') throw new Error(`check_screen found no file at ${path}.`);
		if (info.size > MAX_IMAGE_BYTES) throw new Error('The image is larger than 4 MB. Save a smaller copy or capture only the relevant area.');
		const data = await fs.readBytes(target, exec?.signal, MAX_IMAGE_BYTES);
		const type = imageType(data);
		if (!type) throw new Error('The file is not a PNG, JPEG or WebP image. Nothing was sent.');
		return `data:${type};base64,${Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')}`;
	}
}
