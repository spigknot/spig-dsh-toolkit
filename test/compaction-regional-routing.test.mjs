import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installCompactionRouting, RECOVERY_MAX_CALLS } from '../src/components/compaction-selector/routing.js';

const tail = 'You are performing a CONTEXT CHECKPOINT COMPACTION. Condense.';
const text = (role, text, extra = {}) => ({role, content:[{type:'text', text}], ...extra});
const frame = middle => [text('system','head'), ...middle, text('user',tail)];
const meter = { estimateMessage: m => 3 + Math.ceil(JSON.stringify(m.content).length / 4) };
const primary = {provider:'external',model:'large'};
const source = {kind:'model', provider:'antigravity', model:'neon', replayState:{trace:'PRIVATE'}};
const pairs = (n, size = 40_000) => frame(Array.from({length:n}, (_,i) => [
  {role:'assistant', id:`a${i}`, source, content:[{type:'tool-call', id:`c${i}`, name:'read', arguments:'{}'}]},
  text('tool', 'a'.repeat(size), {id:`r${i}`, source:{kind:'tool',callId:`c${i}`},toolCallId:`c${i}`}),
]).flat());
function harness({selection = {primary}, window = 72_000, respond, extra = {}, options = {}, privateOutput = false} = {}) {
  const hooks = new Map(), calls = [], notices = [], outcomes = [], output = [];
  const ctx = {get:name => name === 'tokenMeter' ? meter : undefined,on:(key,cb) => {hooks.set(key,cb);return () => hooks.delete(key);}};
  installCompactionRouting(ctx, {store:{get:() => ({useAntigravity:true,...selection})},onHealth:n => notices.push(n),onOutcome:o=>outcomes.push(o),...extra});
  const runtime = {
    async resolveModelInfo(provider, model) {
      return {provider,id:model,context:{contextWindow:provider==='antigravity'?1_048_576:window},defaultMaxTokens:2048};
    },
    async *stream(o) {
      calls.push(o);
      const result = respond ? await respond(o, calls.length) : `part ${calls.length}`;
      if (privateOutput) {
        yield {type:'block-end',index:0,block:{type:'reasoning',text:'PRIVATE'}};
        yield {type:'block-end',index:1,block:{type:'text',text:result,signature:'PRIVATE'}};
        yield {type:'finish',reason:{kind:'stop'},replayState:{response:'PRIVATE'}};
        return;
      }
      yield {type:'block-end',index:0,block:{type:'text',text:result}};
      yield {type:'finish',reason:{kind:'stop'}};
    },
  };
  async function run(messages) {
    const req = {provider:'antigravity',model:'neon', sessionId:'s', purpose:'compaction',signal:new AbortController().signal,
      tools:[{name:'old',parameters:{},description:'never execute'}],toolHistory:{tools:[],updates:[]},messages,...options};
    for await (const c of hooks.get('llm/stream').call(runtime, req, () => assert.fail('unexpected native passthrough'))) output.push(c);
    hooks.get('session/event')({id:'s'}, {type:'compaction/summary',data:{turn:3}});
  }
  return {run,calls,notices,outcomes,output};
}

test('preflight regional: 6 pares intactos em 2 metades; DSH recebe apenas a união completa', async () => {
  const h = harness();
  const input = pairs(6);
  await h.run(input);
  assert.deepEqual(h.calls.map(c=>c.provider), ['external','external']);
  const groups = h.calls.map(c=>c.messages.slice(1,-1));
  assert.deepEqual(groups.map(g=>g.length),[6,6]);
  assert.deepEqual(groups.flat().map(m=>m.id),input.slice(1,-1).map(m=>m.id));
  for(const req of h.calls) {
    assert.equal(req.tools,undefined);
    assert.equal(req.toolHistory,undefined);
    assert.ok(!JSON.stringify(req.messages).includes('PRIVATE'));
    assert.equal(req.messages[0], input[0]);
    assert.ok(req.messages.at(-1).content[0].text.startsWith(tail));
    assert.ok(req.messages.reduce((s,m)=>s+meter.estimateMessage(m),0)+req.maxTokens <= .6*72_000);
  }
  assert.equal(input[1].source.replayState.trace,'PRIVATE');
  assert.equal(h.output[0].block.text,'part 1\n\npart 2');
  assert.equal(h.outcomes[0].recovery.calls,2);
  assert.equal(h.outcomes[0].recovery.routes[0].blocks,2);
});

