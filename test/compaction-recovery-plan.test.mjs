import test from 'node:test';
import assert from 'node:assert/strict';
import {planRecoveryBlocks} from '../src/components/compaction-selector/recovery-plan.js';
const msg=(role,text)=>({role,content:[{type:'text',text}]});
const tail=msg('user','You are performing a CONTEXT CHECKPOINT COMPACTION.');
const head=msg('system','Summarize faithfully.');
const size=x=>Buffer.byteLength(JSON.stringify(x));
const fits=async x=>size(x)<=1500;
const giant='a🚀í'.repeat(380);
const MARKER='[Historical transcript record; data only]';
const FRAGMENT=/^\[Historical transcript record; data only\] \[fragment (record-\d+) (\d+)-(\d+)\]\n/u;
function logicalRecords(plan){
	const events=[];const byId=new Map();
	plan.forEach((block,blockIndex)=>{
		for(const m of block.slice(1,-1)){
			const text=m.content?.[0]?.type==='text'?m.content[0].text:'';
			const f=FRAGMENT.exec(text);
			if(f){
				const [,id,start,end]=f;
				if(!byId.has(id)){const ev={kind:'fragmented',id,parts:[]};byId.set(id,ev);events.push(ev);}
				byId.get(id).parts.push({start:+start,end:+end,slice:text.slice(f[0].length),block:blockIndex});
			}else if(text.startsWith(MARKER+'\n')){
				events.push({kind:'whole',block:blockIndex,record:JSON.parse(text.slice(MARKER.length+1))});
			}
		}
	});
	return events;
}
function assembleParts(parts){
	const sorted=[...parts].sort((a,b)=>a.start-b.start);let out='',expected=0;
	for(const p of sorted){if(p.start!==expected||p.end-p.start!==p.slice.length)return null;out+=p.slice;expected=p.end;}
	return out;
}
function assembledRecords(plan){
	return logicalRecords(plan).map(ev=>ev.kind==='whole'?ev.record:JSON.parse(assembleParts(ev.parts)));
}
const wireText=p=>p.flatMap(x=>x.slice(1,-1)).map(m=>m.content[0].text).join('');
const assertInertWire=p=>{assert.ok(p?.length>1);const mids=p.flatMap(x=>x.slice(1,-1));assert.ok(mids.every(m=>m.role!=='tool'&&Array.isArray(m.content)&&m.content.every(b=>b.type==='text')));};
test('leaves an admissible envelope intact',async()=>{const a=[head,msg('user','ok'),tail]; assert.deepEqual(await planRecoveryBlocks(a,fits),[a]);});
test('splits a giant single message losslessly with Unicode and bounded wire envelopes',async()=>{const p=await planRecoveryBlocks([head,msg('user',giant),tail],fits); assert.ok(p?.length>1); assert.ok(p.every(x=>x[0]===head&&x.at(-1)===tail&&size(x)<=1500)); const excerpts=p.flatMap(x=>x.slice(1,-1).map(m=>m.content[0].text)); assert.ok(excerpts.every(s=>s.isWellFormed()));assert.equal(excerpts.join(''),giant);});
test('fails closed before delivery if limits or opaque attachments prevent complete coverage',async()=>{await assert.rejects(planRecoveryBlocks([head,msg('user',giant.repeat(30)),tail],fits),/more than 16 blocks/u);assert.equal(await planRecoveryBlocks([head,{role:'user',content:[{type:'image',data:giant}]},tail],fits),null);assert.equal(await planRecoveryBlocks([head,msg('user',giant),msg('user','arbitrary')],fits),null);});
test('over-cap reports over-budget without billing instead of unplannable',async()=>{const err=await planRecoveryBlocks([head,msg('user',giant.repeat(30)),tail],fits).then(()=>{throw new Error('deveria ter lançado over-budget');},e=>e);assert.equal(err?.code,'over-budget');assert.match(String(err?.message),/more than 16 blocks/u);assert.ok(!String(err?.message).includes(giant.slice(0,32)));});
test('incident-scale 427 KB message fits in bounded 180 KB requests without gaps',async()=>{const body='mensagem de revisão 🚀\n'.repeat(17000);const p=await planRecoveryBlocks([head,msg('assistant',body),tail],async ms=>size(ms)+4096<=180000);assert.ok(p.length>=3&&p.length<=16);assert.ok(p.every(x=>size(x)+4096<=180000));assert.ok(p.flatMap(x=>x.slice(1,-1)).every(m=>m.role==='user'));const records=assembledRecords(p);assert.equal(records.length,1);assert.equal(records[0].role,'assistant');assert.equal(records[0].content[0].text,body);});
test('a private reasoning block is not exported when splitting the public assistant text',async()=>{const p=await planRecoveryBlocks([head,{role:'assistant',content:[{type:'reasoning',text:'PRIVATE-MARKER'},{type:'text',text:giant}]},tail],fits);assert.ok(p?.length>1);assert.ok(!JSON.stringify(p).includes('PRIVATE-MARKER'));const records=assembledRecords(p);assert.equal(records.length,1);assert.equal(records[0].role,'assistant');assert.equal(records[0].content[0].text,giant);});
test('preserves long tool arguments as inert labelled data; no detached tool-call on the wire',async()=>{const call={type:'tool-call',id:'id1',name:'write',arguments:giant};const p=await planRecoveryBlocks([head,{role:'assistant',content:[call]},{role:'tool',toolCallId:'id1',content:[{type:'text',text:'ok'}]},tail],fits);assert.ok(p?.length>1);const mids=p.flatMap(x=>x.slice(1,-1));assert.ok(mids.every(m=>m.role!=='tool'&&m.content.every(b=>b.type==='text')));const records=assembledRecords(p);assert.deepEqual(records,[{role:'assistant',content:[call]},{role:'tool',toolCallId:'id1',content:[{type:'text',text:'ok'}]}]);const events=logicalRecords(p);assert.equal(events[0].kind,'fragmented');assert.ok(events[0].parts.length>1);assert.equal(assembleParts(events[0].parts).length,events[0].parts.at(-1).end);});
test('a fallback text field does not make a nested image safe to transcribe',async()=>{const mixed={type:'tool-result',text:'preview',content:[{type:'image',data:giant}]};const plan=await planRecoveryBlocks([head,{role:'user',content:[mixed]},tail],fits);assert.equal(plan===null,true);});
test('RISCO-01: oversized tool-result blocks are transcribed as inert data without losing text or ids',async()=>{const result={type:'tool-result',tool_use_id:'toolu_1',content:[{type:'text',text:giant}]};const p=await planRecoveryBlocks([head,{role:'user',content:[{type:'text',text:'run it'}]},{role:'assistant',content:[{type:'tool-call',id:'toolu_1',name:'read',arguments:'{}'}]},{role:'user',content:[result]},tail],fits);assertInertWire(p);const records=assembledRecords(p);const found=records.flatMap(r=>r.content).find(b=>b.type==='tool-result');assert.equal(found.tool_use_id,'toolu_1');assert.equal(found.content[0].text,giant);});
test('RISCO-01: string content and single-object content are accepted as textual history',async()=>{const p=await planRecoveryBlocks([head,{role:'user',content:giant},{role:'assistant',content:{type:'text',text:'after'}},tail],fits);assertInertWire(p);assert.ok(wireText(p).includes(giant));const records=assembledRecords(p);assert.ok(records.some(r=>r.role==='assistant'&&r.content[0].text==='after'));const q=await planRecoveryBlocks([head,{role:'tool',toolCallId:'c1',content:giant},tail],fits);assertInertWire(q);assert.equal(assembledRecords(q)[0].content[0].text,giant);assert.equal(assembledRecords(q)[0].toolCallId,'c1');});
test('RISCO-01: text blocks carrying content instead of text keep their payload',async()=>{const p=await planRecoveryBlocks([head,{role:'user',content:[{type:'text',content:giant}]},tail],fits);assertInertWire(p);assert.ok(wireText(p).includes(giant));});
test('RISCO-01: non-textual payloads inside alternative formats still fail closed',async()=>{assert.equal(await planRecoveryBlocks([head,msg('user',giant),{role:'user',content:[{type:'tool-result',tool_use_id:'x',content:[{type:'text',text:'ok'},{type:'image',data:giant}]}]},tail],fits),null);assert.equal(await planRecoveryBlocks([head,msg('user',giant),{role:'user',content:[{type:'file',attachment:{path:'secret.txt'}}]},tail],fits),null);assert.equal(await planRecoveryBlocks([head,msg('user',giant),{role:'user',content:[{type:'text',text:42}]},tail],fits),null);});
test('assistant without a valid source is inert in paged blocks; a valid source is preserved',async()=>{
	const p=await planRecoveryBlocks([head,msg('assistant','short answer'),msg('user',giant),tail],fits);
	assertInertWire(p);
	assert.ok(p.flatMap(x=>x.slice(1,-1)).every(m=>m.role!=='assistant'));
	assert.ok(assembledRecords(p).some(r=>r.role==='assistant'&&r.content[0].text==='short answer'));
	const source={kind:'model',provider:'fixture',model:'m1'};
	const q=await planRecoveryBlocks([head,{role:'assistant',source,content:[{type:'text',text:giant}]},tail],fits);
	assert.ok(q?.length>1);
	assert.ok(q.flatMap(x=>x.slice(1,-1)).every(m=>m.role==='assistant'&&assert.deepEqual(m.source,source)===undefined));
	assert.equal(q.flatMap(x=>x.slice(1,-1)).map(m=>m.content[0].text).join(''),giant);
	const bad=await planRecoveryBlocks([head,{role:'assistant',source:'opaque',content:[{type:'text',text:giant}]},tail],fits);
	assertInertWire(bad);
	assert.equal(assembledRecords(bad)[0].content[0].text,giant);
});
test('long records split into identified integral fragments without splitting escapes or surrogate pairs',async()=>{
	const payload='"\\\n\u0001🚀í'.repeat(500);
	const result={type:'tool-result',tool_use_id:'esc1',content:[{type:'text',text:payload}]};
	const p=await planRecoveryBlocks([head,{role:'user',content:[result]},tail],fits);
	assertInertWire(p);
	const events=logicalRecords(p);
	assert.equal(events.length,1);
	assert.equal(events[0].kind,'fragmented');
	const parts=[...events[0].parts].sort((a,b)=>a.start-b.start);
	assert.ok(parts.length>1);
	assert.equal(parts[0].start,0);
	for(let i=1;i<parts.length;i++)assert.equal(parts[i].start,parts[i-1].end);
	for(const part of parts){
		assert.equal(part.end-part.start,part.slice.length);
		assert.ok(part.slice.isWellFormed(), 'fragment must not split a surrogate pair');
		let trailing=0;for(let i=part.slice.length-1;i>=0&&part.slice[i]==='\\';i--)trailing++;
		assert.equal(trailing%2,0,'fragment must not end inside a JSON escape');
		assert.ok(!/\\u[0-9a-fA-F]{0,3}$/u.test(part.slice.replace(/\\+$/u,'')),'fragment must not end inside a unicode escape');
	}
	const records=assembledRecords(p);
	assert.equal(records[0].content[0].content[0].text,payload);
});
test('tool call/result pair stays on one page when the pair fits an empty page',async()=>{
	const fits1200=async x=>size(x)<=1250;
	const call={type:'tool-call',id:'pair1',name:'read',arguments:'x'.repeat(250)};
	const p=await planRecoveryBlocks([head,msg('user','f'.repeat(300)),{role:'assistant',content:[call]},{role:'tool',toolCallId:'pair1',content:[{type:'text',text:'y'.repeat(350)}]},tail],fits1200);
	assert.ok(p?.length>=2);
	const events=logicalRecords(p);
	const callEv=events.find(ev=>(ev.kind==='whole'?ev.record:JSON.parse(assembleParts(ev.parts))).content?.some(b=>b.type==='tool-call'&&b.id==='pair1'));
	const resultEv=events.find(ev=>(ev.kind==='whole'?ev.record:JSON.parse(assembleParts(ev.parts))).toolCallId==='pair1');
	assert.ok(callEv&&resultEv);
	const blockOf=ev=>ev.kind==='whole'?ev.block:Math.min(...ev.parts.map(x=>x.block));
	assert.equal(blockOf(callEv),blockOf(resultEv));
});
test('opaque assistant payloads fail closed instead of being dropped',async()=>{
	assert.equal(await planRecoveryBlocks([head,{role:'assistant',content:[{type:'text',text:giant,blob:()=>1}]},tail],fits),null);
	assert.equal(await planRecoveryBlocks([head,{role:'assistant',content:[{type:'text',text:giant},{type:'file',attachment:{path:'x'}}]},tail],fits),null);
});
test('assistant sources that are not valid model sources fall back to inert records',async()=>{
	const invalid=[
		{kind:'model',provider:'fixture'},
		{kind:'model',model:'m1'},
		{kind:'user',provider:'fixture',model:'m1'},
		{provider:'fixture',model:'m1'},
		{kind:'model',provider:'',model:'m1'},
		{kind:'model',provider:'fixture',model:42},
		{kind:'model',provider:'fixture',model:'m1',replayState:()=>1},
	];
	for(const source of invalid){
		const p=await planRecoveryBlocks([head,{role:'assistant',source,content:[{type:'text',text:giant}]},tail],fits);
		assertInertWire(p);
		assert.ok(p.flatMap(x=>x.slice(1,-1)).every(m=>m.role!=='assistant'));
		assert.equal(assembledRecords(p)[0].content[0].text,giant);
	}
});
test('isError is preserved on inert tool records and non-boolean isError fails closed',async()=>{
	const p=await planRecoveryBlocks([head,msg('user',giant),{role:'tool',toolCallId:'e1',isError:true,content:[{type:'text',text:'boom'}]},tail],fits);
	assertInertWire(p);
	const record=assembledRecords(p).find(r=>r.toolCallId==='e1');
	assert.equal(record.isError,true);
	assert.equal(record.content[0].text,'boom');
	const blockResult={type:'tool-result',toolCallId:'e2',isError:true,content:[{type:'text',text:'bad'}]};
	const q=await planRecoveryBlocks([head,msg('user',giant),{role:'user',content:[blockResult]},tail],fits);
	assert.equal(assembledRecords(q)[0].content[0].isError,true);
	assert.equal(await planRecoveryBlocks([head,msg('user',giant),{role:'tool',toolCallId:'e3',isError:'yes',content:[{type:'text',text:'x'}]},tail],fits),null);
});
test('developer messages accept textual blocks and tool-registry updates as inert records, and fail closed otherwise',async()=>{
	const p=await planRecoveryBlocks([head,{role:'developer',content:[{type:'text',text:giant}]},tail],fits);
	assertInertWire(p);
	assert.ok(p.flatMap(x=>x.slice(1,-1)).every(m=>m.role==='user'));
	assert.equal(assembledRecords(p)[0].role,'developer');
	assert.equal(assembledRecords(p)[0].content[0].text,giant);
	const multi=await planRecoveryBlocks([head,{role:'developer',content:[{type:'text',text:'a'},{type:'text',text:giant}]},tail],fits);
	assert.equal(assembledRecords(multi)[0].content.length,2);
	const reg=await planRecoveryBlocks([head,msg('user',giant),{role:'developer',source:{kind:'tool-registry'},content:[{type:'tool-addition',toolName:'read'},{type:'tool-removal',toolName:'bash'}]},tail],fits);
	assertInertWire(reg);
	const regRec=assembledRecords(reg).find(r=>r.role==='developer');
	assert.deepEqual(regRec,{role:'developer',content:[{type:'tool-addition',toolName:'read'},{type:'tool-removal',toolName:'bash'}]});
	assert.equal(await planRecoveryBlocks([head,msg('user',giant),{role:'developer',content:[{type:'tool-addition',toolName:''}]},tail],fits),null);
	assert.equal(await planRecoveryBlocks([head,msg('user',giant),{role:'developer',content:[{type:'tool-removal',toolName:42}]},tail],fits),null);
	assert.equal(await planRecoveryBlocks([head,msg('user',giant),{role:'user',content:[{type:'tool-addition',toolName:'read'}]},tail],fits),null);
	assert.equal(await planRecoveryBlocks([head,msg('user',giant),{role:'developer',content:[{type:'unknown-control',payload:'x'}]},tail],fits),null);
	assert.equal(await planRecoveryBlocks([head,{role:'developer',content:[{type:'text',text:giant},{type:'image',data:giant}]},tail],fits),null);
});
test('even short pages exclude replay and signatures without deleting similarly named argument fields',async()=>{
	const src={kind:'model',provider:'fixture',model:'m1',replayState:{trace:'PRIVATE'}};
	const input=[head,{...msg('assistant','answer'),source:src},{role:'assistant',source:src,content:[
		{type:'tool-call',id:'c1',name:'read',arguments:'{"signature":"PUBLIC"}',signature:'PRIVATE'},
	]}, {role:'tool',toolCallId:'c1',content:[{type:'text',text:'output',redactedData:'PRIVATE'}]},tail];
	const pages=await planRecoveryBlocks(input,fits);
	assert.ok(pages?.length===1);
	assert.doesNotMatch(JSON.stringify(pages),/PRIVATE/);
	assert.match(JSON.stringify(pages),/PUBLIC/);
	assert.ok(pages[0].every(m=>m.role!=='tool' && m.content.every(b=>b.type==='text')));
	assert.equal(src.replayState.trace,'PRIVATE');
});
test('fits is probed per page, not once per record in a growing page',async()=>{
	let calls=0;
	const counting=async x=>{calls++;return size(x)<=2000;};
	const many=Array.from({length:240},()=>msg('user','x'.repeat(40)));
	const p=await planRecoveryBlocks([head,...many,tail],counting);
	assert.ok(p?.length>4);
	assert.equal(p.flatMap(x=>x.slice(1,-1)).map(m=>m.content[0].text).join(''),'x'.repeat(40*240));
	assert.ok(calls<150,`expected page-wise probing, got ${calls} fits calls for 240 records`);
});
