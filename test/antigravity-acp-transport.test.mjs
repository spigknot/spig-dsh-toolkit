import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as adapterModule from '../components/subscriptions/lib/antigravity-cli-adapter.js';
import { setFastMode } from './fixtures/fast-mode-service.mjs';
import * as local from '../components/subscriptions/lib/antigravity-cli-local.js';

const message = (role,text,source) => ({role,content:[{type:'text',text}],...(source?{source:{kind:source}}:{})});
const ask = text => message('user',text,'user');
const answer = text => message('assistant',text,'model');
const emit = text => [{type:'block-start',index:0,blockType:'text'},{type:'text-delta',index:0,text},{type:'block-end',index:0,block:{type:'text',text}},{type:'finish',reason:{kind:'stop'}}];
async function collect(iter) { const chunks=[]; for await(const chunk of iter) chunks.push(chunk); return chunks; }
const failure = code => new local.AgyCliError(code,code);
async function fixture(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'spig-acp-transport-'));
  const {createAcpTransport}=await import('../components/subscriptions/lib/antigravity-acp-transport.js').catch(e=>{ if(e.code!=='ERR_MODULE_NOT_FOUND')throw e; return {}; });
  assert.equal(typeof createAcpTransport,'function','the ACP session router must be exported');
  const events=[], clients=[], warnings=[], budgets=[]; let mode='acp', behavior, replay=true;
  const make=() => createAcpTransport({root, modeOf:()=>mode,onWarn:m=>warnings.push(m),onBudget:event=>budgets.push(event),fallback:async function*(o){events.push(['fallback',o]);yield* emit('fallback');},clientFactory:o=>{
    let alive=true;
    const c={get alive(){return alive;},async initialize(){events.push(['init',o]);},async newSession({model}){events.push(['new',model]);return `agy-${clients.length}`;}, async loadSession({sessionId}){events.push(['load',sessionId]);return replay;}, async *prompt({text}){events.push(['prompt',text]);if(behavior)yield* behavior();else yield* emit('ok');},dispose(){alive=false;}};
    clients.push(c);return c;
  }});
  const transport=make(); t.after(async()=>{await transport.disposeAll();await fs.rm(root,{force:true,recursive:true});});
  const options=(messages,extra)=>({sessionId:'dsh-one',model:'gemini-4-hydrogen-low',messages,...extra});
  return {root,events,clients,warnings,budgets,make,transport,options,setBehavior:b=>behavior=b,setReplay:b=>replay=b,setMode:m=>mode=m};
}

test('incremental turn does not resend the prior history after a matching answer', async t=>{
  const f=await fixture(t), first=ask('historic secret'), second=ask('current question');
  await collect(f.transport.stream(f.options([first])));
  await collect(f.transport.stream(f.options([first,answer('ok'),second])));
  const prompts=f.events.filter(([type])=>type==='prompt');
  assert.equal(f.clients.length,1);
  assert.match(prompts[0][1],/historic secret/);
  assert.doesNotMatch(prompts[1][1],/historic secret/);
  assert.ok(prompts[1][1].endsWith('current question'));
});

test('restores persisted binding with replay and rebuilds if replay is absent', async t=>{
  const f=await fixture(t), a=ask('original'), b=ask('next');
  await collect(f.transport.stream(f.options([a]))); await f.transport.disposeAll();
  const restored=f.make();t.after(()=>restored.disposeAll());
  await collect(restored.stream(f.options([a,answer('ok'),b])));
  assert.deepEqual(f.events.filter(([type])=>type==='load'),[['load','agy-1']]);
  assert.doesNotMatch(f.events.filter(([type])=>type==='prompt').at(-1)[1],/original/);
  await restored.disposeAll();f.setReplay(false);
  const third=f.make();t.after(()=>third.disposeAll());
  await collect(third.stream(f.options([a,answer('ok'),b,answer('ok'),ask('third')])));
  assert.match(f.events.filter(([type])=>type==='prompt').at(-1)[1],/original/);
  assert.deepEqual(f.budgets.filter(({ stage }) => stage === 'context-delivery' || stage === 'session/load')
    .map(({ stage, outcome, reasonCode, incremental, retryAttempt }) => [stage, outcome, reasonCode, incremental, retryAttempt]), [
    ['context-delivery', 'normal', 'fits', false, 0],
    ['context-delivery', 'normal', 'fits', true, 0],
    ['session/load', 'retry', 'acp-reload-rejected', true, 1],
    ['context-delivery', 'normal', 'fits', false, 1],
  ]);
  assert.doesNotMatch(JSON.stringify(f.budgets), /original|dsh-one|agy-1/u);
});

