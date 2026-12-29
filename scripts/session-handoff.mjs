#!/usr/bin/env node
/**
 * Gerador determinístico de handoff de sessão DSH (v4 jsonl) — 100% local.
 *
 * Uso:
 *   node scripts/session-handoff.mjs --session <sessao.v4.jsonl> [--reports <dir>] --out <handoff.md> [--tail-turns 3]
 *
 * Só usa stdlib do Node (fs/readline): nenhuma chamada de rede, nenhuma API
 * de LLM, nenhum gasto. Apenas LÊ o log (nunca escreve na sessão) e emite um
 * markdown extrativo e orçado, pronto para abrir uma sessão nova (ex. Astra)
 * sem reenviar megabytes de histórico.
 *
 * Determinístico: duas execuções sobre a mesma entrada produzem bytes
 * idênticos (sem relógio de parede; usa só o `time` máximo do log).
 */
import { createReadStream, promises as fs } from 'node:fs';
import { createInterface } from 'node:readline';
import { basename } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

export const HANDOFF_VERSION = 2;
const TOTAL_CHAR_CAP = 24_000;
const USER_MSG_CAP = 1500;
const CHECKPOINT_CAP = 2000;
const ERROR_MSG_CAP = 300;
const MAX_ERRORS = 12;
const MAX_FILES = 15;

function clip(text, cap) {
	if (typeof text !== 'string') return '';
	if (text.length <= cap) return text;
	return text.slice(0, cap) + `…[+${text.length - cap} chars]`;
}

function textOf(content) {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	return content
		.filter((b) => b && b.type === 'text' && typeof b.text === 'string')
		.map((b) => b.text)
		.join('\n');
}

/** Avisos gerados pelo harness (relógio, replays de instrução): não são pedido do usuário. */
const HARNESS_NOTICE = /Time sampled while preparing|You are now acting as a compaction engine for this AI coding assistant\.|You are performing a CONTEXT CHECKPOINT COMPACTION\./;
const HUMAN_REQUEST_SOURCES = new Set(['user', 'user-question-reply', 'agent-message']);
function isHarnessNotice(text) {
	return HARNESS_NOTICE.test(text.slice(0, 400));
}
function isHumanUserMessage(event) {
	if (event?.type !== 'user/message') return false;
	const kind = event?.data?.source?.kind;
	if (typeof kind === 'string' && kind.length > 0) {
		if (!HUMAN_REQUEST_SOURCES.has(kind)) return false;
	}
	const text = textOf(event?.data?.content);
	return text.length > 0 && !isHarnessNotice(text);
}

/** Uma linha: quebras viram separador para não forjar seções no markdown. */
function oneLine(text) {
	return text.replace(/\s*\n\s*/g, ' / ');
}

function argsOf(toolCall) {
	const data = toolCall?.data ?? {};
	const raw = data.arguments ?? data.args ?? data.input ?? '';
	if (typeof raw === 'string') return raw;
	try {
		return JSON.stringify(raw);
	} catch {
		return '[unserializable args]';
	}
}

function parseArgs(argv) {
	const out = { session: undefined, reports: undefined, out: undefined, tailTurns: 3 };
	for (let i = 2; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === '--session') out.session = argv[++i];
		else if (a === '--reports') out.reports = argv[++i];
		else if (a === '--out') out.out = argv[++i];
		else if (a === '--tail-turns') out.tailTurns = Number.parseInt(argv[++i], 10);
		else if (a === '--help' || a === '-h') out.help = true;
		else throw new Error(`argumento desconhecido: ${a}`);
	}
	return out;
}

function* decodeZstdLines(source) {
	let offset = 0;
	let partial = '';
	while (offset < source.length) {
		const { buffer, engine } = zstdDecompressSync(source.subarray(offset), { info: true });
		if (engine.bytesWritten <= 0) throw new Error('frame zstd inválido');
		offset += engine.bytesWritten;
		const chunkLines = (partial + buffer.toString('utf8')).split(/\r?\n/u);
		partial = chunkLines.pop();
		yield* chunkLines;
	}
	if (partial) yield partial;
}

