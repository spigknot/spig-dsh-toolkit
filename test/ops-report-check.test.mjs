import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';

import { describeCall, extractClaims, isUnsupported, redact } from '../src/components/operations/evidence.js';
import { ReportCheck } from '../src/components/operations/report-check.js';

const text = (value) => [{ type: 'text', text: value }];
const says = (choice, supported = choice === 'supported' ? 0.97 : 0.02) => ({ type: 'choice', choice, probabilities: { supported } });
const CLAIM = 'All 12 tests passed.';
const report = (body = CLAIM, child = 'child') => ({
  id: 'm', role: 'user', source: { kind: 'subagent-settled', senderSessionId: child },
  content: [...text('Background subagent worker finished and will do no further work unless you send it more.'), ...text('Its closing message:'), ...text(body)],
});

/** The real check on a real Context; `answer` stands for Subscriptions, or null for none. */
async function lab(t, answer, { enabled = true, timeoutMs = 200 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'spig-ops-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = new Context();
  const asked = [];
  let clock = 1000;
  if (answer) host.reflect.provide('spigDecisionV1', { version: 1, live: true, first: async () => ({ provider: 'typesafe', model: 'jev' }),
    decide: async (request, options) => { asked.push({ request, options }); return { answers: await answer(request, options) }; } });
  let check;
  const owner = host.plugin({ name: 'ops', inject: [], apply(ctx) { check = new ReportCheck(ctx, join(dir, 'report.json'), { now: () => clock, timeoutMs }); } });
  await owner.await();
  if (enabled) await check.setEnabled(true);
  const run = (name, args, output = '', { child = 'child', header, isError = false } = {}) => host.emit('tools/result',
    { name, arguments: args, agent: { id: child, session: { header: { delegationDepth: 1, createdAt: 1000, ...header } } } }, { isError, content: text(output) });
  const step = (messages, signal = new AbortController().signal, header = {}) => host.waterfall('agent/pre-step',
    { agent: { session: { header: { createdAt: 7, ...header } } }, messages, signal }, async () => ({ kind: 'enter', messages }));
  return { check, owner, host, asked, run, step, file: join(dir, 'report.json'), tick: (to) => { clock = to; } };
}

test('a claim the record does not support gets a notice right after the report', async (t) => {
  const l = await lab(t, () => ({ claim1: says('undetermined'), claim2: says('supported'), claim3: says('contradicted') }));
  l.run('edit', { file_path: 'src/a.js' }, 'ok');
  l.run('pwsh', { command: 'npm test -- test/a.test.mjs' }, 'ℹ tests 3\nℹ pass 3\nℹ fail 0');
  l.run('pwsh', { command: 'npm run lint' }, '4 problems\n[exit code: 1]');
  const user = { id: 'u', role: 'user', source: { kind: 'user' }, content: text('hi') };
  const body = 'Done.\n- The full suite passed.\n- The 3 tests of a.js passed.\n- Lint is clean.\nI renamed a function.';
  const first = report(body);
  const { kind, messages } = await l.step([first, user]);
  assert.equal(kind, 'enter');
  assert.deepEqual([messages.length, messages[0], messages[2]], [3, first, user]);
  const notice = messages[1];
  assert.deepEqual([notice.role, notice.source.kind, notice.source.form, typeof notice.id], ['user', 'spig-ops', 'notice', 'string']);
  assert.match(notice.content[0].text, /report of worker[\s\S]*"The full suite passed\." \(no recorded command shows this\)\n- "Lint is clean\." \(the recorded commands point to the opposite\)\n/);
  assert.doesNotMatch(notice.content[0].text, /a\.js passed/);
  const { request, options } = l.asked[0];
  assert.match(request.state, /1\. changed src\/a\.js\n2\. ran `npm test -- test\/a\.test\.mjs` -> exit 0; output: tests 3, pass 3, fail 0\n3\. ran `npm run lint` -> exit 1 \(failed\)$/);
  assert.equal(Object.keys(request.questions).length, 3);
  assert.deepEqual([options.createdAt, options.timeoutMs], [7, 200]);
});

test('a report sent as a message is checked like a closing message, an instruction is not', async (t) => {
  const l = await lab(t, () => ({ claim1: says('undetermined') }));
  const relay = (child) => ({ id: 'r', role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: child }, content: [...text('Agent lead/worker sent a message: '), ...text(CLAIM)] });
  l.run('pwsh', { command: 'ls' }, 'x');
  const { messages } = await l.step([relay('child')]);
  assert.match(messages[1].content[0].text, /report of lead\/worker[\s\S]*"All 12 tests passed\."/);
  for (const delegationDepth of [1, 2]) assert.equal((await l.step([relay('child')], undefined, { delegationDepth })).messages.length, 1, 'from beside or above');
  assert.equal((await l.step([relay('unknown')])).messages.length, 1);
  assert.equal(l.asked.length, 1);
});