test('prefix rewrite, model change and workspace change each rebuild',async t=>{
  const f=await fixture(t);
  await collect(f.transport.stream(f.options([ask('original')])));
  const rewritten=[ask('checkpoint'),answer('ok'),ask('after compact')];
  await collect(f.transport.stream(f.options(rewritten)));
  await collect(f.transport.stream(f.options([...rewritten,answer('ok'),ask('after model')],{model:'another-model'})));
  await collect(f.transport.stream(f.options([...rewritten,answer('ok'),ask('after model'),answer('ok'),ask('after dir')],{model:'another-model',workspaceDir:os.tmpdir()})));
  assert.equal(f.events.filter(([type])=>type==='new').length,4);
  assert.match(f.events.filter(([type])=>type==='prompt').at(-1)[1],/checkpoint/);
});

test('a transport failure before output falls back, including after handshake',async t=>{
  const f=await fixture(t);f.setBehavior(function*(){throw new local.AgyCliError('PRIVATE PROMPT CONTENT','ACP_TRANSPORT');});
  assert.equal((await collect(f.transport.stream(f.options([ask('current')]))))[1].text,'fallback');
  assert.equal(f.warnings.length,1);assert.equal(f.clients[0].alive,false);
  assert.match(f.warnings[0], /ACP_TRANSPORT, stage=session\/prompt.*operation=[a-f0-9]{12}/u);
  assert.doesNotMatch(f.warnings[0], /PRIVATE PROMPT CONTENT/u);
  const [decision] = f.budgets.filter(({ outcome }) => outcome === 'fallback');
  const { requestCorrelation, ...fields } = decision;
  assert.match(requestCorrelation, /^[a-f0-9]{12}$/u);
  assert.ok(f.budgets.every(event => event.requestCorrelation === requestCorrelation));
  await collect(f.transport.stream(f.options([ask('current')])));
  assert.notEqual(f.budgets.at(-1).requestCorrelation, requestCorrelation, 'even identical input starts a different operation');
  assert.deepEqual({ ...fields, elapsedMs: 0 }, {
    event: 'agy-budget', transport: 'stream-json', stage: 'session/prompt', outcome: 'fallback', reasonCode: 'acp-transport',
    limitBytes: 180_000, fullTextBytes: Buffer.byteLength(local.finalPrompt('current', local.agyRouteFix())),
    utf8Buckets: 'unknown', archiveBytes: 0, archivesCreated: 0, incremental: false, retryAttempt: 0, elapsedMs: 0,
  });
  assert.doesNotMatch(JSON.stringify(f.budgets), /PRIVATE PROMPT CONTENT|dsh-one/u);
});

test('Fast Mode ACP fallback measures the same excerpt as CLI, not the oversized original', async t => {
  const f = await fixture(t);
  setFastMode(true);
  t.after(() => setFastMode(false));
  f.setBehavior(function* () { setFastMode(false); throw failure('ACP_TRANSPORT'); });
  const id = 'agy_fast_grep_0123456789ab';
  const tools = [{ name: 'grep', parameters: { properties: { pattern: { type: 'string' } } } }];
  const options = f.options([ask('look'), { role: 'assistant', content: [{ type: 'tool-call', name: 'grep', id, arguments: '{"pattern":"x"}' }] },
    { role: 'tool', toolCallId: id, content: 'g'.repeat(220_000) }], { tools });
  await collect(f.transport.stream(options));
  const handoff = f.events.find(([kind]) => kind === 'fallback')?.[1];
  assert.equal(handoff?.fastMode, true);
  const delivered = f.budgets.find(e => e.stage === 'context-delivery');
  assert.equal(delivered.fastSavedBytes, 220_000 - 8192);
  assert.equal(delivered.fullTextBytes, f.budgets.find(e => e.outcome === 'fallback').fullTextBytes);
  assert.ok(delivered.fullTextBytes < 12000);
  assert.equal(handoff.messages.at(-1).content.length, 220_000);
});

test('never fall back on semantic failures or after the first emitted block',async t=>{
  const f=await fixture(t);
  for(const code of ['RATE_LIMIT','AUTH','ABORTED','INVALID_REQUEST','EMPTY_RESPONSE']){
    f.setBehavior(function*(){throw failure(code);});
    await assert.rejects(collect(f.transport.stream(f.options([ask('current')]))),{code});
  }
  f.setBehavior(function*(){yield emit('partial')[0];throw failure('ACP_TRANSPORT');});
  await assert.rejects(collect(f.transport.stream(f.options([ask('current')]))),{code:'ACP_TRANSPORT'});
  assert.equal(f.events.filter(([type])=>type==='fallback').length,0);
});