async function readEvents(sessionPath) {
	const events = [];
	let bytes = 0;
	let lines = 0;
	const consumeLine = (line) => {
		lines += 1;
		if (!line.trim()) return;
		bytes += Buffer.byteLength(line, 'utf8');
		try {
			events.push(JSON.parse(line));
		} catch {
			// Linha ilegível: registra marcador, nunca aborta a extração.
			events.push({ type: 'unparsed-line', data: {} });
		}
	};
	if (sessionPath.endsWith('.zstd')) {
		const raw = await fs.readFile(sessionPath);
		for (const line of decodeZstdLines(raw)) consumeLine(line);
		return { events, bytes, lines };
	}
	const rl = createInterface({ input: createReadStream(sessionPath, 'utf8'), crlfDelay: Infinity });
	for await (const line of rl) {
		consumeLine(line);
	}
	return { events, bytes, lines };
}

/** Último estado de todo/write e última pergunta sem resposta (retomada mecânica). */
function pendingState(events) {
	let todos = null;
	const questions = [];
	for (const e of events) {
		if (e?.type === 'todo/write') todos = e?.data ?? null;
		if (e?.type === 'tool/call' && (e?.data?.name === 'ask_user_question' || e?.data?.tool === 'ask_user_question')) {
			let answered = false;
			const args = argsOf(e);
			const callId = e?.data?.callId ?? e?.data?.id ?? e?.callId ?? null;
			questions.push({ seq: e.seq, callId, args, answered });
		}
		if (e?.type === 'tool/result') {
			const resultCallId = e?.data?.message?.toolCallId ?? e?.data?.toolCallId ?? e?.data?.callId ?? e?.callId;
			if (typeof resultCallId === 'string' && resultCallId.length > 0) {
				const q = questions.find((x) => !x.answered && (x.callId ? x.callId === resultCallId : (e?.seq === undefined || x.seq === undefined || e.seq > x.seq)));
				if (q) q.answered = true;
			}
		}
	}
	return { todos, openQuestions: questions.filter((q) => !q.answered).slice(-3) };
}

function errorSignature(message) {
	return String(message ?? '')
		.replace(/\b\d{4,}\b/g, '#')
		.replace(/0x[0-9a-fA-F]+/g, '0x#')
		.slice(0, ERROR_MSG_CAP);
}