test('a subagent that ran nothing has an empty record, one that delegated has a partial one', async (t) => {
  const agent = (id, delegationDepth) => ({ agent: { id, session: { header: { delegationDepth, createdAt: 1000 } } } });
  const l = await lab(t, () => ({ claim1: says('undetermined') }));
  await l.host.serial('agent/created', agent('idle', 1));
  await l.host.serial('agent/created', agent('root', 0));
  assert.equal((await l.step([report(CLAIM, 'idle')])).messages.length, 2);
  assert.match(l.asked[0].request.state, /\(no command and no file change\)$/);
  assert.equal((await l.step([report(CLAIM, 'root')])).messages.length, 1);
  l.run('subagent', { prompt: 'run the tests' }, 'started subagent x', { child: 'idle' });
  assert.equal((await l.step([report(CLAIM, 'idle')])).messages.length, 1, 'the other agent may have run them');
});

test('without Subscriptions, a key, an answer or a clear answer the step is untouched', async (t) => {
  const failures = {
    'no service': null,
    'unusable service': () => { throw new Error('no key'); },
    'a service that never answers': () => new Promise(() => {}),
    'a missing answer': () => ({}),
    'everything supported': () => ({ claim1: says('supported') }),
    'a split answer': () => ({ claim1: says('undetermined', 0.48) }),
  };
  for (const [name, answer] of Object.entries(failures)) {
    const l = await lab(t, answer, { timeoutMs: 30 });
    l.run('pwsh', { command: 'ls' }, 'x');
    const messages = [report()];
    const alive = setInterval(() => {}, 5);
    assert.deepEqual((await l.step(messages)).messages, messages, name);
    clearInterval(alive);
  }
});

test('nothing is noted or sent while off, for ordinary sessions, or when there is no claim', async (t) => {
  const never = () => assert.fail('must not ask');
  const off = await lab(t, never, { enabled: false });
  off.run('pwsh', { command: 'ls' }, 'x');
  assert.equal((await off.step([report()])).messages.length, 1);

  const l = await lab(t, never);
  l.run('pwsh', { command: 'ls' }, 'x', { child: 'root', header: { delegationDepth: 0 } });
  await l.step([report(CLAIM, 'root')]);
  l.run('pwsh', { command: 'ls' }, 'x');
  await l.step([report('I read the module and found two callers.')]);
  await l.step([{ ...report(), content: text('Background subagent worker finished.') }]);
  await l.step([{ id: 'u', role: 'user', source: { kind: 'user' }, content: text(CLAIM) }]);
  await l.step([report(CLAIM, 'never seen')]);
  await l.check.setEnabled(false);
  await l.step([report()]);
  await l.check.setEnabled(true);
  await l.step([report()]);
  assert.equal(l.asked.length, 0, 'turning it off forgets what was noted');
  const rejected = { kind: 'reject' };
  assert.equal(await l.host.waterfall('agent/pre-step', { agent: {}, messages: [report()] }, async () => rejected), rejected);
});

test('a record that may be missing calls only supports a contradiction', async (t) => {
  for (const [name, header] of [['started before the check was on', { createdAt: 999 }], ['forked with earlier work', { isSeeded: true }]]) {
    for (const [choice, expected] of [['undetermined', 1], ['contradicted', 2]]) {
      const l = await lab(t, () => ({ claim1: says(choice) }));
      l.run('pwsh', { command: 'ls' }, 'x', { header });
      assert.equal((await l.step([report()])).messages.length, expected, `${name}: ${choice}`);
    }
  }
  const l = await lab(t, () => ({ claim1: says('undetermined') }));
  for (let i = 0; i < 300; i += 1) l.run('pwsh', { command: `node step-${i}.js ${'x'.repeat(100)}` }, 'x');
  l.run('pwsh', { command: 'npm test' }, 'x');
  assert.equal((await l.step([report()])).messages.length, 1);
  const { state } = l.asked[0].request;
  assert.ok(state.length < 25_000 && /\(\d+ older or less relevant entries not shown\)/.test(state) && state.includes('npm test'));
});

