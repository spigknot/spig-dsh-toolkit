// uiWorkspace.openSession synchronously retains the main target. Its SessionFace
// may still be cold. Wait for that specific binding, never a desktop-speed delay.
function createSearchHandoff(sessions, navigation, showFind) {
  let pending;
  return {
    dispose() { pending?.abort(); },
    async open(id, term, signal) {
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, {once:true});
      const stops = [];
      try {
        signal?.throwIfAborted();
        navigation.openSession(id);
        const refs = sessions.retainInfo(id), face = sessions.binding(id)?.session;
        if (!face) throw new Error('Session binding unavailable');
        await new Promise((resolve, reject) => {
          const check = () => {
            try {
              controller.signal.throwIfAborted();
              if (!refs.getSnapshot().retainedBy.mainView) throw new DOMException('Session changed', 'AbortError');
              const snapshot = face.getSnapshot();
              if (snapshot.sessionId !== id || snapshot.removed || snapshot.openState === 'error') throw new Error('Session failed to open');
              if (snapshot.openState === 'open') resolve();
            } catch (error) { reject(error); }
          };
          controller.signal.addEventListener('abort', check, {once:true});
          stops.push(() => controller.signal.removeEventListener('abort', check));
          stops.push(refs.subscribe(check));
          stops.push(face.subscribe(check));
          check();
        });
        controller.signal.throwIfAborted();
        if (!refs.getSnapshot().retainedBy.mainView) throw new DOMException('Session changed', 'AbortError');
        return showFind(id, term);
      } finally {
        stops.reverse().forEach(stop => stop());
        signal?.removeEventListener('abort', abort);
        if (pending === controller) pending = undefined;
      }
    },
  };
}

// The lazy bundle factory has no DOM, slot or network effects until the host switch is on.
function createSessionSearchClient(require) {
  const React = require('react');
  return {
    name: 'spig-dsh-toolkit:client:session-search',
    inject: ['connection', 'locale', 'slots', 'sessions', 'workspaces', 'uiWorkspace', 'uiConversation'],
    apply(ctx) {
      const locale = ctx.get('locale');
      const t = (pt, en) => /^pt(?:-|$)/i.test(locale.getSnapshot().active) ? pt : en;
      ctx.effect(() => {
        let find, stopGlobal, transfer;
        function stop() {
          try { transfer?.dispose(); }
          finally {
            try { stopGlobal?.(); }
            finally { find?.dispose(); }
          }
        }
        try {
          const driver = createSearchDriver(ctx.get('connection'));
          find = createSearchFind(ctx, {React, t, scanSession: driver.scanSession});
          transfer = createSearchHandoff(ctx.get('sessions'), ctx.get('uiWorkspace'), (id, term) => find.open(id, term));
          stopGlobal = createSearchGlobal(ctx, {React, t, scanGlobal: driver.scanGlobal, openFind: transfer.open});
          return stop;
        } catch {
          stop();
          ctx.logger?.warn?.('Session Search unavailable: retaining native search.');
        }
      }, 'spig: session search');
    },
  };
}