test('CLI recovery handoff is reported on the next attempt without re-entering ACP', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spig-acp-cli-retry-'));
  const { createAcpTransport } = await import('../components/subscriptions/lib/antigravity-acp-transport.js');
  const budgets = [];
  let cliCalls = 0;
  const transport = createAcpTransport({ root, modeOf: () => 'acp', onBudget: event => budgets.push(event),
    clientFactory: () => ({ alive: true, async initialize() { throw failure('ACP_TRANSPORT'); }, dispose() {} }),
    fallback: async function* () { if (++cliCalls === 1) throw failure(local.AGY_PROMPT_TOO_LARGE); yield* emit('CLI retry'); },
  });
  t.after(async () => { await transport.disposeAll(); await fs.rm(root, { recursive: true, force: true }); });
  const options = { sessionId: 'PRIVATE_SESSION', messages: [ask('PRIVATE_REQUEST')] };
  await assert.rejects(collect(transport.stream(options)), { code: local.AGY_PROMPT_TOO_LARGE });
  assert.equal((await collect(transport.stream(options)))[1].text, 'CLI retry');
  assert.deepEqual(budgets.map(({ stage, outcome, reasonCode, retryAttempt }) => [stage, outcome, reasonCode, retryAttempt]), [
    ['initialize', 'fallback', 'acp-transport', 0], ['routing', 'retry', 'fallback-retry', 0],
  ]);
  assert.notEqual(budgets[0].requestCorrelation, budgets[1].requestCorrelation, 'route hint without a DSH recovery handoff cannot inherit identity');
});

/** A transport whose prompt, client shutdown and CLI turn each wait for the test. */
async function gated(t, { fallback } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spig-acp-stop-'));
  const { createAcpTransport } = await import('../components/subscriptions/lib/antigravity-acp-transport.js');
  const gate = () => { let open; const wait = new Promise(r => { open = r; }); return { open, wait }; };
  const g = { prompted: gate(), failPrompt: gate(), closing: gate(), closed: gate(), cliStarted: gate(), cliDone: gate(), cli: 0 };
  const transport = createAcpTransport({ root, modeOf: () => 'acp',
    clientFactory: () => ({ alive: true, async initialize() {}, async newSession() { return 'agy'; },
      async *prompt() { g.prompted.open(); await g.failPrompt.wait; throw failure('ACP_TRANSPORT'); },
      dispose() { this.alive = false; g.failPrompt.open(); g.closing.open(); return g.closed.wait; } }),
    fallback: async function* (o) { g.cli++; if (fallback) { yield* fallback(g, o); return; } g.cliStarted.open(); await g.cliDone.wait; yield* emit('cli'); } });
  t.after(async () => { g.closed.open(); g.cliDone.open(); await transport.disposeAll(); await fs.rm(root, { recursive: true, force: true }); });
  const request = extra => ({ sessionId: 'dsh', model: 'm', messages: [ask('current')], ...extra });
  return { g, transport, request };
}

test('a stopped transport starts nothing, whatever the route of the request', async t => {
  const f = await fixture(t);
  await f.transport.disposeAll();
  for (const extra of [{}, { purpose: 'title' }, { sessionId: undefined }]) {
    await assert.rejects(collect(f.transport.stream(f.options([ask('current')], extra))), { code: 'ACP_TRANSPORT' });
  }
  assert.deepEqual(f.events, []);
});

test('stopping during a prompt ends the turn without a CLI process', async t => {
  const { g, transport, request } = await gated(t);
  g.closed.open();
  const turn = assert.rejects(collect(transport.stream(request())), { code: 'ACP_TRANSPORT' });
  await g.prompted.wait; await transport.disposeAll(); await turn;
  assert.equal(g.cli, 0);
});

test('stopping while the CLI fallback is being prepared cancels the fallback', async t => {
  const { g, transport, request } = await gated(t);
  const turn = assert.rejects(collect(transport.stream(request())), { code: 'ACP_TRANSPORT' });
  await g.prompted.wait; g.failPrompt.open(); await g.closing.wait;
  const stopped = transport.disposeAll();
  g.closed.open(); await stopped; await turn;
  assert.equal(g.cli, 0);
});

test('the session stays busy until its CLI fallback ends or is abandoned', async t => {
  const { g, transport, request } = await gated(t);
  g.closed.open(); g.failPrompt.open();
  const first = collect(transport.stream(request()));
  await g.cliStarted.wait;
  await assert.rejects(collect(transport.stream(request())), { code: 'INVALID_REQUEST' });
  assert.equal(g.cli, 1);
  g.cliDone.open();
  assert.equal((await first)[1].text, 'cli');
  const abandoned = transport.stream(request());
  await abandoned.next(); await abandoned.return();
  assert.equal((await collect(transport.stream(request())))[1].text, 'cli', 'an abandoned turn frees the session');
});

