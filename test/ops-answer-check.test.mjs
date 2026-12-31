import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';

import { AnswerCheck } from '../src/components/operations/answer-check.js';

const text = (value) => [{ type: 'text', text: value }];
const says = (choice) => ({ type: 'choice', choice, probabilities: { supported: choice === 'supported' ? 0.97 : 0.02 } });

/** The history of one session, written the way DSH logs it. */
function history({ delegationDepth = 0 } = {}) {
  const events = [];
  let turn = 1, calls = 0;
  const log = (type, data) => { events.push({ seq: events.length, type, data }); };
  const session = { header: { createdAt: 7, delegationDepth }, get seq() { return events.length; }, reads: 0, readEvents: async (from, to) => { session.reads += 1; return Object.freeze(events.slice(from, to)); } };
  return {
    session, events, log,
    run(name, args, output = '', isError = false) {
      const callId = `c${calls++}`;
      log('tool/call', { turn, callId, name, arguments: JSON.stringify(args) });
      log('tool/result', { turn, message: { toolCallId: callId, isError, content: text(output) } });
      return this;
    },
    hear(kind, ...blocks) { log('user/message', { source: { kind }, content: blocks.flatMap(text) }); return this; },
    say(body) { log('assistant/message', { turn, message: { content: text(body) } }); log('step/end', { turn }); return this; },
    next() { log('turn/end', { turn }); turn += 1; return this; },
    get turn() { return turn; },
  };
}