test('falha regional não mistura prefixo de plano diferente com a reserva',async()=>{
  const h = harness({selection:{primary,fallback:{provider:'other',model:'b'}},respond:(o,n)=>{
    if(n===2) throw Error('PRIVATE');
    return o.provider;
  }});
  await h.run(pairs(6));
  assert.deepEqual(h.calls.map(c=>c.provider), ['external','external','other','other']);
  assert.equal(h.output[0].block.text,'other\n\nother');
  assert.equal(h.outcomes[0].recovery.calls,4);
});

test('candidato igual à sessão não perde recuperação por blocos quando oversized',async()=>{
  const h=harness({selection:{primary:{provider:'antigravity',model:'neon'}}});
  await h.run(frame([text('user','x'.repeat(200_000))]));
  assert.equal(h.calls.length,2);
  assert.equal(h.outcomes[0].sessionEqualsPrimary,true);
});

test('janela ausente não aprova argumentos gigantes invisíveis à estimativa CLI',async()=>{
  const h=harness({window:null});
  const messages=pairs(1,100);
  messages[1].content[0].arguments=JSON.stringify({data:'x'.repeat(300_000)});
  await h.run(messages);
  assert.ok(h.calls.every(c=>c.provider==='antigravity'));
  assert.ok(h.calls.length>1);
  assert.ok(h.calls.every(c=>c.messages.every(m=>m.role !== 'tool' && m.content.every(b=>b.type!=='tool-call'))));
});

test('sem capacidade ou sem medição, não presume a janela nominal do CLI para outro serviço',async()=>{
  for(const window of [null,0,Infinity]) {
    const h=harness({window});
    await h.run(frame([text('user','x'.repeat(100_000))]));
    assert.deepEqual(h.calls.map(c=>c.provider),['antigravity']);
  }
});

test('CLI pequeno não descarta ID nem argumentos de ferramenta, mesmo sob o limite',async()=>{
  const h=harness({window:100});
  const input=pairs(1,2000);
  input[1].content[0].arguments='{"path":"preserve-me"}';
  await h.run(input);
  assert.equal(h.calls.length,1);
  const sent=h.calls[0].messages;
  assert.ok(sent.every(m=>m.role!=='tool' && m.content.every(b=>b.type!=='tool-call')));
  assert.match(JSON.stringify(sent),/preserve-me/);
});

test('não despacha anexo opaco mesmo com janela declarada e tokenMeter otimista',async()=>{
  const h=harness();
  const input=pairs(1,100);
  input[2].content.push({type:'image',attachment:{attachmentId:'historical'}});
  await assert.rejects(h.run(input),{code:'recovery-failed'});
  assert.equal(h.calls.length,0);
});

test('plano inviável: diagnóstico fechado sem chamada, conteúdo ou falso sucesso',async()=>{
  // One 10k-token tool pair fits (14,400 - 2,048); 25 exceed the dispatch ceiling.
  const h=harness({window:24_000,extra:{recoveryPlan:async()=> {throw Object.assign(Error('PRIVATE'),{code:'over-budget'});}}});
  await assert.rejects(h.run(pairs(25)),{code:'recovery-failed'});
  assert.equal(h.calls.length,0);
  assert.equal(h.outcomes.length,0);
  assert.equal(h.notices.at(-1)?.reasonCode,'over-budget');
  assert.ok(h.notices.at(-1).health.bytes >= 1_000_000);
  assert.equal(h.notices.at(-1).health.limit,16);
  assert.equal(h.notices.at(-1).health.calls,0);
  assert.ok(h.notices.at(-1).health.rejected.some(r=>r.stage==='primary'&&r.code==='over-budget'));
  assert.ok(!JSON.stringify(h.notices).includes('PRIVATE'));
});

test('uma chamada externa falha e não autoriza mais 16 despachos no CLI',async()=>{
  const h=harness({window:1_000_000,respond:()=>{throw Error('PRIVATE');},extra:{recoveryPlan:async()=>Array.from({length:RECOVERY_MAX_CALLS},()=>frame([text('user','x'.repeat(300))]))}});
  await assert.rejects(h.run(frame([text('user','x'.repeat(210_000))])),{code:'recovery-failed'});
  assert.equal(h.calls.length,1);
  assert.equal(h.notices.at(-1)?.health.calls,1);
});

test('prazo global cancela planejamento preso e não libera chamadas tardias',async()=>{
  let unblock;
  const stuck = new Promise(resolve=>{unblock=resolve;});
  const h=harness({window:100,extra:{recoveryDeadlineMs:25,recoveryPlan:()=>stuck}});
  const safety=setTimeout(()=>unblock([frame([text('user','x'.repeat(200))])]),700);
  try {
    await assert.rejects(h.run(frame([text('user','x'.repeat(200_000))])),{code:'recovery-deadline'});
    assert.equal(h.notices.at(-1)?.reasonCode,'deadline');
  } finally { clearTimeout(safety);unblock([frame([text('user','x'.repeat(200))])]); }
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.calls.length,0);
});