test('a request handed back to the CLI also keeps its session busy', async t => {
  const { g, transport, request } = await gated(t, { fallback: async function* (g) {
    if (g.cli === 1) throw failure(local.AGY_PROMPT_TOO_LARGE);
    g.cliStarted.open(); await g.cliDone.wait; yield* emit('retried');
  } });
  g.closed.open(); g.failPrompt.open();
  await assert.rejects(collect(transport.stream(request())), { code: local.AGY_PROMPT_TOO_LARGE });
  const retry = collect(transport.stream(request()));
  await g.cliStarted.wait;
  await assert.rejects(collect(transport.stream(request())), { code: 'INVALID_REQUEST' });
  g.cliDone.open();
  assert.equal((await retry)[1].text, 'retried');
  assert.equal(g.cli, 2);
});

test('compaction purpose and compaction mode bypass ACP; switching back restores the fallback',async t=>{
  const f=await fixture(t);
  f.setMode('compaction');await collect(f.transport.stream(f.options([ask('current')])));
  f.setMode('acp');await collect(f.transport.stream(f.options([ask('current')],{purpose:'compaction'})));
  await collect(f.transport.stream(f.options([ask('current')])));
  f.setMode('compaction');await collect(f.transport.stream(f.options([ask('current')])));
  assert.deepEqual(f.events.map(([type])=>type),['fallback','fallback','init','new','prompt','fallback']);
});

test('the default CLI fallback inherits the ACP budget sink without spawning on refusal', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spig-acp-default-fallback-'));
  const { createAcpTransport } = await import('../components/subscriptions/lib/antigravity-acp-transport.js');
  const budgets = [];
  const transport = createAcpTransport({ root, modeOf: () => 'acp', onBudget: event => budgets.push(event) });
  t.after(async () => { await transport.disposeAll(); await fs.rm(root, { recursive: true, force: true }); });
  await assert.rejects(collect(transport.stream({ purpose: 'compaction', messages: [ask('é'.repeat(100_000))] })), { code: 'INVALID_REQUEST' });
  assert.match(budgets[0].requestCorrelation, /^[a-f0-9]{12}$/u);
  assert.equal(budgets[1].requestCorrelation, budgets[0].requestCorrelation, 'CLI auxiliary run inherits the operation, not a session');
  assert.deepEqual(budgets.map(({ stage, reasonCode }) => [stage, reasonCode]), [
    ['routing', 'auxiliary'], ['cli-prompt', 'compaction-input-over-limit'],
  ]);
});

test('uses the async chunk branch without changing the legacy run branch',async()=>{
  const adapter=adapterModule.createCliAdapter({list:async()=>[{id:'probe',name:'Probe'}],run:async()=>{throw new Error('legacy run should not be called');},stream:async function*(){yield* emit('live');}});
  assert.equal((await collect(adapter.stream({model:'probe'})))[1].text,'live');
});

test('long-session timeout at session/prompt retries ACP on a fresh session instead of falling back to CLI compaction', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spig-acp-long-retry-'));
  const { createAcpTransport } = await import('../components/subscriptions/lib/antigravity-acp-transport.js');
  const warnings = [], fallbacks = [], newSessions = [], prompts = [], budgets = [];
  let promptAttempts = 0;
  const transport = createAcpTransport({
    root,
    modeOf: () => 'acp',
    onWarn: m => warnings.push(m),
    onBudget: event => budgets.push(event),
    fallback: async function* (o) { fallbacks.push(o); yield* emit('fallback'); },
    clientFactory: () => ({
      alive: true,
      async initialize() {},
      async newSession() { const id = `agy-${newSessions.length + 1}`; newSessions.push(id); return id; },
      async loadSession() { return true; },
      async *prompt({ text }) {
        prompts.push(text);
        promptAttempts += 1;
        if (promptAttempts === 1) throw new local.AgyCliError('timed out', 'TIMEOUT', { acpDiagnostic: 'session/prompt idle timeout; 0 update(s)' });
        yield* emit('recovered-on-acp');
      },
      dispose() { this.alive = false; },
    }),
  });
  t.after(async () => { await transport.disposeAll(); await fs.rm(root, { force: true, recursive: true }); });
  const big = 'h'.repeat(95_000);
  const messages = [ask(big), answer(big), ask('current question')];
  const chunks = await collect(transport.stream({ sessionId: 'dsh-long-timeout', model: 'gemini-4-hydrogen-low', messages }));
  assert.equal(chunks.find(c => c.type === 'text-delta')?.text, 'recovered-on-acp');
  assert.equal(fallbacks.length, 0, 'must not fall back to stream-json when history exceeds CLI ceiling');
  assert.equal(newSessions.length, 2, 'must recreate ACP session on retry');
  assert.deepEqual(budgets.map(({ stage, outcome, reasonCode, retryAttempt }) => [stage, outcome, reasonCode, retryAttempt]), [
    ['context-delivery', 'adapted', 'archive-created', 0],
    ['session/prompt', 'retry', 'acp-timeout', 1],
    ['context-delivery', 'adapted', 'archive-created', 1],
  ]);
  assert.match(budgets[0].requestCorrelation, /^[a-f0-9]{12}$/u);
  assert.equal(new Set(budgets.map(event => event.requestCorrelation)).size, 1);
  assert.ok(warnings.some(w => /retrying ACP on a fresh session/u.test(w) && /TIMEOUT/u.test(w) && w.includes('stage=session/prompt')));
});

