// Presentation only. Registered in the shell overlay: never mutate React's transcript.
function createSearchFindView(React, model) {
  const h = React.createElement;
  const say = model.say;
  const fg = 'var(--dsw-alias-label-primary)', muted = 'var(--dsw-alias-label-secondary)';
  const control = {border:'1px solid var(--dsw-alias-border-l1)', background:'var(--dsw-alias-bg-layer-2)',color:fg,borderRadius:6,minWidth:32,minHeight:32};
  function button(label, text, onClick, disabled) {
    return h('button', {type:'button',title:label,'aria-label':label,onClick,disabled:!!disabled,style:control},text);
  }
  function Trigger({sessionId}) {
    return button(say('openFind'), h('svg',{width:16,height:16,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:2,'aria-hidden':true}, h('circle',{cx:10,cy:10,r:6}), h('path',{d:'m15 15 5 5'})),()=>model.open(sessionId,''),!sessionId);
  }
  function Panel() {
    React.useSyncExternalStore(model.subscribe, model.getRevision);
    const s = model.getState();
    if (!s?.panelOpen) return null;
    const dirty = model.getDraft().trim() !== s.term.trim();
    const label = say('title');
    const count = s.total && !dirty ? `${s.activeIndex + 1}/${s.total}` : '';
    const status = dirty || s.status === 'idle' ? say('status.idle') : s.status === 'scanning' ? say('status.scanning') : s.status === 'error' ? say('status.error') : !s.total ? say('status.empty') : '';
    const onKeyDown = ev => {
      if (ev.isComposing || ev.nativeEvent?.isComposing || ev.keyCode === 229 || ev.nativeEvent?.keyCode === 229) return;
      if (ev.key === 'Escape') { ev.preventDefault(); s.nav.close(); }
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      const next = model.getDraft();
      if (next.trim() !== s.term.trim() || !s.total) { if (next.trim()) model.open(s.sessionId,next); }
      else if (ev.shiftKey) s.nav.prev(); else s.nav.next();
    };
    return h('section', {role:'search','aria-label':label,'data-search-find-panel':'1',style:{position:'fixed',insetInlineEnd:'max(12px, env(safe-area-inset-right))',top:'max(54px, env(safe-area-inset-top))',width:'min(390px, calc(100vw - 24px))',boxSizing:'border-box',color:fg,background:'var(--dsw-alias-bg-layer-1)',border:'1px solid var(--dsw-alias-border-l2)',borderRadius:10,padding:10,zIndex:8,pointerEvents:'auto'}},
      h('style',null,'::highlight(spig-search-find-secondary){background-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 28%,transparent);text-decoration:underline}::highlight(spig-search-find-active){background-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-bg-base);text-decoration:underline double}'),
      h('div',{style:{display:'flex',alignItems:'center',gap:4}}, 
        h('input',{key:s.sessionId,type:'text',autoFocus:true,'aria-label':label,placeholder:label,value:model.getDraft(),onChange:ev=>model.setDraft(ev.target.value),onKeyDown,style:{...control,minWidth:0,flex:'1 1 auto',paddingInline:7}}),
        h('output', {'aria-label':label,style:{fontVariantNumeric:'tabular-nums',fontSize:12}},count),
        button(say('prev'),'↑',s.nav.prev,dirty || !s.total),button(say('next'),'↓',s.nav.next,dirty || !s.total),button(say('close'),'×',s.nav.close)),
      status ? h('div',{role:'status',style:{marginTop:4,color:muted,fontSize:12}},status) : null,
      s.excerpt && !dirty ? h('aside',{style:{marginTop:6,overflowWrap:'anywhere',fontSize:12}},h('div',null,say('excerptApproximate')),h('q',null,s.excerpt.snippet)) : null);
  }
  return {Trigger,Panel};
}