test('describes calls by what they prove', () => {
  const say = (name, args, output, isError = false) => { const said = describeCall(name, args, { isError, content: text(output) }); return said?.text ?? said?.files ?? null; };
  assert.equal(say('pwsh', { command: 'npm  test' }, 'started background job j1'), 'ran `npm test` in background job j1; outcome not known yet');
  assert.equal(say('pwsh', { command: 'npm test' }, 'x\n[still running after 5ms; moved to background job j2]'), 'ran `npm test` in background job j2; outcome not known yet');
  assert.equal(say('job_output', { job_id: 'j1' }, '===== 4 passed in 1s =====\n[status: completed, exit code: 0]'), 'read background job j1 -> completed, exit code: 0; output: 4 passed in 1s');
  assert.equal(say('pwsh', { command: 'x' }, 'boom', true), 'ran `x` -> interrupted or failed to run (failed)');
  assert.match(say('run_checks', { checks: [{ name: 'unit', command: 'npm test' }] }, 'run_checks (1/1 passed):\n- PASS    unit (5 ms, exit 0) — tests 2, pass 2'), /unit=`npm test` -> - PASS unit \(5 ms, exit 0\) — tests 2, pass 2/);
  assert.deepEqual(say('apply_patch', { input: '*** Begin Patch\n*** Update File: a.js\n@@\n*** Add File: b.js\n+x\n*** End Patch' }, 'ok'), ['a.js', 'b.js']);
  assert.deepEqual([say('edit', { file_path: 'a' }, 'old_string not found', true), say('read', { file_path: 'a' }, 'x')], [null, null]);
});

test('a background job is noted when DSH announces its end, with the command that started it', async (t) => {
  const l = await lab(t, () => ({ claim1: says('supported') }));
  const child = { id: 'child', session: { header: { delegationDepth: 1, createdAt: 1000 } } };
  const notice = (id, rest) => ({ id: 'n', role: 'user', source: { kind: 'tool-jobs', form: 'notice' }, content: text(`background job ${id} (pwsh: npm test…) finished [status: completed, exit code: 0]${rest}`) });
  l.run('pwsh', { command: 'npm test' }, 'started background job j1');
  l.run('pwsh', { command: 'npm run check' }, 'started background job j2');
  const messages = [notice('j1', '. Output:\nℹ tests 3\nℹ pass 3\nℹ fail 0'), notice('j2', '. No new output.'), { ...notice('j9', ''), source: { kind: 'user' } }];
  const out = await l.host.waterfall('agent/pre-step', { agent: child, messages, signal: undefined }, async () => ({ kind: 'enter', messages }));
  assert.equal(out.messages, messages);
  l.run('job_output', { job_id: 'j2' }, '(no new output)\n[status: completed, exit code: 0]');
  await l.step([report()]);
  const { state } = l.asked[0].request;
  assert.match(state, /3\. background job j1 \(`npm test`\) ended -> completed, exit code: 0; output: tests 3, pass 3, fail 0\n4\. background job j2 \(`npm run check`\) ended -> completed, exit code: 0\n5\. read background job j2 \(`npm run check`\) -> completed, exit code: 0$/);
  assert.doesNotMatch(state, /j9/, 'only the notice of DSH counts');
});

