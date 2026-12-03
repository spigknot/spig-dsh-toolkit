import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
const source = new URL('../src/client/search-driver.js', import.meta.url);
function pages() {
  assert.ok(existsSync(source), 'cancellable page consumer is missing');
  return new Function(readFileSync(source,'utf8') + '\nreturn consumeSearchPages;')();
}
test('a cancelled request cannot publish a late page even if the transport ignores abort', async () => {
  const consume = pages(); const controller = new AbortController(); let release;
  const seen = [];
  const run = consume(controller.signal, () => new Promise(r => { release = r; }), batch => seen.push(batch));
  controller.abort(); release({items:['wrong generation'],nextCursor:null});
  await assert.rejects(run, {name:'AbortError'}); assert.deepEqual(seen, []);
});

function driver(rpc) {
  const text = readFileSync(source, 'utf8');
  const factory = new Function(text + '\nreturn typeof createSearchDriver === "function" && createSearchDriver;')();
  assert.equal(typeof factory, 'function', 'RPC driver is missing');
  return factory({rpc:{call: rpc}});
}
test('global search uses disjoint bounded ID batches and publishes each page before requesting the next', async () => {
  const ids = Array.from({length:475},(_,i)=>`s${i}`); const observed = [], starts = []; const signal = new AbortController().signal;
  const api = driver(async (channel, method, args, receivedSignal) => {
    assert.equal(channel,'/api'); assert.equal(method,'spig-search.scanGlobal'); assert.equal(args.term, 'azul'); assert.equal(receivedSignal,signal);
    assert.ok(args.ids.length <= 200 && args.ids.length > 0);
    if (!args.cursor) starts.push(...args.ids); else assert.ok(observed.includes(args.ids[0]));
    return {ok:true,value:{items:args.cursor ? [] : [{sessionId:args.ids[0],snippet:'azul'}],nextCursor:args.cursor ? null : 'next'}};
  });
  await api.scanGlobal({ids:[...ids,ids[0]],term:'azul',signal,onHit:h=>observed.push(h.sessionId)});
  assert.deepEqual(starts,ids); assert.ok(observed.length>=3);
});
test('session history follows empty continuation pages and reports transport errors rather than a zero count', async () => {
  const signal = new AbortController().signal; const batches=[]; let round=0;
  const api=driver(async (_,name,body,s) => {assert.equal(name,'spig-search.scanSession'); assert.equal(s,signal);assert.equal(body.sessionId,'old');assert.equal(body.term,'termo');
    if(!round++) return {ok:true,value:{items:[],nextCursor:'x'}};
    if(round===2) return {ok:true,value:{items:[{seq:8,offset:3}],nextCursor:'y'}};
    return {ok:false,error:{code:'search/unavailable',message:'history unavailable'}};
  });
  assert.equal(typeof api.scanSession,'function');
  await assert.rejects(api.scanSession({sessionId:'old',term:'termo',signal,onPage:b=>batches.push(...b)}), {code:'search/unavailable'});
  assert.deepEqual(batches,[{seq:8,offset:3}]);
});
test('a partially unreadable corpus publishes healthy hits from later pages and never reports a complete search',async()=>{
 let calls=0;const hits=[];const api=driver(async()=>({ok:true,value:++calls===1 ? {items:[],unreadable:[{sessionId:'damaged',code:'search/unavailable'}],nextCursor:'more'} : {items:[{sessionId:'healthy',snippet:'blue'}]}}));
 await assert.rejects(api.scanGlobal({ids:['damaged','healthy'],term:'blue',signal:new AbortController().signal,onHit:x=>hits.push(x.sessionId)}),{code:'search/partial',count:1});assert.deepEqual(hits,['healthy']);
});
test('a broken cursor cannot create an endless RPC loop or report completion', async () => {
  let calls = 0; const consume=pages();
  await assert.rejects(consume(new AbortController().signal, async () => {if (++calls>2) throw Error('test safeguard'); return {items:[],nextCursor:'same'};},()=>{}), /cursor/i);
  assert.equal(calls,2);
});

test('non-consecutive cursor cycle (A -> B -> A) terminates with an error and no extra RPC', async () => {
  const consume = pages();
  const sequence = ['A', 'B', 'A', 'B'];
  let calls = 0;
  const published = [];
  await assert.rejects(
    consume(
      new AbortController().signal,
      async () => {
        if (calls >= sequence.length) throw new Error('test safeguard');
        return { items: [`page-${calls}`], nextCursor: sequence[calls++] };
      },
      (items) => published.push(...items),
    ),
    /cursor/i,
  );
  assert.equal(calls, 3, 'cycle must be detected on the first repeated cursor without extra RPCs');
  assert.deepEqual(published, ['page-0', 'page-1'], 'the cyclic page must not be published');
});

test('long valid cursor sequence completes without false cycle detection', async () => {
  const consume = pages();
  const total = 50;
  let calls = 0;
  const published = [];
  await consume(
    new AbortController().signal,
    async () => {
      const n = ++calls;
      return { items: [n], nextCursor: n < total ? `cursor-${n}` : null };
    },
    (items) => published.push(...items),
  );
  assert.equal(calls, total);
  assert.equal(published.length, total);
});