test('long-session handshake rejection refuses destructive stream-json fallback without blind ACP retry', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spig-acp-handshake-block-'));
  const { createAcpTransport } = await import('../components/subscriptions/lib/antigravity-acp-transport.js');
  const warnings = [], fallbacks = [], budgets = [];
  let initCalls = 0;
  const transport = createAcpTransport({
    root,
    modeOf: () => 'acp',
    onWarn: m => warnings.push(m),
    onBudget: event => budgets.push(event),
    fallback: async function* (o) { fallbacks.push(o); yield* emit('fallback'); },
    clientFactory: () => ({
      alive: true,
      async initialize() {
        initCalls += 1;
        throw new local.AgyCliError('handshake rejected', 'ACP_TRANSPORT', { acpDiagnostic: 'unsupported-cli-version; CLI 2.0.0' });
      },
      async newSession() { throw new Error('must not run'); },
      async loadSession() { throw new Error('must not run'); },
      async *prompt() { throw new Error('must not run'); },
      dispose() { this.alive = false; },
    }),
  });
  t.after(async () => { await transport.disposeAll(); await fs.rm(root, { force: true, recursive: true }); });
  const big = 'h'.repeat(95_000);
  const messages = [ask(big), answer(big), ask('current question')];
  await assert.rejects(
    collect(transport.stream({ sessionId: 'dsh-long-handshake', model: 'gemini-4-hydrogen-low', messages })),
    (err) => {
      assert.equal(err.code, 'ACP_TRANSPORT');
      assert.ok(err.message.includes('stage=initialize'));
      assert.ok(err.message.includes('unsupported-cli-version; CLI 2.0.0'));
      assert.match(err.message, /would force compaction/u);
      return true;
    },
  );
  assert.equal(initCalls, 1, 'handshake failure must not waste a blind ACP retry');
  const [blocked] = budgets;
  assert.deepEqual([blocked?.stage, blocked?.outcome, blocked?.reasonCode, blocked?.transport], ['initialize', 'rejected', 'fallback-over-limit', 'stream-json']);
  assert.match(blocked.requestCorrelation, /^[a-f0-9]{12}$/u);
  assert.ok(blocked.fullTextBytes > blocked.limitBytes);
  assert.equal(blocked.deliveredTextBytes, 0);
  assert.equal(fallbacks.length, 0, 'must not fall back to stream-json and force compaction');
  assert.ok(warnings.some(w => w.includes('stage=initialize') && w.includes('unsupported-cli-version')));
});

test('a request whose essential part exceeds the ACP budget never reaches session/prompt or the fallback',async t=>{
  const f=await fixture(t);
  await assert.rejects(collect(f.transport.stream(f.options([ask(`HUGE ${'é'.repeat(80_000)}`)]))),err=>err.code==='INVALID_REQUEST'&&err.reason==='essential');
  assert.equal(f.events.filter(([type])=>type==='prompt').length,0,'no RPC carries an oversized prompt');
  assert.equal(f.events.filter(([type])=>type==='fallback').length,0,'a budget refusal is not a transport failure');
  const archives=(await fs.readdir(f.root,{recursive:true})).filter(name=>/agy-(?:context|tool-results)-.+\.md$/u.test(name));
  assert.deepEqual(archives,[],'nothing is archived for a refused request');
});

