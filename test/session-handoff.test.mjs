/** Handoff determinístico de sessão: extrativo, orçado, sem rede e sem API. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts', 'session-handoff.mjs');

function miniSession() {
	const ev = [];
	const push = (type, seq, time, data, extra = {}) => ev.push({ type, seq, time, data, ...extra });
	push('session', undefined, 1000, undefined); // placeholder removido abaixo
	ev.pop();
	ev.push({ type: 'session', version: '4', id: 'session-test-1', createdAt: '1000', cwd: 'D:\\Projetos\\SIG2', agentPreset: 'cordis' });
	push('model/selection', 1, 1001, { provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'xhigh' });
	push('turn/start', 2, 1002, { turn: 1 });
	push('user/message', 3, 1003, { turn: 1, content: [{ type: 'text', text: 'Transcreva o áudio E:\\a.wav com o modelo R20 e salve o relatório.' }] });
	push('user/message', 4, 1004, { turn: 1, content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 2: 2026-12-11T11:09:00-03:00\nBrowser time zone for this request: unavailable.' }] });
	push('tool/call', 5, 1005, { turn: 1, name: 'pwsh', arguments: JSON.stringify({ command: 'python transcrever.py E:\\a.wav', workdir: 'D:\\Projetos\\SIG2' }) });
	push('tool/result', 6, 1006, { turn: 1, content: [{ type: 'text', text: 'ok\n'.repeat(5000) }] });
	push('assistant/message', 7, 1007, { turn: 1, content: [{ type: 'text', text: 'Transcrição concluída. Veredito: aprovado.' }] });
	push('todo/write', 8, 1008, { turn: 1, todos: [{ content: 'Validar R20', status: 'in_progress' }] });
	push('turn/end', 9, 1009, { turn: 1, reason: { kind: 'completed' } });
	push('turn/start', 10, 1010, { turn: 2 });
	push('model/selection', 11, 1011, { provider: 'codex', model: 'gpt-6.2-astra', reasoningEffort: 'low' });
	push('turn/end', 12, 1012, { turn: 2, reason: { kind: 'error', error: { message: 'Cannot switch to codex/gpt-6.2-astra: context compaction failed', code: 'MODEL_SWITCH_COMPACTION_FAILED' } } });
	push('compaction/summary', 13, 1013, { shadowedRange: { start: 1, end: 2 }, model: 'gpt-6.2-astra', summary: [{ type: 'text', text: 'Checkpoint: R20 validado.' }] });
	return ev.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

function runGen(dir, extra = []) {
	const session = join(dir, 's.v4.jsonl');
	writeFileSync(session, miniSession(), 'utf8');
	const out = join(dir, 'handoff.md');
	execFileSync(process.execPath, [SCRIPT, '--session', session, '--out', out, ...extra], { encoding: 'utf8' });
	return readFileSync(out, 'utf8');
}

test('gera handoff com as seções e o último pedido verbatim', () => {
	const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
	const md = runGen(dir);
	for (const h of ['## Trilha de modelos', '## Turnos (resultado + volume)', '## Tarefa recente', '## Checkpoints anteriores', '## Pendências', '## Erros recorrentes', '## Arquivos citados', '## Como retomar']) {
		assert.ok(md.includes(h), `seção ausente: ${h}`);
	}
	assert.ok(md.includes('Transcreva o áudio E:\\a.wav'), 'último pedido verbatim preservado');
	assert.ok(md.includes('codex/gpt-6.2-astra'), 'trilha de modelos presente');
	assert.ok(md.includes('MODEL_SWITCH_COMPACTION_FAILED'), 'erro recorrente listado');
	assert.ok(md.includes('Validar R20'), 'todo/write presente nas pendências');
	assert.ok(md.includes('Checkpoint: R20 validado'), 'checkpoint anterior incluído');
	assert.ok(!md.includes('python transcrever.py'), 'sem conteúdo de tool args');
	assert.ok(!md.includes('Transcrição concluída'), 'sem eco de resposta/reasoning');
	assert.ok(md.length < 24_000, `cabe em ~1 página (${md.length} chars)`);
	const headings = md.split('\n').filter((l) => l.startsWith('## '));
	assert.ok(headings.every((h) => h.startsWith('## ') && !/Key Technical Concepts|Pending Jobs/.test(h)), 'sem seções forjadas por conteúdo verbatim');
	assert.ok(!md.includes('Time sampled while preparing'), 'avisos do harness fora do handoff');
});

test('determinístico: duas execuções geram bytes idênticos', () => {
	const a = mkdtempSync(join(tmpdir(), 'handoff-a-'));
	const b = mkdtempSync(join(tmpdir(), 'handoff-b-'));
	assert.equal(runGen(a), runGen(b));
});

test('orçado: resultado gigante de 15k linhas nem aparece (só contagens)', () => {
	const dir = mkdtempSync(join(tmpdir(), 'handoff-c-'));
	const md = runGen(dir);
	assert.ok(!md.includes('ok\nok'), 'conteúdo de tool result excluído');
	assert.ok(md.includes('tool results'), 'contagens por turno preservadas');
	assert.ok(md.length < 24_000, `1 página mesmo com resultado gigante (${md.length})`);
});

test('script sem rede: só stdlib fs/readline/path/child_process de teste', () => {
	const src = readFileSync(SCRIPT, 'utf8');
	for (const ban of ['fetch(', 'undici', "from 'node:http", 'from "node:http', "from 'node:net", 'XMLHttpRequest']) {
		assert.ok(!src.includes(ban), `trecho de rede proibido: ${ban}`);
	}
	assert.ok(src.includes("from 'node:fs'"), 'usa fs stdlib');
});

test('CLI: uso incorreto sai com código 2 e ajuda com 0', () => {
	assert.throws(() => execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8' }), /code.*2|status.*2|Command failed/i);
	const help = execFileSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
	assert.ok(help.includes('--session'), 'ajuda lista --session');
});

test('v4 rc.5: filtra user/message por source.kind, casa ask_user_question via data.message.toolCallId e lê .zstd multi-frame', () => {
	const dir = mkdtempSync(join(tmpdir(), 'handoff-rc5-'));
	const events = [
		{ type: 'session', version: '4', id: 'session-rc5', createdAt: '1000', cwd: 'D:\\Projetos\\App', agentPreset: 'cordis' },
		{ type: 'turn/start', seq: 1, time: 1001, data: { turn: 1 } },
		{ type: 'user/message', seq: 2, time: 1002, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Pedido real do humano' }] } },
		{ type: 'user/message', seq: 3, time: 1003, data: { turn: 1, source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>cwd</system-reminder>' }] } },
		{ type: 'user/message', seq: 4, time: 1004, data: { turn: 1, source: { kind: 'repeat-tool-reminder', form: 'notice', summary: 'r' }, content: [{ type: 'text', text: 'repeat warning' }] } },
		{ type: 'tool/call', seq: 5, time: 1005, data: { turn: 1, callId: 'call_q1', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'q1', question: 'Qual?' }] }) } },
		{ type: 'tool/result', seq: 6, time: 1006, data: { turn: 1, message: { toolCallId: 'call_q1', content: [{ type: 'text', text: 'Opcao A' }] } } },
		{ type: 'turn/end', seq: 7, time: 1007, data: { turn: 1, reason: { kind: 'completed' } } },
	];
	const frames = Buffer.concat(events.map((ev) => zstdCompressSync(JSON.stringify(ev) + '\n')));
	const sessionPath = join(dir, 'session.v4.jsonl.zstd');
	const outPath = join(dir, 'handoff.md');
	writeFileSync(sessionPath, frames);
	execFileSync(process.execPath, [SCRIPT, '--session', sessionPath, '--out', outPath], { encoding: 'utf8' });
	const md = readFileSync(outPath, 'utf8');
	assert.match(md, /Último pedido do usuário \(verbatim\): Pedido real do humano/u);
	assert.doesNotMatch(md, /<system-reminder>|repeat warning/u);
	assert.match(md, /Perguntas abertas \(ask_user_question sem resposta\): \(nenhuma detectada\)/u);
});