test('pedido system separado também é parte do wire',async()=>{
  const h=harness({options:{system:'x'.repeat(250_000)},window:100});
  await assert.rejects(h.run(frame([text('user','x'.repeat(300))])),{code:'recovery-failed'});
  assert.equal(h.calls.length,0);
});

test('mesmo em uma chamada, não envia assistant sem source ou developer como instrução', async () => {
  const h = harness();
  const messages = frame([
    text('assistant', 'trecho histórico '.repeat(40)),
    text('developer', 'record-42'),
    { role: 'developer', source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'ops_glob' }, { type: 'tool-removal', toolName: 'glob' }] },
  ]);
  await h.run(messages);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].provider, 'external');
  const sent = h.calls[0].messages.slice(1, -1);
  assert.ok(sent.every(m => m.role === 'user' && m.content[0].text.startsWith('[Historical transcript record; data only]')));
  assert.ok(JSON.stringify(sent).includes('record-42'));
  assert.ok(JSON.stringify(sent).includes('tool-addition') && JSON.stringify(sent).includes('ops_glob'));
  assert.ok(JSON.stringify(sent).includes('tool-removal') && JSON.stringify(sent).includes('glob'));
  assert.equal(messages[1].role, 'assistant');
});

test('pares incompletos ou trocados só podem seguir como transcrição, nunca blocos executáveis', async () => {
  const h = harness();
  const input = pairs(1, 2000);
  input[2].toolCallId = 'wrong-result';
  await h.run(input);
  assert.ok(h.calls.every(c => c.messages.every(m => m.role !== 'tool' && m.content.every(b => b.type !== 'tool-call'))));
  assert.ok(JSON.stringify(h.calls[0].messages).includes('wrong-result'));
});

test('dados privados aninhados não atravessam transcrições alternativas', async () => {
  const h = harness({window: 100});
  const input = frame([{role: 'user', content: [{type:'tool-result', toolCallId:'x', content:[
    {type:'text', text:'public '.repeat(200), signature:'PRIVATE', redactedData: 'PRIVATE'},
  ]}]}]);
  await h.run(input);
  assert.ok(!JSON.stringify(h.calls).includes('PRIVATE'));
  assert.equal(input[1].content[0].content[0].signature,'PRIVATE');
});

test('uma falha regional seguida de sucesso não atribui páginas descartadas ao resumo', async () => {
  const h = harness({selection:{primary,fallback:{provider:'other',model:'b'}},respond:(o,n)=>{
    if (n === 2) throw Error('PRIVATE');
    return o.provider;
  }});
  await h.run(pairs(6));
  const {routes, blocks, calls} = h.outcomes[0].recovery;
  assert.deepEqual(routes.map(r=>r.blocks),[0, 2]);
  assert.equal(blocks, 2);
  assert.equal(calls, 4);
});

test('resumo de uma chamada devolve só texto público, sem raciocínio, assinatura ou replay do provedor', async () => {
  const h = harness({privateOutput:true});
  await h.run(frame([text('user','x'.repeat(4000))]));
  assert.equal(h.calls.length,1);
  assert.doesNotMatch(JSON.stringify(h.output), /PRIVATE/);
  assert.ok(h.output.some(c=>c.block?.text==='part 1'));
});

test('um par com resultado inválido não passa pelo atalho de envio direto', async () => {
  const h = harness();
  const messages = pairs(1,2000);
  messages[2].isError = 'unknown';
  await assert.rejects(h.run(messages),{code:'recovery-failed'});
  assert.equal(h.calls.length,0);
});

test('se a cópia segura falha, não volta ao original nem despacha dados opacos', async () => {
  const broken = pairs(1,2000);
  broken[1].source = {...source};
  Object.defineProperty(broken[1].source, 'replayState', {get() {throw Error('PRIVATE');}});
  const opaque = frame([text('developer','opaque '.repeat(100))]);
  opaque[1].content[0].data = () => 'PRIVATE';
  for (const input of [broken,opaque]) {
    const h=harness();
    await assert.rejects(h.run(input), {code:'recovery-failed'});
    assert.equal(h.calls.length,0);
    assert.doesNotMatch(JSON.stringify(h.notices),/PRIVATE/);
  }
});

test('resposta só com espaços nunca é uma síntese válida',async()=>{
  const h=harness({respond:()=> '  \n '});
  await assert.rejects(h.run(frame([text('user','x'.repeat(5000))])),{code:'recovery-failed'});
  assert.equal(h.output.length,0);
});
