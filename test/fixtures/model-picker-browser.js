// Browser-only fixture. No mock renderer or picker. Services supply a fixed catalogue,
// register slot entries and echo the RPC payload into a synthetic per-session store.
(async () => {
  const React = require('react'), h = React.createElement;
  const empty = () => {};
  modules['@deepseek-ai/dsh-client-ui-primitives'] = {
    rankByName: items => items, isMobileDevice: () => false, observeStickyMenuGroups: () => empty,
    MenuSurface: 'div', MenuGroup: 'div', Input: 'input', Tag: 'span', StateDot: 'span', Toast: 'span',
    ...Object.fromEntries(['DataOutline','ChevronDownOutline','ChevronRightOutline','CheckOutline','CloseFill','WarningOutline'].map(id=>['Icon'+id+'Regular','span'])),
  };
  modules['@deepseek-ai/dsh-client-ui-primitives/client'] = modules['@deepseek-ai/dsh-client-ui-primitives'];
  const groups = [{ id:'p',name:'Provider',models:['alpha','beta'].map(id => ({id,name:id.toUpperCase(),reasoning:{defaultEffort:'low',efforts:['low','high'].map(id=>({id,name:id.toUpperCase()}))}})) }];
  const chat = Object.freeze({provider:'p',model:'beta',reasoningEffort:'low'});
  const catalog = {groups,status:'ready', current:chat, failures:[]};
  const writes = [], unexpected = [], orders = [];
  const providerGroups = [...groups, {id:'a',name:'Alpha',models:groups[0].models}];
  let sub = { supported:true, rootSessionId:'s', selection:{provider:'p',model:'alpha'},fallback:null };
  let compact = { selection:{primary:{provider:'p',model:'alpha'},scope:'antigravity',useAntigravity:true}, providers:groups, efforts:['default','low','high'] };
  const status = on => ['thinking-provider','subagent-selection','compaction-selector'].map(id => ({id,active:id!=='thinking-provider'||on,enabled:id!=='thinking-provider'||on}));
  const connection = {rpc:{async call(path,method,payload) {
    if(path !== '/api') { unexpected.push(path); throw Error('unexpected path '+path); }
    let value;
    switch(method) {
      case 'spig-toolkit.status': value={components:status(true)}; break;
      case 'spig-toolkit.setProviderOrder': orders.push(payload); value={components:status(true),providerOrder:payload}; break;
      case 'spig-toolkit.setComponent': value={status:{components:status(payload.enabled)}}; break;
      case 'spig-subagent.set': writes.push({method,payload}); sub={...sub,[payload.role==='fallback'?'fallback':'selection']:payload.selection}; // falls through
      case 'spig-subagent.get': value=sub; break;
      case 'spig-compaction.set': writes.push({method,payload}); compact={...compact,selection:payload.value}; // falls through
      case 'spig-compaction.get': value=compact; break;
      default: unexpected.push(method); throw Error('unexpected RPC '+method);
    }
    return {ok:true,value:structuredClone(value)};
  }}};
  const entries=new Map(), dict=new Map();
  const locale={register(ns,d){dict.set(ns,d.en);return ()=>dict.delete(ns);},bind:ns=>(key,args={})=>String(dict.get(ns)?.[key]??key).replace(/\{(\w+)\}/g,(_,k)=>args[k]??`{${k}}`),resolveText:v=>v,subscribe:()=>empty,getSnapshot:()=> 'en'};
  const ctxFor = (cleanups=[]) => {
    const slots={inject(_name,fn){fn();},register(entry,C){const id=entry.id??entry.key??entry.name; entries.set(id,{entry,C});cleanups.push(()=>entries.delete(id));}};
    const directory={store:{getSnapshot:()=>catalog,subscribe:()=>empty},load:async()=>{},select(){unexpected.push('composer.select');throw Error('composer mutated');}};
    const sessions={useSessions:selector=>selector({byId:{s:{id:'s',retainedBy:{mainView:1}}}})};
    return {slots,locale, inject(_deps,fn){fn(this);}, get:key=>({locale,connection,modelDirectories:{directoryFor:()=>directory},'remote.session':{modelCatalog:async()=>({ok:true,value:{groups:providerGroups}})},'remote.models':{catalog:async()=>({ok:true,value:{groups:providerGroups}})},remote:{pluginInventory:{list:async()=>({ok:true,value:{entries:[]}})}},sessions}[key]),on:()=>empty,
      effect(fn){const off=fn();if(typeof off==='function')cleanups.push(off);},plugin(def){const own=[];def.apply(ctxFor(own));return {dispose:()=>own.reverse().forEach(fn=>fn())};}};
  };
  const wait=async(fn,label)=>{for(let i=0;i<100;i++){const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,20));} throw Error(label+'; panels: '+document.querySelector('main').innerText.slice(0,650));};
  const assert=(v,label)=>{if(!v)throw Error(label);};
  const button=(box,re)=>[...box.querySelectorAll('button:not(:disabled)')].find(b=>re.test(b.textContent.trim()));
  const client=window.toolkitFactory ? window.toolkitFactory(require) : createToolkitClient(require,{'settings-picker':createSettingsPicker,'thinking-provider':thinkingFactory,'native-model-picker':createNativeModelPicker,'subagent-selection':createSubagentSelectionClient,'compaction-selector':createCompactionSelectorClient});
  client.apply(ctxFor());
  const controller=entries.get('spig-dsh-toolkit').entry.inject().controller;
  const ids=['spig-compaction-selector','spig-subagent-selection'];
  const tabIds=['compaction','subagent'];
  const tabOf=id=>controller.settingsTabs.getSnapshot().find(tab=>tab.id===id);
  let root;
  const mount=async()=>{
    if(root)root.unmount();root=require('react-dom/client').createRoot(document.querySelector('main'));
    const host=entries.get('spig-toolkit')?.entry;
    assert(host?.name==='settings.section' && host.order===85,'single toolkit settings entry');
    assert(!entries.has('spig-compaction-selector') && !entries.has('spig-subagent-selection'),'components must not register their own settings entries');
    const panels=await Promise.all(tabIds.map(id=>wait(()=>tabOf(id),id+' tab registered without Config')));
    require('react-dom').flushSync(()=>root.render(h(React.Fragment,null,...panels.map((tab,i)=>{
      return h('article',{id:ids[i],key:ids[i]},h(tab.component,{...tab.inject(),useSessions:selector=>selector({byId:{s:{id:'s',retainedBy:{mainView:1}}}})}));
    }))));
  };
  await mount();
  const comp=()=>document.querySelector('article#'+ids[0]), subPanel=()=>document.querySelector('article#'+ids[1]);
  await wait(()=>comp() && subPanel(),'settings mounted');
  const field=async(box,which)=>wait(()=>[...box.querySelectorAll('fieldset')].find(f=>new RegExp(which,'i').test(f.querySelector('legend')?.textContent??'')),box.id+' '+which+' fieldset');
  const primary=await field(comp(),'primary');
  (await wait(()=>primary.querySelector('[data-seat-trigger]:not(:disabled)')?.textContent.includes('ALPHA') && primary.querySelector('[data-seat-trigger]'),'Thinking ON compaction must mount the shared picker')).click();
  const setHigh=async box=>{
    const input=await wait(()=>box.querySelector('input[type=range]:not(:disabled)'), 'effort slider');
    // The native prototype setter dispatches the same input event React consumes on drag.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,input.max);
    input.dispatchEvent(new Event('input',{bubbles:true}));
    await wait(()=>input.getAttribute('aria-valuetext')?.toLowerCase()==='high','HIGH committed to slider');
  };
  await setHigh(primary);
  assert(!writes.length,'draft compaction changed an RPC before Save');
  button(comp(),/^Save$/).click();
  await wait(()=>writes.length===1,'spig-compaction.set');
  assert(writes[0].method==='spig-compaction.set' && writes[0].payload.value.primary.effort==='high' && writes[0].payload.value.primary.model==='alpha','wrong compaction primary RPC');
  const subFallback=await field(subPanel(),'fallback');
  const chooseSliderModel=async(box,name)=>{
    (await wait(()=>box.querySelector('[data-seat-trigger]:not(:disabled)'),'Thinking picker')).click();
    (await wait(()=>box.querySelector('button[aria-haspopup=listbox]')??box.querySelector('[data-seat-model-trigger]'),'model list trigger')).click();
    (await wait(()=>[...box.querySelectorAll('[role=option]')].find(b=>b.textContent===name),'model option '+name)).click();
  };
  await chooseSliderModel(subFallback,'BETA');
  await setHigh(subFallback);
  assert(writes.length===1,'subagent fallback draft wrote before Save');
  button(subPanel(),/^Save$/).click();
  await wait(()=>writes.length===2,'subagent fallback Save');
  assert(writes[1].method==='spig-subagent.set' && writes[1].payload.sessionId==='s' && writes[1].payload.role==='fallback' && writes[1].payload.selection.model==='beta' && writes[1].payload.selection.reasoningEffort==='high','wrong subagent fallback RPC');
  const original=tabIds.map(tabOf);
  await controller.setEnabled('thinking-provider',false);
  assert(tabIds.every((id,i)=>tabOf(id)!==original[i]),'Thinking OFF did not remount both settings tabs');
  await mount();
  await wait(()=>comp() && subPanel(),'settings visible after remount');
  const nativeTrigger=box=>box.querySelector('button.spig-native-model-picker_trigger:not(:disabled)');
  const native=async(box,menu,choice)=>{
    (await wait(()=>nativeTrigger(box),'native selector')).click();
    // An unselected model opens its choices directly; an existing model opens the root menu.
    const menuItem=await wait(()=>[...document.querySelectorAll('[role=menuitem]')].find(b=>b.textContent.toLowerCase().includes(menu)) || (menu==='model' && document.querySelector('[role=menuitemradio]') && 'direct'), 'native '+menu);
    if(menuItem!=='direct')menuItem.click();
    (await wait(()=>[...document.querySelectorAll('[role=menuitemradio]')].find(b=>b.textContent.trim().toLowerCase()===choice),'native '+choice)).click();
    await wait(()=>!document.querySelector('[role=menuitemradio]'),'native menu closes after save');
  };
  const compactFallback=await field(comp(),'fallback');
  await native(compactFallback,'model','beta');
  await native(compactFallback,'effort','high');
  assert(writes.length===2,'native compaction was not a draft');
  button(comp(),/^Save$/).click();
  await wait(()=>writes.length===3,'native compaction Save');
  assert(writes[2].method==='spig-compaction.set' && writes[2].payload.value.fallback.model==='beta' && writes[2].payload.value.fallback.effort==='high' && writes[2].payload.value.primary.effort==='high','wrong native compaction payload');
  await native(await field(subPanel(),'primary'),'effort','high');
  assert(writes.length===3,'native subagent primary was not a draft');
  button(subPanel(),/^Save$/).click();
  await wait(()=>writes.length===4,'native subagent primary Save');
  assert(writes[3].method==='spig-subagent.set' && writes[3].payload.sessionId==='s' && !writes[3].payload.role && writes[3].payload.selection.model==='alpha' && writes[3].payload.selection.reasoningEffort==='high','wrong native subagent primary RPC');
  await controller.setEnabled('thinking-provider',true);
  await mount();await wait(()=>comp() && subPanel(),'restored panels mounted');
  for(const box of [comp(),subPanel()]) {
    for(const [role,name] of [['primary','ALPHA'],['fallback','BETA']]){
      const seat=await field(box,role);
      await wait(()=>{const text=seat.querySelector('[data-seat-trigger]')?.textContent??'';return text.includes(name) && text.toLowerCase().includes('high');},box.id+' '+role+' saved selection after remount');
    }
  }
  const fallback=await field(comp(),'fallback');
  button(fallback,/clear fallback/i).click();
  await wait(()=>!button(fallback,/clear fallback/i),'fallback cleared in draft');
  assert(writes.length===4,'clearing a compaction draft wrote immediately');
  button(comp(),/^Save$/).click();
  await wait(()=>writes.length===5,'cleared fallback saved');
  assert(writes[4].method==='spig-compaction.set' && !writes[4].payload.value.fallback && writes[4].payload.value.primary.effort==='high','clearing compaction fallback affected primary');
  assert(writes.filter(w=>w.method==='spig-compaction.set').every(w=>w.payload.value.scope==='antigravity' && w.payload.value.useAntigravity===true),'compaction lost its non-default scope');
  assert(writes.length===5 && !unexpected.length && catalog.current===chat && chat.reasoningEffort==='low','composer change or implicit write: '+unexpected);
  const thinking=tabOf('thinking-provider');
  assert(thinking?.label==='Model Picker','missing Model Picker tab');
  root.render(h(thinking.component,thinking.inject()));
  const main=document.querySelector('main');
  await wait(()=>main.textContent.includes('Use this provider order'),'Thinking tab mounted');
  (await wait(()=>main.querySelector('input[type=checkbox]'),'provider order checkbox')).click();
  await wait(()=>orders.length===1 && main.textContent.includes('Order saved.'),'toggle autosaved');
  assert(orders[0].enabled && !button(main,/^Apply$/),'toggle requires manual Apply');
  (await wait(()=>button(main,/A–Z/),'Sort A–Z')).click();
  await wait(()=>orders.length===2 && main.textContent.includes('Order saved.'),'sort autosaved');
  await wait(()=>main.querySelector('li')?.textContent.includes('Alpha'),'sorted provider rows');
  // The settings registry re-injects props when a sibling tab mounts or leaves.
  const unregister = controller.settingsTabs.register({id:'subscriptions',order:10,providerRoutes:async()=>[{id:'spig-opengateway',name:'OpenGateway',connected:true}]});
  root.render(h(thinking.component,thinking.inject()));
  await wait(()=>main.querySelector('li [title="spig-opengateway"]')?.textContent.includes('Subscriptions'),'subscription route and source after autosave');
  assert(main.querySelector('li').textContent.includes('Alpha'),'mount lost the saved order');
  unregister();
  root.render(h(thinking.component,thinking.inject()));
  await wait(()=>main.querySelectorAll('li').length===2 && !main.querySelector('[title="spig-opengateway"]'),'disabled subscription route removed');
  assert(orders.length===2 && orders[1].enabled && orders[1].ids.join(',')==='a,p','wrong autosaved provider order');
  const slot=await wait(()=>entries.get('conversation.input.model'),'registered composer');
  catalog.groups=providerGroups;
  main.style.cssText='position:fixed;bottom:20px;right:20px;width:360px';
  root.render(h(slot.C,slot.entry.inject('s')));
  (await wait(()=>main.querySelector('[data-seat-trigger]'),'open composer')).click();
  const openList=async()=>{
    (await wait(()=>main.querySelector('button[aria-haspopup=listbox]'),'Model row')).click();
    const menu=await wait(()=>main.querySelector('[data-composer-menu]'),'composer list');
    assert(menu.querySelector('button').textContent==='Alpha','confirmed order not used');
    const panel=main.querySelector('[data-seat-panel]').getBoundingClientRect();
    const box=menu.getBoundingClientRect();
    assert(Math.abs(box.left-panel.left-panel.width/2)<1 && Math.abs(panel.right-box.right-12)<1,'menu not on right half');
    assert(main.querySelector('[data-seat-input]').value==='0','reasoning changed');
    const alpha=menu.querySelector('button');
    alpha.click();
    await wait(()=>alpha.getAttribute('aria-expanded')==='true','expand a provider');
    controller.applyStatus({components:status(true),providerOrder:structuredClone(orders[1])});
    await new Promise(resolve=>setTimeout(resolve,40));
    assert(alpha.getAttribute('aria-expanded')==='true','status refresh reset the active group');
  };
  await openList();
  main.querySelector('[data-seat-model-search]').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  await wait(()=>!main.querySelector('[data-composer-menu]'),'close Model menu');
  const originalMedia=window.matchMedia.bind(window);
  window.matchMedia=query=>query==='(pointer: coarse)' ? {matches:true} : originalMedia(query);
  await openList();
  assert(document.activeElement!==main.querySelector('[data-seat-model-search]'),'touch opened the keyboard');
  window.matchMedia=originalMedia;
  assert(orders.length===2 && !unexpected.length,'reopening triggered a write');
  // Hide Alpha in Model Picker settings: composer must hide it while keeping the active
  // session label/slider functional, and compaction/subagents must still show it.
  root.render(h(thinking.component,thinking.inject()));
  const hideAlpha=await wait(()=>main.querySelector('input[type=checkbox][aria-label="Hide: Alpha"]'),'Hide checkbox for Alpha');
  hideAlpha.click();
  await wait(()=>orders.length===3 && main.textContent.includes('Order saved.'),'hide autosaved');
  assert(orders[2].hidden?.join(',')==='a','wrong hidden providers saved');
  // Disable custom ordering: Hide must still apply in the composer.
  main.querySelector('input[type=checkbox]').click();
  await wait(()=>orders.length===4 && main.textContent.includes('Order saved.'),'order off with hidden autosaved');
  assert(!orders[3].enabled && orders[3].hidden?.join(',')==='a','disabling order dropped hidden providers');
  const hiddenActive = Object.freeze({provider:'a',model:'beta',reasoningEffort:'low'});
  catalog.current = hiddenActive;
  root.render(h(slot.C,slot.entry.inject('s')));
  const hiddenTrigger = await wait(()=>main.querySelector('[data-seat-trigger]'),'composer trigger on hidden active provider');
  assert(hiddenTrigger.textContent.includes('Alpha') && hiddenTrigger.textContent.includes('BETA'),'hidden active provider lost seat label');
  hiddenTrigger.click();
  assert(await wait(()=>main.querySelector('[data-seat-input]'),'hidden active provider lost effort slider'), 'missing effort slider');
  (await wait(()=>main.querySelector('button[aria-haspopup=listbox]'),'Model row with hidden provider')).click();
  const hiddenMenu = await wait(()=>main.querySelector('[data-composer-menu]'),'composer list with hidden provider');
  assert(!hiddenMenu.textContent.includes('Alpha') && hiddenMenu.textContent.includes('Provider'),'composer still showed hidden provider Alpha');
  // Compaction and Subagent pickers must NOT be affected by composer Hide.
  catalog.current = chat;
  compact = {...compact, providers: providerGroups};
  main.style.cssText = '';
  await mount();
  for (const box of [comp(), subPanel()]) {
    const seat = await field(box, 'primary');
    (await wait(()=>seat.querySelector('[data-seat-trigger]:not(:disabled)'), box.id + ' primary trigger')).click();
    (await wait(()=>seat.querySelector('button[aria-haspopup=listbox]'), box.id + ' model list trigger')).click();
    const settingsMenu = await wait(()=>seat.querySelector('[data-seat-model-menu]'), box.id + ' model menu');
    assert(settingsMenu.textContent.includes('Alpha') && settingsMenu.textContent.includes('Provider'), box.id + ' hid provider Alpha');
  }
  // Unhiding Alpha restores it in the composer picker.
  root.render(h(thinking.component,thinking.inject()));
  (await wait(()=>main.querySelector('input[type=checkbox][aria-label="Hide: Alpha"]'),'Hide checkbox to uncheck')).click();
  await wait(()=>orders.length===5 && main.textContent.includes('Order saved.'),'unhide autosaved');
  assert(Array.isArray(orders[4].hidden) && orders[4].hidden.length===0,'unhide did not clear hidden array');
  main.style.cssText='position:fixed;bottom:20px;right:20px;width:360px';
  root.render(h(slot.C,slot.entry.inject('s')));
  (await wait(()=>main.querySelector('[data-seat-trigger]'),'reopen composer after unhide')).click();
  (await wait(()=>main.querySelector('button[aria-haspopup=listbox]'),'Model row after unhide')).click();
  const restoredMenu = await wait(()=>main.querySelector('[data-composer-menu]'),'composer list after unhide');
  assert(restoredMenu.textContent.includes('Alpha') && restoredMenu.textContent.includes('Provider'),'unhidden provider Alpha did not reappear');
  finish(null);
})().catch(error=>finish(String(error.stack??error)));