test('a ~1 MB current task reaches session/prompt within the ACP budget with a persisted archive and the allowed reader',async t=>{
  const f=await fixture(t);
  const messages=[ask('old question'),answer('old answer'),ask('TASK-REQUEST inspect every module')];
  for(let step=0;step<150;step+=1){
    const id=`c_${step}`;
    messages.push({role:'assistant',content:[{type:'text',text:`progress ${step} ${'p'.repeat(1_500)}`},{type:'tool-call',id,name:'read',arguments:'{}'}]});
    messages.push({role:'tool',toolCallId:id,content:[{type:'text',text:`${step===0?'FACT-TRANSPORT ':''}${'r'.repeat(5_000)}`}]});
  }
  messages.push(ask('LAST-REQUEST keep going'));
  await collect(f.transport.stream(f.options(messages)));
  const [prompt]=f.events.filter(([type])=>type==='prompt').map(([,text])=>text);
  assert.ok(Buffer.byteLength(prompt,'utf8')<=150_000,`${Buffer.byteLength(prompt,'utf8')} bytes`);
  assert.ok(prompt.endsWith('LAST-REQUEST keep going'));
  assert.match(prompt,/TASK-REQUEST inspect every module/u);
  assert.equal(f.events.find(([type])=>type==='init')[1].denyNativeTools,false);
  assert.match(prompt,/read_file \(StartLine\/EndLine/u,'without the bridge the CLI reader is the allowed one');
  const archivePath=/Archive: (\S+\.md)/u.exec(prompt)?.[1];
  assert.ok(archivePath,'the prompt names one archive');
  assert.match(await fs.readFile(archivePath,'utf8'),/FACT-TRANSPORT/u,'the archive was stored before the RPC');
});

test('an ACP setup failure does not fall back when the CLI representation is unsupported', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spig-acp-unrepresentable-'));
  const { createAcpTransport } = await import('../components/subscriptions/lib/antigravity-acp-transport.js');
  let fallbacks = 0;
  const transport = createAcpTransport({ root, modeOf: () => 'acp',
    fallback: async function* () { fallbacks++; yield* emit('fallback'); },
    clientFactory: () => ({ alive: true, async initialize() { throw failure('ACP_TRANSPORT'); }, dispose() {} }) });
  t.after(async () => { await transport.disposeAll(); await fs.rm(root, { force: true, recursive: true }); });
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'image', data: 'fake' }] }];
  await assert.rejects(collect(transport.stream({ sessionId: 'unsupported', model: 'gemini-4-hydrogen-low', messages })), { code: 'ACP_TRANSPORT' });
  assert.equal(fallbacks, 0);
});

test('transport switch defaults to compaction and changes only on valid values',()=>{
  assert.equal(local.agyTransport?.(),'compaction');
  local.setAgyTransport('acp');assert.equal(local.agyTransport(),'acp');
  assert.throws(()=>local.setAgyTransport('other'));
  local.setAgyTransport('compaction');
});

test('restart with partial replay preserves the second committed turn, full replay stays incremental, and cancellation never resends', async (t) => {
  const { createHash } = await import('node:crypto');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spig-acp-replay-check-'));
  const { createAcpTransport } = await import('../components/subscriptions/lib/antigravity-acp-transport.js');
  const loadCalls = [];
  const promptCalls = [];
  let loadBehavior = async () => true;
  let nextAnswer = 'ans-1';
  let seq = 0;
  const make = () => createAcpTransport({
    root,
    modeOf: () => 'acp',
    fallback: async function* () { throw new Error('unexpected fallback'); },
    clientFactory: () => {
      let alive = true;
      return {
        get alive() { return alive; },
        async initialize() {},
        async newSession() { return `agy-${++seq}`; },
        async loadSession(params) {
          loadCalls.push(params);
          return loadBehavior(params);
        },
        async *prompt({ text }) {
          promptCalls.push(text);
          yield* emit(nextAnswer);
        },
        dispose() { alive = false; },
      };
    },
  });
  t.after(async () => { await fs.rm(root, { force: true, recursive: true }); });

  const t1 = ask('turn-one-fact');
  const t2 = ask('turn-two-fact');
  const t3 = ask('turn-three-question');
  const first = make();
  t.after(() => first.disposeAll());
  await collect(first.stream({ sessionId: 'dsh-r', model: 'gemini-4-hydrogen-low', messages: [t1] }));
  nextAnswer = 'ans-2';
  await collect(first.stream({ sessionId: 'dsh-r', model: 'gemini-4-hydrogen-low', messages: [t1, answer('ans-1'), t2] }));
  await first.disposeAll();

  // Restart with partial replay (only turn 1 replayed -> loadSession checks expectedTurns=2 and rejects).
  const ans2Digest = createHash('sha256').update('ans-2').digest('hex');
  loadBehavior = async (params) => {
    assert.equal(params.expectedTurns, 2, 'transport must pass committed turn count to loadSession');
    assert.equal(params.expectedLastAnswerDigest, ans2Digest, 'transport must pass last answer digest');
    return false; // partial replay rejected
  };
  nextAnswer = 'ans-3';
  const second = make();
  t.after(() => second.disposeAll());
  await collect(second.stream({ sessionId: 'dsh-r', model: 'gemini-4-hydrogen-low', messages: [t1, answer('ans-1'), t2, answer('ans-2'), t3] }));
  assert.match(promptCalls.at(-1), /turn-two-fact/, 'second committed turn must not be lost on partial replay');
  await second.disposeAll();

  // Restart with full replay confirmed -> stays incremental.
  loadBehavior = async (params) => {
    assert.equal(params.expectedTurns, 1, 'rebuilt session now has 1 committed turn');
    return true;
  };
  nextAnswer = 'ans-4';
  const third = make();
  t.after(() => third.disposeAll());
  const t4 = ask('turn-four-question');
  await collect(third.stream({ sessionId: 'dsh-r', model: 'gemini-4-hydrogen-low', messages: [t1, answer('ans-1'), t2, answer('ans-2'), t3, answer('ans-3'), t4] }));
  assert.doesNotMatch(promptCalls.at(-1), /turn-two-fact/, 'confirmed replay stays incremental');
  await third.disposeAll();

  // Cancellation during loadSession must not trigger a resend.
  const promptsBeforeCancel = promptCalls.length;
  const controller = new AbortController();
  loadBehavior = async () => {
    controller.abort();
    throw new local.AgyCliError('cancelled', 'ABORTED');
  };
  const fourth = make();
  t.after(() => fourth.disposeAll());
  await assert.rejects(
    collect(fourth.stream({ sessionId: 'dsh-r', model: 'gemini-4-hydrogen-low', signal: controller.signal, messages: [t1, answer('ans-1'), t2, answer('ans-2'), t3, answer('ans-3'), t4, answer('ans-4'), ask('turn-five')] })),
    { code: 'ABORTED' },
  );
  assert.equal(promptCalls.length, promptsBeforeCancel, 'cancellation must not trigger resend');
});