export async function buildHandoff({ sessionPath, reportsDir, tailTurns = 3 }) {
	const { events, bytes, lines } = await readEvents(sessionPath);
	const byType = new Map();
	for (const e of events) byType.set(e?.type, (byType.get(e?.type) ?? 0) + 1);

	const session0 = events.find((e) => e?.type === 'session') ?? {};
	const sessionId = session0?.id ?? basename(sessionPath).replace(/\.v4\.jsonl(?:\.zstd)?$/, '');
	const maxTime = events.reduce((m, e) => (Number.isSafeInteger(e?.time) && e.time > m ? e.time : m), 0);

	// Trilha de modelos.
	const modelTrail = events
		.filter((e) => e?.type === 'model/selection')
		.map((e) => `- seq ${e.seq}: \`${e?.data?.provider ?? '?'}/${e?.data?.model ?? '?'}\` (effort ${e?.data?.reasoningEffort ?? '?'})`);

	// Turnos: resultado + volume.
	const turnEnds = new Map();
	for (const e of events) {
		if (e?.type === 'turn/end' && Number.isSafeInteger(e?.data?.turn)) turnEnds.set(e.data.turn, e.data);
	}
	const turnStats = new Map();
	for (const e of events) {
		const t = e?.data?.turn;
		if (!Number.isSafeInteger(t)) continue;
		const s = turnStats.get(t) ?? { calls: 0, results: 0, assistant: 0, bytes: 0 };
		if (e?.type === 'tool/call') s.calls += 1;
		if (e?.type === 'tool/result') s.results += 1;
		if (e?.type === 'assistant/message') s.assistant += 1;
		s.bytes += Buffer.byteLength(JSON.stringify(e), 'utf8');
		turnStats.set(t, s);
	}
	const turns = [...turnStats.keys()].sort((a, b) => a - b);
	const maxTurn = turns.length > 0 ? turns[turns.length - 1] : 0;

	// Checkpoints anteriores (resumos já commitados — destilado pronto).
	const checkpoints = events
		.filter((e) => e?.type === 'compaction/summary')
		.map((e) => ({ seq: e.seq, range: e?.data?.shadowedRange, model: e?.data?.model, text: textOf(e?.data?.summary) }));

	// Erros recorrentes (assinatura normalizada).
	const errCounts = new Map();
	for (const e of events) {
		const reason = e?.data?.reason;
		const failure = e?.data?.failure ?? e?.data?.error;
		const msg = reason?.failure?.message ?? reason?.message ?? reason?.error?.message ?? failure?.message
			?? (typeof failure === 'string' ? failure : undefined);
		if (typeof msg !== 'string' || msg.length === 0) continue;
		const code = reason?.failure?.code ?? reason?.code ?? reason?.error?.code ?? failure?.code;
		const sig = errorSignature(msg);
		const rec = errCounts.get(sig) ?? { count: 0, first: e.seq, last: e.seq, sample: msg, code };
		rec.count += 1;
		if (e.seq < rec.first) rec.first = e.seq;
		if (e.seq > rec.last) rec.last = e.seq;
		errCounts.set(sig, rec);
	}
	const topErrors = [...errCounts.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, MAX_ERRORS);

	// Arquivos citados nos args das ferramentas.
	const fileCounts = new Map();
	const pathRe = /[A-Za-z]:\\[^\s"'<>|]+|\/(?:[\w.-]+\/)+[\w.-]+/g;
	for (const e of events) {
		if (e?.type !== 'tool/call') continue;
		const args = argsOf(e);
		if (typeof args !== 'string') continue;
		for (const m of args.matchAll(pathRe)) {
			const p = m[0].replace(/[.,;:]+$/, '');
			fileCounts.set(p, (fileCounts.get(p) ?? 0) + 1);
		}
	}
	const topFiles = [...fileCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_FILES);

	// Relatórios existentes (âncora do trabalho já documentado).
	let reports = [];
	if (reportsDir) {
		try {
			const names = (await fs.readdir(reportsDir)).filter((n) => /^R\d+/i.test(n)).sort();
			for (const n of names.slice(0, 40)) {
				let head = '';
				try {
					const text = await fs.readFile(`${reportsDir}/${n}`, 'utf8');
					head = (text.split('\n').find((l) => l.startsWith('#')) ?? '').slice(0, 160);
				} catch { /* relatório ilegível: lista mesmo assim */ }
				reports.push({ name: n, head });
			}
		} catch { /* sem acesso: seção vazia */ }
	}

	const { todos, openQuestions } = pendingState(events);
	const tailSet = new Set(turns.slice(-Math.max(1, tailTurns)));
	const detail = [];
	for (const t of turns.filter((x) => tailSet.has(x))) {
		const evs = events.filter((e) => e?.data?.turn === t);
		// Só pedidos do usuário (verbatim): sem args/results de tools, sem
		// ecos de chamada, sem reasoning, sem avisos do harness — 1 página.
		const users = evs
			.filter(isHumanUserMessage)
			.map((e) => textOf(e?.data?.content))
			.map((text) => clip(text, USER_MSG_CAP));
		detail.push({ turn: t, outcome: turnEnds.get(t), users });
	}
	const lastUser = [...events].reverse().find(isHumanUserMessage);

	const L = [];
	L.push(`# Handoff — sessão \`${sessionId}\``);
	L.push('');
	L.push(`- cwd: \`${session0?.cwd ?? '?'}\` · preset: \`${session0?.agentPreset ?? '?'}\``);
	L.push(`- log: ${lines} linhas, ${(bytes / 1e6).toFixed(2)} MiB · eventos até time ${maxTime}`);
	L.push(`- turnos: ${turns.length > 0 ? `${turns[0]}–${maxTurn}` : 'nenhum'} · gerador: session-handoff v${HANDOFF_VERSION} (extrativo, sem API)`);
	L.push('');
	L.push('## Trilha de modelos');
	L.push(modelTrail.length > 0 ? modelTrail.join('\n') : '(sem trocas registradas)');
	L.push('');
	L.push('## Turnos (resultado + volume)');
	L.push('| turno | desfecho | tool calls | tool results | msgs assistente | ~bytes |');
	L.push('| --- | --- | --- | --- | --- | --- |');
	for (const t of turns) {
		const end = turnEnds.get(t);
		const oc = end === undefined ? 'aberto' : end?.reason?.kind === 'error' ? `ERRO: ${oneLine(clip(end.reason?.message ?? end.reason?.error?.message ?? 'erro', 160))}` : end?.reason?.kind ?? 'completed';
		const s = turnStats.get(t);
		L.push(`| ${t} | ${oc} | ${s.calls} | ${s.results} | ${s.assistant} | ${(s.bytes / 1024).toFixed(1)} KiB |`);
	}
	L.push('');
	L.push(`## Tarefa recente (últimos ${tailSet.size} turnos — só pedidos verbatim)`);
	for (const d of detail) {
		L.push('');
		L.push(`### Turno ${d.turn}`);
		if (d.users.length === 0) L.push('(sem pedido do usuário neste turno)');
		for (const u of d.users) L.push(`> ${u.split('\n').join('\n> ')}`);
	}
	L.push('');
	L.push('## Checkpoints anteriores (resumos já commitados na sessão)');
	if (checkpoints.length === 0) L.push('(nenhum)');
	for (const c of checkpoints) {
		L.push(`- seq ${c.seq} [${c.range?.start}–${c.range?.end}] via \`${c.model ?? '?'}\`: ${oneLine(clip(c.text, CHECKPOINT_CAP))}`);
	}
	L.push('');
	L.push('## Pendências (estado mecânico, sem inferência)');
	L.push(`Último todo/write: ${todos ? clip(JSON.stringify(todos), 2000) : '(nenhum)'}`);
	if (openQuestions.length === 0) L.push('Perguntas abertas (ask_user_question sem resposta): (nenhuma detectada)');
	for (const q of openQuestions) L.push(`- seq ${q.seq}: ${clip(q.args, 800)}`);
	L.push('');
	L.push('## Erros recorrentes (assinatura normalizada)');
	if (topErrors.length === 0) L.push('(nenhum)');
	for (const [sig, r] of topErrors) L.push(`- ${r.count}x seqs ${r.first}–${r.last}${r.code ? ` [${r.code}]` : ''}: ${oneLine(clip(sig, ERROR_MSG_CAP))}`);
	L.push('');
	L.push('## Arquivos citados (top)');
	if (topFiles.length === 0) L.push('(nenhum)');
	for (const [p, c] of topFiles) L.push(`- ${c}x \`${p}\``);
	L.push('');
	L.push('## Relatórios existentes (trabalho já documentado — não refazer)');
	if (reports.length === 0) L.push('(diretório de relatórios não informado ou vazio)');
	for (const r of reports) L.push(`- \`${r.name}\`${r.head ? ` — ${r.head}` : ''}`);
	L.push('');
	L.push('## Como retomar (ordem sugerida)');
	L.push('1. Abrir sessão nova já no modelo destino e colar este handoff como contexto inicial.');
	L.push(`2. Último pedido do usuário (verbatim): ${lastUser ? oneLine(clip(textOf(lastUser?.data?.content), 1500)) : '(nenhum)'}`);
	L.push('3. Resolver as pendências acima na ordem; erros recorrentes indicam o que evitar.');
	L.push('4. Consultar os relatórios existentes antes de reexecutar qualquer rodada.');
	let out = L.join('\n') + '\n';
	if (out.length > TOTAL_CHAR_CAP) {
		out = out.slice(0, TOTAL_CHAR_CAP) + `\n…[handoff truncado no teto global de ${TOTAL_CHAR_CAP} chars]\n`;
	}
	return { markdown: out, stats: { events: events.length, turns: turns.length, bytes } };
}

async function main() {
	const args = parseArgs(process.argv);
	if (args.help || !args.session || !args.out) {
		console.log('Uso: node scripts/session-handoff.mjs --session <sessao.v4.jsonl> [--reports <dir>] --out <handoff.md> [--tail-turns 3]');
		process.exit(args.help ? 0 : 2);
	}
	const { markdown, stats } = await buildHandoff({ sessionPath: args.session, reportsDir: args.reports, tailTurns: args.tailTurns });
	await fs.writeFile(args.out, markdown, 'utf8');
	console.log(`handoff: ${stats.events} eventos, ${stats.turns} turnos → ${args.out} (${Buffer.byteLength(markdown, 'utf8')} bytes)`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('session-handoff.mjs')) {
	await main();
}
