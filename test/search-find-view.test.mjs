import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
const path=new URL('../src/client/search-find-view.js',import.meta.url);
const view=()=>{assert.ok(existsSync(path),'find view missing');return new Function(readFileSync(path,'utf8')+'\nreturn createSearchFindView;')();};
const React={createElement:(tag,props,...children)=>({tag,props,children}),useSyncExternalStore:(subscribe,get)=>{assert.equal(typeof subscribe,'function');assert.equal(typeof get(),'number');}};
test('IME confirmation does not advance find before a normal Enter', () => {
  const m = model();
  const input = nodes(view()(React, m).Panel()).find(x => x.tag === 'input');
  for (const props of [{keyCode: 229}, {nativeEvent: {keyCode: 229}}, {isComposing: true}]) {
    input.props.onKeyDown({key: 'Enter', ...props, preventDefault() { assert.fail('IME intercepted'); }});
  }
  assert.deepEqual(m.calls, []);
  input.props.onKeyDown({key: 'Enter', keyCode: 13, preventDefault() {}});
  assert.deepEqual(m.calls, ['next']);
});
function nodes(node){return !node||typeof node!=='object'?[]:[node,...node.children.flatMap(nodes)];}
function model(){let draft='ola';const calls=[]; const nav={next:()=>calls.push('next'),prev:()=>calls.push('prev'),close:()=>calls.push('close')};const state={panelOpen:true,status:'ready',total:27,activeIndex:2,current:{seq:425,snippet:'ola'},term:draft,sessionId:'correct',nav};return {calls,say:k=>k,subscribe:()=>()=>{},getRevision:()=>1,getState:()=>state,open:(id,term)=>calls.push([id,term]),getDraft:()=>draft,setDraft:x=>draft=x};}
test('compact find surface shows the occurrence count without listing the whole history and supports keyboard navigation',()=>{const m=model();const {Panel,Trigger}=view()(React,m);const trigger=Trigger({sessionId:'from-slot'});trigger.props.onClick();assert.deepEqual(m.calls,[['from-slot','']]);const tree=Panel();const el=nodes(tree);assert.ok(el.some(x=>x.children.includes('3/27')));const input=el.find(x=>x.tag==='input');const key=(k,shift=false)=>input.props.onKeyDown({key:k,shiftKey:shift,preventDefault(){}});key('Enter');key('Enter',true);input.props.onChange({target:{value:'nova'}});key('Enter');key('Escape');assert.deepEqual(m.calls.slice(1),['next','prev',['correct','nova'],'close']);assert.ok(el.length<24);});
test('custom highlight ranges have visible active and secondary paint while the panel is mounted',()=>{const style=nodes(view()(React,model()).Panel()).find(x=>x.tag==='style');assert.ok(style,'highlight paint rules missing');assert.match(style.children.join(''),/::highlight\(spig-search-find-active\)/);assert.match(style.children.join(''),/::highlight\(spig-search-find-secondary\)/);});