test('ACP resolves attached, image-only, and tool-result images, keeps incremental turns lean, and protects auxiliary/fallback routes', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spig-acp-images-'));
  const { createAcpTransport } = await import('../components/subscriptions/lib/antigravity-acp-transport.js');
  const prompts = [];
  const fallbackCalls = [];
  const reads = [];
  let seq = 0;
  let promptFailCount = 0;
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const jpgBytes = Buffer.from([255, 216, 255, 224, 5, 6, 7, 8]);
  const blobs = new Map([
    ['sha256:img1', { data: pngBytes, ref: { attachmentId: 'sha256:img1', mediaType: 'image/png', bytes: pngBytes.length, width: 64, height: 64, name: 'screen.png' } }],
    ['sha256:img2', { data: jpgBytes, ref: { attachmentId: 'sha256:img2', mediaType: 'image/jpeg', bytes: jpgBytes.length, width: 32, height: 32, name: 'tool.jpg' } }],
  ]);
  const attachments = {
    async readImage(ref) {
      reads.push(ref.attachmentId);
      const entry = blobs.get(ref.attachmentId);
      if (!entry) throw new Error(`missing ${ref.attachmentId}`);
      return entry;
    },
  };
  let nextReply = () => 'saw-image';
  const transport = createAcpTransport({
    root,
    modeOf: () => 'acp',
    resolveAttachments: () => attachments,
    fallback: async function* (opts) { fallbackCalls.push(opts); yield* emit('fallback-summary'); },
    clientFactory: () => {
      let alive = true;
      return {
        get alive() { return alive; },
        async initialize() {},
        async newSession() { return `agy-img-${++seq}`; },
        async loadSession() { return true; },
        async *prompt({ text, images }) {
          if (promptFailCount > 0) {
            promptFailCount -= 1;
            throw failure('ACP_TRANSPORT');
          }
          prompts.push({ text, images: images ?? [] });
          yield* emit(nextReply(text));
        },
        dispose() { alive = false; },
      };
    },
  });
  t.after(async () => { await transport.disposeAll(); await fs.rm(root, { force: true, recursive: true }); });

  const tools = [{ name: 'read_image', description: 'Read image', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } }];

  // 1) User attaches an image with no text (image-only turn) on Neon.
  const ref1 = blobs.get('sha256:img1').ref;
  const imgOnlyTurn = { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: ref1 }] };
  await collect(transport.stream({ sessionId: 'img-s1', model: 'gemini-4-neon-high', tools, messages: [imgOnlyTurn] }));
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].text.includes('[Attached image #1 (image/png)]'));
  assert.deepEqual(prompts[0].images, [{ data: pngBytes.toString('base64'), mimeType: 'image/png' }]);
  assert.deepEqual(reads, ['sha256:img1']);

  // 2) Incremental text-only follow-up emits a bridged read_image call and must NOT re-read or re-send image #1.
  const tag = /<(dsh_tc_[0-9a-f]{12})>/u.exec(prompts[0].text)?.[1];
  assert.ok(tag, 'bridge tag must be present in initial prompt');
  nextReply = () => `<${tag}>{"name":"read_image","arguments":{"file_path":"tool.jpg"}}</${tag}>`;
  const followUp = ask('read tool.jpg');
  const step2 = await collect(transport.stream({ sessionId: 'img-s1', model: 'gemini-4-neon-high', tools, messages: [imgOnlyTurn, answer('saw-image'), followUp] }));
  const emittedCall = step2.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')?.block;
  assert.equal(emittedCall?.name, 'read_image');
  assert.equal(prompts.length, 2);
  assert.deepEqual(prompts[1].images, []);
  assert.deepEqual(reads, ['sha256:img1']);

  // 3) Incremental tool result carrying an image (read_image) sends only the new image inline in ACP.
  nextReply = () => 'saw-image';
  const ref2 = blobs.get('sha256:img2').ref;
  const toolCall = { role: 'assistant', content: [emittedCall] };
  const toolResult = { role: 'tool', toolCallId: emittedCall.id, content: [{ type: 'text', text: 'loaded' }, { type: 'image', attachment: ref2 }] };
  await collect(transport.stream({ sessionId: 'img-s1', model: 'gemini-4-neon-high', tools, messages: [imgOnlyTurn, answer('saw-image'), followUp, toolCall, toolResult] }));
  assert.equal(prompts.length, 3);
  assert.ok(prompts[2].text.includes('[Attached image #1 (image/jpeg)]'));
  assert.deepEqual(prompts[2].images, [{ data: jpgBytes.toString('base64'), mimeType: 'image/jpeg' }]);
  assert.deepEqual(reads, ['sha256:img1', 'sha256:img2']);

  // 4) Switching model (Neon -> Carbon) rebuilds ACP session and respects offloaded:true on older images.
  const offloadedFirst = { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: ref1, offloaded: true }] };
  const carbonAsk = ask('compare on carbon');
  const readsBeforeCarbon = reads.length;
  await collect(transport.stream({ sessionId: 'img-s1', model: 'gemini-4-carbon-high', tools, messages: [offloadedFirst, answer('saw-image'), followUp, toolCall, toolResult, answer('saw-image'), carbonAsk] }));
  assert.equal(prompts.length, 4);
  assert.ok(prompts[3].text.includes('image omitted to fit request image limits; sha256:img1'));
  assert.deepEqual(prompts[3].images, [{ data: jpgBytes.toString('base64'), mimeType: 'image/jpeg' }]);
  assert.deepEqual(reads.slice(readsBeforeCarbon), ['sha256:img2']);

  // 5) Auxiliary compaction bypasses ACP and projects images to text so stream-json never throws UNSUPPORTED_CONTENT.
  await collect(transport.stream({ sessionId: 'img-s1', model: 'gemini-4-hydrogen-medium', purpose: 'compaction', messages: [imgOnlyTurn, answer('saw-image'), ask('summarize')] }));
  assert.equal(fallbackCalls.length, 1);
  assert.equal(fallbackCalls[0].messages[0].content[0].type, 'text');
  assert.ok(fallbackCalls[0].messages[0].content[0].text.includes('screen.png'));

  // 6) Transient ACP prompt failure on an image request retries ACP once and never falls back to text-only stream-json.
  promptFailCount = 1;
  const fallbacksBefore = fallbackCalls.length;
  await collect(transport.stream({ sessionId: 'img-retry', model: 'gemini-4-hydrogen-low', messages: [imgOnlyTurn] }));
  assert.equal(fallbackCalls.length, fallbacksBefore, 'image request must retry ACP, never fall back to stream-json');
  assert.deepEqual(prompts.at(-1).images, [{ data: pngBytes.toString('base64'), mimeType: 'image/png' }]);

  // 7) Repeated ACP prompt failure rejects with ACP_TRANSPORT and still never falls back to stream-json.
  promptFailCount = 5;
  await assert.rejects(
    collect(transport.stream({ sessionId: 'img-fail', model: 'gemini-4-carbon-medium', messages: [imgOnlyTurn] })),
    { code: 'ACP_TRANSPORT' },
  );
  assert.equal(fallbackCalls.length, fallbacksBefore);
});