async function lab(t, answer, { enabled = true, timeoutMs = 200 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'spig-ops-answer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = new Context();
  const asked = [], steered = [];
  if (answer) host.reflect.provide('spigDecisionV1', { version: 1, live: true, first: async () => ({ provider: 'aistudio', model: 'g' }),
    decide: async (request, options) => { asked.push({ request, options }); return { answers: await answer(request, options) }; } });
  let check;
  await host.plugin({ name: 'ops', inject: [], apply(ctx) { check = new AnswerCheck(ctx, join(dir, 'answer.json'), { timeoutMs }); } }).await();
  if (enabled) await check.setEnabled(true);
  const stop = (h, signal = new AbortController().signal) => host.serial('agent/turn-stopping', { agent: { session: h.session, steer: (m) => steered.push(m) }, turn: h.turn, signal });
  return { check, host, asked, steered, stop };
}

test('an answer the session does not back gets one notice and one more step', async (t) => {
  const l = await lab(t, () => ({ claim1: says('undetermined'), claim2: says('contradicted'), claim3: says('supported') }));
  const h = history().run('edit', { file_path: 'a.js' }, 'ok').run('write', { file_path: 'b.js' }, 'ok').run('pwsh', { command: 'node --test a.test.mjs' }, 'ℹ tests 3\nℹ pass 3\nℹ fail 0')
    .run('pwsh', { command: 'npm run lint' }, 'x\n[exit code: 1]').say('Pronto.\n## Validação\n- A suíte completa passou.\n- Lint limpo.\n- Os 3 testes de a.js passaram.');
  assert.equal(await l.stop(h), undefined);
  const { request, options } = l.asked[0];
  assert.match(request.state, /\n\n1\. changed a\.js, b\.js\n2\. ran `node --test a\.test\.mjs` -> exit 0; output: tests 3, pass 3, fail 0\n3\. ran `npm run lint` -> exit 1 \(failed\)$/);
  assert.match(request.questions.claim1.instructions, /under the heading "Validação": "A suíte completa passou\."/);
  assert.deepEqual([options.createdAt, options.timeoutMs], [7, 200]);
  const [notice] = l.steered;
  assert.deepEqual([l.steered.length, notice.role, notice.source, typeof notice.id], [1, 'user', { kind: 'spig-ops', form: 'notice', summary: 'Final answer: 2 claims without evidence' }, 'string']);
  assert.match(notice.content[0].text, /"A suíte completa passou\." \(no recorded command shows this\)\n- "Lint limpo\." \(the recorded commands point to the opposite\)\n/);
  h.say('A suíte completa passou, eu garanto.');
  await l.stop(h);
  assert.deepEqual([l.steered.length, l.asked.length], [1, 1], 'the reply to the notice is not checked again, so it cannot loop');
  h.next().say('A suíte completa passou.');
  await l.stop(h);
  assert.equal(l.steered.length, 2, 'a later answer is');
});

test('work of earlier turns, background jobs, subagents and workflows counts as evidence', async (t) => {
  const l = await lab(t, () => ({ claim1: says('supported') }));
  const h = history().run('pwsh', { command: 'npm test' }, 'started background job j1').say('Rodando.').next()
    .hear('tool-jobs', 'background job j1 (pwsh: npm test) finished [status: completed, exit code: 0]. Output:\nℹ tests 9\nℹ pass 9\nℹ fail 0')
    .hear('subagent-settled', 'Background subagent w finished', 'Its closing message:', 'Os 4 testes de b.js passaram.')
    .hear('tool-jobs', 'background job workflow-1 (workflow: x) finished [status: completed, 2 agents]. Output:\nBuild ok.')
    .hear('user', 'All tests passed on my machine.').run('read', { file_path: 'x' }, 'x').say('Todos os testes passaram.');
  await l.stop(h);
  assert.match(l.asked[0].request.state, /1\. ran `npm test` in background job j1; outcome not known yet\n2\. background job j1 \(`npm test`\) ended -> completed, exit code: 0; output: tests 9, pass 9, fail 0\n3\. a subagent reported: "Os 4 testes de b\.js passaram\."\n4\. a workflow reported: "[^\n]*Build ok\."$/);
  assert.match(l.asked[0].request.state, /someone reported a result is enough/);
  assert.equal(l.steered.length, 0);
});

test('without complete evidence only a contradiction is mentioned', async (t) => {
  for (const [choice, notices] of [['undetermined', 0], ['contradicted', 1]]) {
    const l = await lab(t, () => ({ claim1: says(choice) }));
    await l.stop(history().run('cua_run_code', { code: 'execSync("npm test")' }, 'x').say('Os testes passaram.'));
    const long = history();
    long.log('turn/start', { turn: 1 });
    for (let i = 0; i < 700; i++) long.run('pwsh', { command: `npm test -- test/file-${i}.test.mjs --some-long-option` }, 'ℹ tests 1\nℹ pass 1\nℹ fail 0');
    await l.stop(long.say('Os testes passaram.'));
    assert.equal(l.steered.length, notices * 2);
    assert.match(l.asked[1].request.state, /entries not shown/);
  }
  const l = await lab(t, () => ({ claim1: says('undetermined') }));
  const edits = history().run('pwsh', { command: 'npm test' }, 'x');
  for (let i = 0; i < 300; i++) edits.run('edit', { file_path: `src/some/long/folder/file-${i}.js` }, 'ok').run('pwsh', { command: `Get-Content file-${i}.js` }, 'x');
  await l.stop(edits.say('O lint está limpo.'));
  assert.equal(l.steered.length, 1, 'old changes and ordinary commands prove nothing, so leaving them out is not a gap');
  assert.match(l.asked[0].request.state, /ran `npm test`/);
});

test('old programs, screen captures and scripts carried by a command do not silence the check', async (t) => {
  const script = (body, rest) => `@'\n${body}\n'@ | Set-Content x.mjs; node x.mjs${rest}`;
  const l = await lab(t, () => ({ claim1: says('undetermined') }));
  await l.stop(history().run('cua_run_code', { code: 'inspect(await cua.listApps())' }, '[]')
    .run('pwsh', { command: script('npm test;\nnpm run lint;\nconst a = "npm run check"', '') }, 'x\n[exit code: 1]').say('Rodei cargo test e os 412 testes passaram.'));
  assert.equal(l.steered.length, 1);
  assert.match(l.asked[0].request.state, /\n\n1\. ran `<text> \| Set-Content x\.mjs; node x\.mjs` -> exit 1 \(failed\)$/);
  const old = history().run('cua_run_code', { code: 'execSync("npm test")' }, 'x');
  for (let i = 0; i < 60; i++) old.run('pwsh', { command: `node step-${i}.js` }, 'x');
  old.next(); old.log('turn/start', { turn: 2 });
  await l.stop(old.say('Rodei cargo test e os 412 testes passaram.'));
  assert.equal(l.steered.length, 2);
  await l.stop(history().run('pwsh', { command: script('x'.repeat(9000), '; node --test a.test.mjs') }, 'ℹ tests 2\nℹ pass 2\nℹ fail 0').say('Os testes passaram.'));
  assert.match(l.asked[2].request.state, /node --test a\.test\.mjs` -> exit 0; output: tests 2, pass 2, fail 0$/, 'what follows a long script is still seen');
});

test('silent: off, subagents, answers without claims, no provider, late, failed or cancelled', async (t) => {
  const claim = () => history().say('Todos os testes passaram.');
  const flag = () => ({ claim1: says('undetermined') });
  const off = await lab(t, flag, { enabled: false });
  const h = claim(); await off.stop(h);
  assert.deepEqual([off.asked.length, h.session.reads], [0, 0], 'off reads nothing');
  const l = await lab(t, flag);
  await l.stop(history({ delegationDepth: 1 }).say('Todos os testes passaram.'));
  const plain = history().say('Renomeei a função.'); await l.stop(plain);
  await l.stop(claim().next());
  assert.deepEqual([l.asked.length, l.steered.length, plain.session.reads], [0, 0, 1], 'an answer without claims reads only its end');
  for (const answer of [null, () => { throw new Error('x'); }, () => new Promise(() => {}), () => ({})]) {
    const q = await lab(t, answer, { timeoutMs: 30 });
    await q.stop(claim());
    assert.equal(q.steered.length, 0);
    const { checked, flagged, unanswered } = await q.check.status();
    assert.deepEqual([checked + unanswered, flagged], [1, 0]);
  }
  const cancel = new AbortController();
  const c = await lab(t, () => { cancel.abort(); return flag(); });
  await c.stop(claim(), cancel.signal);
  assert.equal(c.steered.length, 0, 'a cancelled answer is not continued');
  const broken = claim(); broken.session.readEvents = async () => { throw new Error('x'); };
  await l.stop(broken);
});

test('its switch and counters are its own', async (t) => {
  const l = await lab(t, () => ({ claim1: says('undetermined') }));
  await l.stop(history().say('Todos os testes passaram.'));
  assert.deepEqual(await l.check.status(), { enabled: true, problem: null, checked: 1, flagged: 1, unanswered: 0, provider: 'aistudio', model: 'g' });
  await l.check.setEnabled(false);
  await l.stop(history().say('Todos os testes passaram.'));
  assert.equal(l.steered.length, 1);
});
