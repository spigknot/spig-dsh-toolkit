import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
const source = readFileSync(new URL('../src/client/session-search-client.js',import.meta.url),'utf8');
function store(initial) {let value=initial;const listeners=new Set();return {getSnapshot:()=>value,subscribe:f=>(listeners.add(f),()=>listeners.delete(f)),set(v){value=v;for(const f of [...listeners])f();},count:()=>listeners.size};}
test('client cleanup releases both search surfaces even when handoff disposal throws', () => {
  const calls = [];
  const make = new Function('createSearchDriver', 'createSearchFind', 'createSearchGlobal',
    source + '\nreturn replacement => { createSearchHandoff = replacement; return createSessionSearchClient; };')(
      () => ({}), () => ({ dispose() { calls.push('find'); } }), () => () => calls.push('global'),
    )(() => ({ dispose() { calls.push('handoff'); throw new Error('synthetic'); } }));
  let cleanup;
  make(() => ({})).apply({ get: () => ({}), effect(fn) { cleanup = fn(); } });
  try { cleanup(); } catch (error) { assert.equal(error.message, 'synthetic'); }
  assert.deepEqual(calls, ['handoff', 'global', 'find']);
});

function setup() {
  const make=new Function(source+'\nreturn typeof createSearchHandoff === "function" && createSearchHandoff;')();
  assert.equal(typeof make,'function','handoff adapter missing');
  const session=store({sessionId:'dest',openState:'loading'}), ref=store({retainedBy:{mainView:1}}); const opens=[],scans=[];
  const sessions={retainInfo:id=>ref,binding:id=>({sessionId:id,session})};
  const transfer=make(sessions,{openSession:id=>opens.push(id)},(id,term)=>scans.push([id,term]));
  return {session,ref,opens,scans,transfer};
}
test('handoff opens natively and waits for the target session, not a fixed delay',async()=>{
 const {session,ref,opens,scans,transfer}=setup(); const ready=transfer.open('dest','tinta'); assert.deepEqual(opens,['dest']);assert.deepEqual(scans,[]);session.set({sessionId:'dest',openState:'open'});await ready;assert.deepEqual(scans,[['dest','tinta']]);assert.equal(session.count()+ref.count(),0);transfer.dispose();
});
test('native open failure rejects visibly and releases both subscriptions',async()=>{
 const {session,ref,scans,transfer}=setup();const opening=transfer.open('dest','tinta');session.set({sessionId:'dest',openState:'error'});await assert.rejects(opening,/failed to open/i);assert.deepEqual(scans,[]);assert.equal(ref.count()+session.count(),0);
});
test('edit during pending open or prior to navigation never transfers a stale term',async()=>{
 for(const early of [true,false]){const {session,ref,scans,transfer,opens}=setup();const c=new AbortController();if(early)c.abort();const opening=transfer.open('dest','tinta',c.signal);c.abort();session.set({sessionId:'dest',openState:'open'});await assert.rejects(opening,{name:'AbortError'});assert.equal(opens.length,early?0:1);assert.equal(scans.length+ref.count()+session.count(),0);}
});
test('manual session switch or component disposal while opening suppresses stale handoff',async()=>{
 for(const leave of ['switch','dispose']){const {session,ref,scans,transfer}=setup();const ready=transfer.open('dest','tinta'); if(leave==='switch')ref.set({retainedBy:{}});else transfer.dispose();session.set({sessionId:'dest',openState:'open'});await assert.rejects(ready,{name:'AbortError'});assert.deepEqual(scans,[]);assert.equal(session.count()+ref.count(),0);}
});