test('a long command keeps its checks, and an exit code it printed is not hidden', () => {
  const run = (command, output) => describeCall('pwsh', { command }, { isError: false, content: text(output) });
  const setup = `$ErrorActionPreference='Stop'; $out='${'E:/logs/'.repeat(30)}x.log'`;
  const long = run(`${setup}; npm test -- test/a.test.mjs *> $out; "exit=$LASTEXITCODE"; Get-Content $out -Tail 3`, 'exit=1\nsome text');
  assert.match(long.text, /\.\.\. ; npm test -- test\/a\.test\.mjs \*> \$out` -> exit 0; printed: exit=1$/);
  assert.equal(long.check, true);
  assert.match(run('npm test; npm run lint', 'test exit 0\nlint EXIT_CODE=2\nexited early').text, /printed: test exit 0, lint EXIT_CODE=2$/);
  assert.doesNotMatch(run('Get-Content log.txt', 'exit=1').text, /printed/, 'someone else\'s log');
  assert.ok(run(`npm test; ${'npm run lint; '.repeat(500)}`, 'x').text.length < 600);
});

test('what really happened is read from shortened output, other shells, logs and joined commands', () => {
  const call = (name, args, output, jobs) => describeCall(name, args, { isError: false, content: text(output) }, jobs);
  const run = (command, output) => call('pwsh', { command }, output);
  assert.match(run('npm run check && npm test', 'ℹ tests 1951\nℹ pass 1950\nℹ fail 1\nnested:\nℹ tests 4\nℹ pass 4\nℹ fail 0\n[exit code: 1]\n\n(Omitted 13342 bytes. Full formatted result stored at: C:\\x\\y.txt. Use read with offset/limit.)').text,
    /-> exit 1 \(failed\); output: tests 1951, pass 1950, fail 1$/);
  assert.match(call('ops_bash', { command: 'npm test' }, 'ℹ tests 5\nℹ pass 5\nℹ fail 0\nℹ cancelled 0\n[exit code: 0]').text, /^ran `npm test` -> exit 0; output: tests 5, pass 5, fail 0$/);
  assert.deepEqual(call('ops_edit_file', { path: 'a.js' }, 'ok').files, ['a.js']);
  assert.equal(call('grep', { path: 'E:/x/mobile.log', pattern: 'x' }, 'E:/x/mobile.log\nLine 237: ℹ tests 136\nLine 239: ℹ pass 135\nLine 240: ℹ fail 0\nLine 242: ℹ skipped 1').text, 'read `E:/x/mobile.log`; output: tests 136, pass 135, fail 0, skipped 1');
  assert.equal(call('read', { file_path: 'test/a.test.mjs' }, '12: ℹ tests 3\n13: ℹ pass 3'), null, 'source code that mentions counts proves nothing');
  const two = 'npm run check *> c.log; $c=$LASTEXITCODE; npm test *> t.log; exit ($c -or $LASTEXITCODE)';
  assert.deepEqual([run(two, '[exit code: 1]').unclear, run(two, 'check=0\ntests=1\n[exit code: 1]').unclear, run('npm test', '[exit code: 1]').unclear, run(two, '').unclear], [true, false, false, false]);
  assert.match(run(two, 'check=0\ntests=1\n[exit code: 1]').text, /printed: check=0, tests=1$/);
  const jobs = new Map([['j1', two]]);
  assert.equal(call('job_output', { job_id: 'j1' }, 'x\n[status: completed, exit code: 1]', jobs).unclear, true);
});

test('the counters tell silence from not checked', async (t) => {
  const l = await lab(t, (request) => { if (/broken/.test(request.state)) throw new Error('x'); return { claim1: says(/bad/.test(request.state) ? 'contradicted' : 'supported') }; });
  for (const child of ['good', 'bad', 'broken']) l.run('pwsh', { command: `npm run ${child}` }, 'x', { child });
  for (const child of ['good', 'bad', 'broken']) await l.step([report(CLAIM, child)]);
  await l.step([report('Nothing to say.', 'good')]);
  const { checked, flagged, unanswered } = await l.check.status();
  assert.deepEqual([checked, flagged, unanswered], [2, 1, 1]);
});

test('claims: outcomes of checks in both languages, not plans, code or other results', () => {
  const claims = (s) => extractClaims(s).map((c) => c.claim);
  for (const yes of ['Todos os testes passaram.', 'A suíte completa está verde.', 'O build compilou sem erros.', '**Tests:** 40 passed, 0 failed', '| lint | ok |', '`npm run build` terminou com exit code **0**.', 'I ran the checks and they pass.', 'A suíte passou, mas não testei no Android.'])
    assert.equal(claims(yes).length, 1, yes);
  for (const no of ['Falta rodar os testes.', 'I changed three files.', '```\nall tests passed\n```', 'O arquivo foi salvo com sucesso.', '', 'Exported, tests look ok by reading.']) assert.deepEqual(claims(no), [], no);
  assert.deepEqual(claims('I could not confirm the gates; that the suite passes is only what the log says.'), ['I could not confirm the gates; that the suite passes is only what the log says.']);
  assert.equal(claims(`${'Long context, '.repeat(30)}and more; the suite passed; lint is clean.`).length, 2);
  for (const no of ['O teste cobre só o caminho de sucesso.', 'A borda não é testada em [a.test.mjs:3](test/a.test.mjs#L3).', 'O corte silencioso de checks é um risco.', 'Captura correta e testada.']) assert.deepEqual(claims(no), [], no);
  assert.ok(claims(`${Array.from({ length: 12 }, (_, i) => `O teste ${i} passa objetos.`).join('\n')}\nA suíte passou.`).includes('A suíte passou.'), 'what matters most is not crowded out');
  assert.deepEqual(extractClaims('Tests passed.\n## O que os **documentos** registram\n- Build ok.\n**Validação:**\nLint ok.').map((c) => c.heading), ['', 'O que os documentos registram', 'Validação:']);
  assert.equal(claims(Array.from({ length: 9 }, (_, i) => `Test ${i} passed.`).join('\n')).length, 8);
});

test('credentials never leave; ordinary commands stay readable', () => {
  for (const secret of ['curl -H "Authorization: Bearer abc123def456"', 'GITHUB_TOKEN=ghp_abcdefghij1234567890 gh pr list', 'login --password hunter22 --user me', 'git clone https://me:pa55word@host/x.git',
    '$env:OPENAI_API_KEY="sk-proj-abcdef123456"', 'x AIzaSyA1234567890abcdefghijklmno', `echo ${'a1B2'.repeat(12)}`]) {
    const clean = redact(secret);
    assert.match(clean, /\[redacted\]/, secret);
    assert.doesNotMatch(clean, /abc123def456|ghp_abc|hunter22|pa55word|sk-proj|AIzaSy|a1B2a1B2/, secret);
  }
  const started = performance.now();
  for (const text of ['a', 'token', 'a-', '--key', '//a', 'x ', '1a', 'password=']) redact(text.repeat(100_000));
  assert.ok(performance.now() - started < 1000, 'any command is scanned quickly');
  for (const plain of ['npm test -- test/token-count.test.mjs', 'password reset tests passed', 'node components/subscriptions/lib/providers/common2.js --check', 'All 12 tokenizer tests passed.']) assert.equal(redact(plain), plain);
});

test('the heading goes with the sentence', async (t) => {
  const l = await lab(t, () => ({ claim1: says('unrelated') }));
  l.run('pwsh', { command: 'ls' }, 'x');
  assert.equal((await l.step([report('## Recorded in the docs (token=supersecret123)\n- All 12 tests passed.')])).messages.length, 1);
  assert.match(l.asked[0].request.questions.claim1.instructions, /^SENTENCE from that agent's report, under the heading "Recorded in the docs \(token=\[redacted\]": "All 12 tests passed\."\. /);
});

test('credentials in results and file names stay here, and a silent service does not hold the settings page', async (t) => {
  const l = await lab(t, () => ({ claim1: says('supported') }));
  l.run('pwsh', { command: 'npm test' }, '4 passed in 0.2s (password=supersecret123)');
  l.run('write', { file_path: 'x/api_key=supersecret123.txt' }, 'ok');
  await l.step([report()]);
  assert.doesNotMatch(l.asked[0].request.state, /supersecret/);
  assert.match(l.asked[0].request.state, /4 passed in 0\.2s \(password=\[redacted\]/);

  const host = new Context();
  host.reflect.provide('spigDecisionV1', { version: 1, live: true, first: () => new Promise(() => {}) });
  assert.deepEqual(await new ReportCheck(host, l.file).status(), { enabled: true, problem: null, checked: 0, flagged: 0, unanswered: 0, provider: null, model: null });
});

test('only a clear answer counts', () => {
  assert.equal(isUnsupported({ choice: 'undetermined', confidence: 0.9 }, true), true);
  assert.equal(isUnsupported({ choice: 'undetermined', confidence: 0.6 }, true), false);
  assert.equal(isUnsupported({ choice: 'undetermined' }, true), false);
  assert.equal(isUnsupported(undefined, true), false);
  assert.equal(isUnsupported({ choice: 'unrelated', probabilities: { supported: 0, unrelated: 0.9 } }, true), false);
  assert.equal(isUnsupported({ choice: 'undetermined', probabilities: { supported: 0.02, unrelated: 0.4 } }, true), false, 'may not be a claim');
});

test('the setting survives restarts and is kept when it cannot be understood', async (t) => {
  const l = await lab(t, () => ({}));
  assert.deepEqual(await l.check.status(), { enabled: true, problem: null, checked: 0, flagged: 0, unanswered: 0, provider: 'typesafe', model: 'jev' });
  const reopened = new ReportCheck(new Context(), l.file);
  assert.deepEqual(await reopened.status(), { enabled: true, problem: null, checked: 0, flagged: 0, unanswered: 0, provider: null, model: null });
  writeFileSync(l.file, '{"version":2}');
  assert.equal((await l.check.status()).problem, 'newer');
  await assert.rejects(l.check.setEnabled(true), { code: 'operations/read-only' });
  writeFileSync(l.file, '{broken');
  assert.deepEqual([(await l.check.status()).enabled, (await l.check.status()).problem], [false, 'invalid']);
  await l.check.setEnabled(true);
  assert.equal((await l.check.status()).enabled, true);
});