test('ACP throws IMAGE_OFFLOAD_REQUIRED with offloadImages when inline images exceed imageBudgetBytes', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spig-acp-img-offload-'));
  const { createAcpTransport } = await import('../components/subscriptions/lib/antigravity-acp-transport.js');
  const big = Buffer.alloc(120, 7);
  const ref = { attachmentId: 'sha256:big', mediaType: 'image/png', bytes: big.length, width: 100, height: 100 };
  const transport = createAcpTransport({
    root,
    modeOf: () => 'acp',
    imageBudgetBytes: 200,
    hostSupportsImageOffload: () => true,
    resolveAttachments: () => ({ async readImage() { return { data: big, ref }; } }),
    clientFactory: () => ({ alive: true, async initialize() {}, async newSession() { return 's'; }, async loadSession() { return false; }, async *prompt() { yield* emit('ok'); }, dispose() {} }),
  });
  t.after(async () => { await transport.disposeAll(); await fs.rm(root, { force: true, recursive: true }); });
  const msg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: ref }, { type: 'image', attachment: ref }] };
  await assert.rejects(
    collect(transport.stream({ sessionId: 'offload-s', model: 'gemini-4-neon-high', messages: [msg] })),
    (err) => err.code === 'IMAGE_OFFLOAD_REQUIRED' && err.offloadImages === 1,
  );
});
