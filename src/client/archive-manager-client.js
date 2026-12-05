function createArchiveManagerClient(require) {
  const ALL_PROJECTS = '__all__';
  const namespace = 'spig-toolkit.archive-manager';
  const dictionaries = {
    en: {
      title: 'Archive Manager',
      subtitle: 'Search archived conversations by project, unarchive them, or move them to the simulated trash.',
      simulatedNote: 'Simulated trash: hidden conversations are skipped before reading in Archive Manager and Toolkit Session Search, but session files remain on disk (DSH 0.2.2 has no delete API).',
      projectLabel: 'Project',
      allProjects: 'All projects',
      unassigned: 'No project',
      tabArchived: 'Archived',
      tabTrash: 'Trash',
      searchPlaceholder: 'Search inside archived conversations…',
      searchButton: 'Search',
      clearSearch: 'Clear',
      refresh: 'Reload',
      loadingSessions: 'Loading sessions…',
      searching: 'Searching sessions…',
      statusFound: '{count} found',
      statusFoundPartial: '{count} found (more available)',
      statusListed: '{count} archived',
      noProjects: 'No projects found.',
      noArchived: 'No archived conversations in this project.',
      noMatches: 'No matching archived conversations.',
      emptyTrash: 'Trash is empty.',
      untitled: 'Untitled conversation',
      unarchive: 'Unarchive',
      unarchiving: 'Unarchiving…',
      moveToTrash: 'Move to trash',
      movingToTrash: 'Removing…',
      moveSelectedToTrash: 'Move selected to trash ({count})',
      moveAllToTrash: 'Move all to trash',
      removingProgress: 'Removing {done}/{total}…',
      selectAllVisible: 'Select all ({count})',
      clearSelection: 'Clear selection',
      movedAllToTrash: 'Moved {count} conversation(s) to trash.',
      confirmTrashAllTitle: 'Move all archived conversations to trash?',
      confirmTrashAllBody: 'This moves all archived conversations of "{project}" to the simulated trash. You can restore them anytime from the Trash tab.',
      confirmTrashAllAction: 'Move all to trash',
      restore: 'Restore to archive',
      restoring: 'Restoring…',
      purge: 'Remove from trash forever',
      purging: 'Removing…',
      loadMore: 'Load more',
      undo: 'Undo',
      movedToTrash: 'Moved to trash.',
      restoredNote: 'Restored to the archived list.',
      unarchivedNote: 'Unarchived and returned to the sidebar.',
      purgedNote: 'Removed from trash permanently (files on disk are not deleted).',
      confirmTitle: 'Remove from trash forever?',
      confirmBody: 'This permanently hides "{title}" ({project}) from Archive Manager and Toolkit Session Search. You will not be able to restore it here. Session files on disk are not deleted.',
      confirmAction: 'Remove forever',
      cancel: 'Cancel',
      errorPrefix: 'Error: {error}',
      safeNote: 'Safe: important conversations kept out of every search. They can never be deleted here.',
      emptySafe: 'The Safe is empty.',
      movedToSafe: 'Moved to the Safe.',
      movedToArchive: 'Moved back to the archived list.',
    },
    pt: {
      title: 'Gerenciador de Arquivadas',
      subtitle: 'Busque conversas arquivadas por projeto, desarquive ou mova para a lixeira simulada.',
      simulatedNote: 'Lixeira simulada: conversas ocultas são ignoradas antes da leitura no Archive Manager e no Session Search do Toolkit, mas os arquivos da sessão continuam no disco (o DSH 0.2.2 não oferece API de exclusão).',
      projectLabel: 'Projeto',
      allProjects: 'Todos os projetos',
      unassigned: 'Sem projeto',
      tabArchived: 'Arquivadas',
      tabTrash: 'Lixeira',
      searchPlaceholder: 'Buscar no conteúdo das conversas arquivadas…',
      searchButton: 'Buscar',
      clearSearch: 'Limpar',
      refresh: 'Recarregar',
      loadingSessions: 'Carregando sessões…',
      searching: 'Buscando sessões…',
      statusFound: '{count} encontrada(s)',
      statusFoundPartial: '{count} encontrada(s) (há mais)',
      statusListed: '{count} arquivada(s)',
      noProjects: 'Nenhum projeto encontrado.',
      noArchived: 'Nenhuma conversa arquivada neste projeto.',
      noMatches: 'Nenhuma correspondência nas arquivadas.',
      emptyTrash: 'A lixeira está vazia.',
      untitled: 'Conversa sem título',
      unarchive: 'Desarquivar',
      unarchiving: 'Desarquivando…',
      moveToTrash: 'Mover para a lixeira',
      movingToTrash: 'Removendo…',
      moveSelectedToTrash: 'Mandar selecionadas para a lixeira ({count})',
      moveAllToTrash: 'Mandar todas para a lixeira',
      removingProgress: 'Excluindo {done}/{total}…',
      selectAllVisible: 'Selecionar todas ({count})',
      clearSelection: 'Limpar seleção',
      movedAllToTrash: '{count} conversa(s) movida(s) para a lixeira.',
      confirmTrashAllTitle: 'Mandar todas as arquivadas para a lixeira?',
      confirmTrashAllBody: 'Isso move todas as conversas arquivadas de "{project}" para a lixeira simulada. Você pode restaurá-las quando quiser na aba Lixeira.',
      confirmTrashAllAction: 'Mandar todas para a lixeira',
      restore: 'Restaurar ao arquivo',
      restoring: 'Restaurando…',
      purge: 'Remover da lixeira para sempre',
      purging: 'Removendo…',
      loadMore: 'Carregar mais',
      undo: 'Desfazer',
      movedToTrash: 'Movida para a lixeira.',
      restoredNote: 'Restaurada para a lista de arquivadas.',
      unarchivedNote: 'Desarquivada e devolvida à barra lateral.',
      purgedNote: 'Removida da lixeira para sempre (os arquivos no disco não são apagados).',
      confirmTitle: 'Remover da lixeira para sempre?',
      confirmBody: 'Isso oculta permanentemente "{title}" ({project}) no Archive Manager e no Session Search do Toolkit. Não será possível restaurar por aqui. Os arquivos no disco não são apagados.',
      confirmAction: 'Remover para sempre',
      cancel: 'Cancelar',
      errorPrefix: 'Erro: {error}',
      safeNote: 'Safe: conversas importantes fora de todas as buscas. Aqui elas nunca podem ser excluídas.',
      emptySafe: 'O Safe está vazio.',
      movedToSafe: 'Movida para o Safe.',
      movedToArchive: 'Devolvida à lista de arquivadas.',
    },
  };
  dictionaries['pt-BR'] = dictionaries.pt;

  let seq = 0;
  async function callRpc(method, payload = {}, signal) {
    const rpcId = `spig-arch-${Date.now()}-${++seq}`;
    const res = await fetch(`/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
      signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (json?.result?.ok !== true) {
      const err = new Error(json?.result?.error?.message ?? 'Invalid Host response');
      err.code = json?.result?.error?.code;
      throw err;
    }
    return json.result.value;
  }

  const cardStyle = {
    padding: '14px 16px', borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.28))',
    background: 'var(--dsw-alias-bg-layer-1, transparent)', display: 'flex', flexDirection: 'column', gap: '12px', maxWidth: '780px', minWidth: 0,
  };
  const btnStyle = (danger = false, disabled = false) => ({
    padding: '5px 10px', borderRadius: '7px',
    border: danger ? '1px solid rgba(239,68,68,0.45)' : '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.3))',
    background: danger ? 'rgba(239,68,68,0.1)' : 'transparent',
    color: danger ? 'var(--dsw-alias-state-error-primary, #ef4444)' : 'inherit',
    fontSize: '12px', cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1,
  });
  const tabStyle = (active, color = 'inherit') => ({
    padding: '6px 12px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.3))',
    background: active ? 'var(--dsw-alias-bg-layer-2, rgba(148,163,184,0.18))' : 'transparent',
    color, fontSize: '12px', fontWeight: active ? 600 : 400, cursor: 'pointer',
  });
  // The Safe is the opposite of the trash: blue, protective, never destructive.
  const SAFE_BLUE = '#3b82f6';
  // Safe labels stay in English in every locale.
  const SAFE_LABELS = Object.freeze({
    tabSafe: 'Safe', moveToSafe: 'Move to Safe', movingToSafe: 'Saving…',
    moveToArchive: 'Move to archive', movingToArchive: 'Moving…',
    safeUnarchive: 'Unarchive', safeUnarchiving: 'Unarchiving…',
  });
  const safeBtnStyle = (disabled = false) => ({
    ...btnStyle(false, disabled),
    border: '1px solid rgba(59,130,246,0.45)', background: 'rgba(59,130,246,0.1)', color: SAFE_BLUE,
  });

  function fmtDate(ms) {
    if (!ms) return '';
    try { return new Date(ms).toLocaleDateString(); } catch { return ''; }
  }

  function ArchiveManagerPanel({ ctx, rpc = callRpc }) {
    const { createElement: h, useState, useEffect, useRef, useSyncExternalStore } = require('react');
    const locale = ctx?.get?.('locale');
    useSyncExternalStore((l) => locale?.subscribe?.(l) ?? (() => {}), () => locale?.getSnapshot?.(), () => undefined);
    const t = (key, params) => {
      const raw = locale?.bind?.(namespace)?.(key, params) ?? dictionaries.en[key] ?? key;
      if (!params) return raw;
      return Object.entries(params).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)), raw);
    };

    const [tab, setTab] = useState('archived');
    const [projects, setProjects] = useState([]);
    const [projectId, setProjectId] = useState(ALL_PROJECTS);
    const [term, setTerm] = useState('');
    const [activeTerm, setActiveTerm] = useState('');
    const [items, setItems] = useState([]);
    const [nextCursor, setNextCursor] = useState(undefined);
    const [complete, setComplete] = useState(true);
    const [trashItems, setTrashItems] = useState([]);
    const [safeItems, setSafeItems] = useState([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(null);
    const [notice, setNotice] = useState(null);
    const [confirming, setConfirming] = useState(null);
    const [confirmingTrashAll, setConfirmingTrashAll] = useState(false);
    const [selectedIds, setSelectedIds] = useState(() => new Set());
    const [busyRow, setBusyRow] = useState(null); // { id, action }
    const [batchProgress, setBatchProgress] = useState(null); // { done, total }

    const reqGen = useRef(0);
    const abortRef = useRef(null);

    function startRequest() {
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      reqGen.current += 1;
      return { gen: reqGen.current, signal: ac.signal };
    }

    async function loadProjects() {
      try {
        const data = await rpc('spig-archive.projects');
        const list = data.projects ?? [];
        setProjects(list);
        setProjectId((prev) => (prev === ALL_PROJECTS || list.some((p) => p.id === prev) ? prev : ALL_PROJECTS));
      } catch (e) {
        setError(e.message);
      }
    }

    async function loadArchived(wsId, query, cursor, append = false) {
      if (!wsId) { setItems([]); setNextCursor(undefined); setComplete(true); return; }
      const { gen, signal } = startRequest();
      setLoading(true);
      setError(null);
      if (!append) setSelectedIds(new Set());
      try {
        const method = query ? 'spig-archive.searchArchived' : 'spig-archive.listArchived';
        const payload = query ? { workspaceId: wsId, term: query, cursor } : { workspaceId: wsId, cursor };
        const res = await rpc(method, payload, signal);
        if (reqGen.current !== gen) return;
        setItems((prev) => (append ? [...prev, ...(res.items ?? [])] : (res.items ?? [])));
        setNextCursor(res.nextCursor);
        setComplete(res.complete !== false);
      } catch (e) {
        if (reqGen.current !== gen || e.name === 'AbortError' || e.code === 'archive/cancelled') return;
        setError(e.message);
      } finally {
        if (reqGen.current === gen) setLoading(false);
      }
    }

    async function loadTrash() {
      const { gen, signal } = startRequest();
      setLoading(true);
      setError(null);
      try {
        const res = await rpc('spig-archive.listTrash', {}, signal);
        if (reqGen.current !== gen) return;
        setTrashItems(res.items ?? []);
      } catch (e) {
        if (reqGen.current !== gen || e.name === 'AbortError') return;
        setError(e.message);
      } finally {
        if (reqGen.current === gen) setLoading(false);
      }
    }

    async function loadSafe() {
      const { gen, signal } = startRequest();
      setLoading(true);
      setError(null);
      try {
        const res = await rpc('spig-archive.listSafe', {}, signal);
        if (reqGen.current !== gen) return;
        setSafeItems(res.items ?? []);
      } catch (e) {
        if (reqGen.current !== gen || e.name === 'AbortError') return;
        setError(e.message);
      } finally {
        if (reqGen.current === gen) setLoading(false);
      }
    }

    const reloadTab = () => {
      if (tab === 'archived') void loadArchived(projectId, activeTerm);
      else if (tab === 'safe') void loadSafe();
      else void loadTrash();
    };

    useEffect(() => { void loadProjects(); return () => abortRef.current?.abort(); }, []);
    useEffect(() => { reloadTab(); }, [tab, projectId, activeTerm]);

    useEffect(() => {
      if (!confirming && !confirmingTrashAll) return;
      const onKey = (e) => { if (e.key === 'Escape') { setConfirming(null); setConfirmingTrashAll(false); } };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [confirming, confirmingTrashAll]);

    function toggleSelect(sessionId) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(sessionId)) next.delete(sessionId);
        else next.add(sessionId);
        return next;
      });
    }

    async function handleTrash(item) {
      setError(null);
      setBusyRow({ id: item.sessionId, action: 'trash' });
      try {
        const entry = await rpc('spig-archive.trash', { sessionId: item.sessionId, workspaceId: item.workspaceId || projectId });
        setItems((prev) => prev.filter((it) => it.sessionId !== item.sessionId));
        setSelectedIds((prev) => { const n = new Set(prev); n.delete(item.sessionId); return n; });
        setNotice({ text: t('movedToTrash'), undoEntry: entry });
        void loadProjects();
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    async function handleMoveToSafe(item) {
      setError(null);
      setBusyRow({ id: item.sessionId, action: 'safe' });
      try {
        await rpc('spig-archive.moveToSafe', { sessionId: item.sessionId, workspaceId: item.workspaceId || projectId });
        setItems((prev) => prev.filter((it) => it.sessionId !== item.sessionId));
        setSelectedIds((prev) => { const n = new Set(prev); n.delete(item.sessionId); return n; });
        setNotice({ text: t('movedToSafe') });
        void loadProjects();
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    async function handleSafeToArchive(entry) {
      setError(null);
      setBusyRow({ id: entry.entryId, action: 'toArchive' });
      try {
        await rpc('spig-archive.safeToArchive', { entryId: entry.entryId, revision: entry.revision });
        setSafeItems((prev) => prev.filter((it) => it.entryId !== entry.entryId));
        setNotice({ text: t('movedToArchive') });
        void loadProjects();
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    async function handleSafeUnarchive(entry) {
      setError(null);
      setBusyRow({ id: entry.entryId, action: 'unarchive' });
      try {
        await rpc('spig-archive.safeUnarchive', { entryId: entry.entryId, revision: entry.revision });
        setSafeItems((prev) => prev.filter((it) => it.entryId !== entry.entryId));
        setNotice({ text: t('unarchivedNote') });
        void loadProjects();
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    async function trashBatch(targets) {
      if (targets.length === 0) return;
      setError(null);
      setBatchProgress({ done: 0, total: targets.length });
      let done = 0;
      try {
        for (const item of targets) {
          await rpc('spig-archive.trash', { sessionId: item.sessionId, workspaceId: item.workspaceId || projectId });
          done += 1;
          setItems((prev) => prev.filter((it) => it.sessionId !== item.sessionId));
          setSelectedIds((prev) => { const n = new Set(prev); n.delete(item.sessionId); return n; });
          setBatchProgress({ done, total: targets.length });
        }
        setNotice({ text: t('movedAllToTrash', { count: done }) });
        void loadProjects();
      } catch (e) {
        setError(e.message);
      } finally {
        setBatchProgress(null);
      }
    }

    async function handleTrashSelected() {
      const targets = items.filter((it) => selectedIds.has(it.sessionId));
      await trashBatch(targets);
    }

    async function handleTrashAll() {
      setConfirmingTrashAll(false);
      if (!projectId) return;
      setError(null);
      // If all items are already loaded on screen, start removing immediately.
      if (!nextCursor) {
        await trashBatch(items);
        return;
      }
      setBatchProgress({ done: 0, total: items.length });
      try {
        const all = [...items];
        let cursor = nextCursor;
        while (cursor) {
          const page = await rpc('spig-archive.listArchived', { workspaceId: projectId, limit: 200, cursor });
          all.push(...(page.items ?? []));
          cursor = page.nextCursor;
        }
        if (all.length === 0) { setBatchProgress(null); return; }
        await trashBatch(all);
      } catch (e) {
        setError(e.message);
        setBatchProgress(null);
      }
    }

    async function handleRestore(entry) {
      setError(null);
      setBusyRow({ id: entry.entryId, action: 'restore' });
      try {
        await rpc('spig-archive.restore', { entryId: entry.entryId, revision: entry.revision });
        setTrashItems((prev) => prev.filter((it) => it.entryId !== entry.entryId));
        setNotice({ text: t('restoredNote') });
        void loadProjects();
        if (tab === 'archived') void loadArchived(projectId, activeTerm);
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    async function handleUnarchive(item) {
      setError(null);
      setBusyRow({ id: item.sessionId, action: 'unarchive' });
      try {
        await rpc('spig-archive.unarchive', { sessionId: item.sessionId });
        setItems((prev) => prev.filter((it) => it.sessionId !== item.sessionId));
        setSelectedIds((prev) => { const n = new Set(prev); n.delete(item.sessionId); return n; });
        setNotice({ text: t('unarchivedNote') });
        void loadProjects();
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    async function handlePreparePurge(entry) {
      setError(null);
      setBusyRow({ id: entry.entryId, action: 'purge' });
      try {
        const prep = await rpc('spig-archive.preparePurge', { entryId: entry.entryId, revision: entry.revision });
        setConfirming(prep);
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    async function handleConfirmPurge() {
      if (!confirming) return;
      const { token, entryId } = confirming;
      setConfirming(null);
      setBusyRow({ id: entryId, action: 'purge' });
      try {
        await rpc('spig-archive.confirmPurge', { token });
        setTrashItems((prev) => prev.filter((it) => it.entryId !== entryId));
        setNotice({ text: t('purgedNote') });
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    const totalAllArchived = projects.reduce((sum, p) => sum + (p.archivedCount ?? 0), 0);
    const busy = Boolean(busyRow) || Boolean(batchProgress);
    const currentProjectLabel = projectId === ALL_PROJECTS
      ? t('allProjects')
      : ((projects.find((p) => p.id === projectId)?.unassigned ? t('unassigned') : projects.find((p) => p.id === projectId)?.title) || t('unassigned'));

    const statusText = batchProgress
      ? (batchProgress.total > 0 ? t('removingProgress', batchProgress) : t('loadingSessions'))
      : loading
        ? (activeTerm ? t('searching') : t('loadingSessions'))
        : tab === 'archived'
          ? (activeTerm
            ? t(complete ? 'statusFound' : 'statusFoundPartial', { count: items.length })
            : t('statusListed', { count: items.length }))
          : `${tab === 'safe' ? safeItems.length : trashItems.length}`;

    return h('section', { 'aria-label': t('title'), style: cardStyle },
      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px' } },
        h('div', null,
          h('h2', { style: { margin: '0 0 4px', fontSize: '16px', fontWeight: 600 } }, t('title')),
          h('p', { style: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.8 } }, t('subtitle')),
        ),
        h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => { void loadProjects(); reloadTab(); } }, t('refresh')),
      ),
      h('p', { style: { margin: 0, fontSize: '11px', opacity: 0.72 } }, t(tab === 'safe' ? 'safeNote' : 'simulatedNote')),
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
        h('button', { type: 'button', style: tabStyle(tab === 'archived'), disabled: busy, onClick: () => setTab('archived') }, t('tabArchived')),
        h('button', { type: 'button', style: tabStyle(tab === 'trash'), disabled: busy, onClick: () => setTab('trash') }, t('tabTrash')),
        h('button', { type: 'button', 'data-spig-archive-tab': 'safe', style: tabStyle(tab === 'safe', SAFE_BLUE), disabled: busy, onClick: () => setTab('safe') }, SAFE_LABELS.tabSafe),
        tab === 'archived' && h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginLeft: 'auto', fontSize: '12px' } },
          t('projectLabel'),
          h('select', {
            value: projectId,
            disabled: busy,
            onChange: (e) => setProjectId(e.target.value),
            style: { padding: '4px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.3))', background: 'transparent', color: 'inherit', fontSize: '12px' },
          },
            h('option', { value: ALL_PROJECTS }, `${t('allProjects')} (${totalAllArchived})`),
            projects.map((p) => h('option', { key: p.id, value: p.id },
              `${p.unassigned ? t('unassigned') : p.title} (${p.archivedCount})`,
            )),
          ),
        ),
      ),
      h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
        h('div', { role: 'status', style: { fontSize: '12px', fontWeight: batchProgress || loading ? 600 : 400, opacity: 0.85 } }, statusText),
        tab === 'archived' && items.length > 0 && h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          h('button', {
            type: 'button',
            style: btnStyle(false, busy || loading),
            disabled: busy || loading,
            onClick: () => {
              if (selectedIds.size === items.length) setSelectedIds(new Set());
              else setSelectedIds(new Set(items.map((i) => i.sessionId)));
            },
          }, selectedIds.size === items.length ? t('clearSelection') : t('selectAllVisible', { count: items.length })),
          selectedIds.size > 0 && h('button', {
            type: 'button',
            style: btnStyle(true, busy || loading),
            disabled: busy || loading,
            onClick: () => void handleTrashSelected(),
          }, t('moveSelectedToTrash', { count: selectedIds.size })),
          !activeTerm && h('button', {
            type: 'button',
            style: btnStyle(true, busy || loading),
            disabled: busy || loading,
            onClick: () => setConfirmingTrashAll(true),
          }, t('moveAllToTrash')),
        ),
      ),
      confirmingTrashAll && h('div', { role: 'dialog', 'aria-modal': 'true', 'aria-label': t('confirmTrashAllTitle'), style: { padding: '12px 14px', borderRadius: '8px', border: '1px solid rgba(239,68,68,0.45)', background: 'rgba(239,68,68,0.08)', display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('strong', { style: { fontSize: '13px' } }, t('confirmTrashAllTitle')),
        h('p', { style: { margin: 0, fontSize: '12px' } }, t('confirmTrashAllBody', { project: currentProjectLabel })),
        h('div', { style: { display: 'flex', gap: '8px' } },
          h('button', { type: 'button', style: btnStyle(true), onClick: () => void handleTrashAll() }, t('confirmTrashAllAction')),
          h('button', { type: 'button', style: btnStyle(), onClick: () => setConfirmingTrashAll(false) }, t('cancel')),
        ),
      ),
      tab === 'archived' && h('form', {
        onSubmit: (e) => { e.preventDefault(); setActiveTerm(term.trim()); },
        style: { display: 'flex', gap: '8px' },
      },
        h('input', {
          type: 'search',
          value: term,
          placeholder: t('searchPlaceholder'),
          onChange: (e) => setTerm(e.target.value),
          style: { flex: 1, padding: '6px 10px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.3))', background: 'transparent', color: 'inherit', fontSize: '13px' },
        }),
        h('button', { type: 'submit', style: btnStyle(false, busy), disabled: busy }, t('searchButton')),
        activeTerm && h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => { setTerm(''); setActiveTerm(''); } }, t('clearSearch')),
      ),
      notice && h('div', { role: 'status', style: { display: 'flex', alignItems: 'center', gap: '10px', fontSize: '12px', padding: '8px 10px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.3))' } },
        h('span', null, notice.text),
        notice.undoEntry && h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => void handleRestore(notice.undoEntry) }, t('undo')),
      ),
      error && h('div', { role: 'alert', style: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary, #ef4444)' } }, t('errorPrefix', { error })),
      tab === 'archived'
        ? (items.length === 0 && !loading
          ? h('p', { style: { margin: 0, fontSize: '12px', opacity: 0.7 } }, activeTerm ? t('noMatches') : t('noArchived'))
          : h('ul', { style: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '8px' } },
            items.map((item) => {
              const rowBusy = busyRow?.id === item.sessionId;
              return h('li', { key: item.sessionId, style: { padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.22))', display: 'flex', flexDirection: 'column', gap: '6px', opacity: rowBusy ? 0.65 : 1 } },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                  h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
                    h('input', {
                      type: 'checkbox',
                      checked: selectedIds.has(item.sessionId),
                      disabled: busy,
                      onChange: () => toggleSelect(item.sessionId),
                    }),
                    h('strong', { style: { fontSize: '13px' } }, item.title || t('untitled')),
                  ),
                  h('span', { style: { fontSize: '11px', opacity: 0.65 } },
                    `${item.projectTitle ? `${item.projectTitle} · ` : ''}${fmtDate(item.updatedAt || item.createdAt)}`,
                  ),
                ),
                item.snippet && h('p', { style: { margin: 0, fontSize: '12px', opacity: 0.82 } }, item.snippet),
                h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                  h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => void handleUnarchive(item) },
                    rowBusy && busyRow.action === 'unarchive' ? t('unarchiving') : t('unarchive'),
                  ),
                  h('button', { type: 'button', 'data-spig-archive-action': 'move-to-safe', style: safeBtnStyle(busy), disabled: busy, onClick: () => void handleMoveToSafe(item) },
                    rowBusy && busyRow.action === 'safe' ? SAFE_LABELS.movingToSafe : SAFE_LABELS.moveToSafe,
                  ),
                  h('button', { type: 'button', style: btnStyle(true, busy), disabled: busy, onClick: () => void handleTrash(item) },
                    rowBusy && busyRow.action === 'trash' ? t('movingToTrash') : t('moveToTrash'),
                  ),
                ),
              );
            }),
          ))
        : tab === 'safe'
        ? (safeItems.length === 0 && !loading
          ? h('p', { style: { margin: 0, fontSize: '12px', opacity: 0.7 } }, t('emptySafe'))
          : h('ul', { 'data-spig-archive-safe': '', style: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '8px' } },
            safeItems.map((entry) => {
              const rowBusy = busyRow?.id === entry.entryId;
              // No delete action exists in the Safe, by design.
              return h('li', { key: entry.entryId, style: { padding: '10px 12px', borderRadius: '8px', border: '1px solid rgba(59,130,246,0.35)', display: 'flex', flexDirection: 'column', gap: '6px', opacity: rowBusy ? 0.65 : 1 } },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                  h('strong', { style: { fontSize: '13px' } }, entry.title || t('untitled')),
                  h('span', { style: { fontSize: '11px', opacity: 0.65 } }, `${entry.projectTitle || t('unassigned')} · ${fmtDate(entry.savedAt)}`),
                ),
                h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                  h('button', { type: 'button', 'data-spig-archive-action': 'safe-to-archive', style: btnStyle(false, busy), disabled: busy, onClick: () => void handleSafeToArchive(entry) },
                    rowBusy && busyRow.action === 'toArchive' ? SAFE_LABELS.movingToArchive : SAFE_LABELS.moveToArchive,
                  ),
                  h('button', { type: 'button', 'data-spig-archive-action': 'safe-unarchive', style: btnStyle(false, busy), disabled: busy, onClick: () => void handleSafeUnarchive(entry) },
                    rowBusy && busyRow.action === 'unarchive' ? SAFE_LABELS.safeUnarchiving : SAFE_LABELS.safeUnarchive,
                  ),
                ),
              );
            }),
          ))
        : (trashItems.length === 0 && !loading
          ? h('p', { style: { margin: 0, fontSize: '12px', opacity: 0.7 } }, t('emptyTrash'))
          : h('ul', { style: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '8px' } },
            trashItems.map((entry) => {
              const rowBusy = busyRow?.id === entry.entryId;
              return h('li', { key: entry.entryId, style: { padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.22))', display: 'flex', flexDirection: 'column', gap: '6px', opacity: rowBusy ? 0.65 : 1 } },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                  h('strong', { style: { fontSize: '13px' } }, entry.title || t('untitled')),
                  h('span', { style: { fontSize: '11px', opacity: 0.65 } }, `${entry.projectTitle || t('unassigned')} · ${fmtDate(entry.trashedAt)}`),
                ),
                h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                  h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => void handleRestore(entry) },
                    rowBusy && busyRow.action === 'restore' ? t('restoring') : t('restore'),
                  ),
                  h('button', { type: 'button', style: btnStyle(true, busy), disabled: busy, onClick: () => void handlePreparePurge(entry) },
                    rowBusy && busyRow.action === 'purge' ? t('purging') : t('purge'),
                  ),
                ),
              );
            }),
          )),
      tab === 'archived' && nextCursor && h('button', {
        type: 'button',
        style: btnStyle(false, loading || busy),
        disabled: loading || busy,
        onClick: () => void loadArchived(projectId, activeTerm, nextCursor, true),
      }, t('loadMore')),
      confirming && h('div', { role: 'dialog', 'aria-modal': 'true', 'aria-label': t('confirmTitle'), style: { padding: '12px 14px', borderRadius: '8px', border: '1px solid rgba(239,68,68,0.45)', background: 'rgba(239,68,68,0.08)', display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('strong', { style: { fontSize: '13px' } }, t('confirmTitle')),
        h('p', { style: { margin: 0, fontSize: '12px' } }, t('confirmBody', { title: confirming.title || t('untitled'), project: confirming.projectTitle || t('unassigned') })),
        h('div', { style: { display: 'flex', gap: '8px' } },
          h('button', { type: 'button', style: btnStyle(true), onClick: () => void handleConfirmPurge() }, t('confirmAction')),
          h('button', { type: 'button', style: btnStyle(), onClick: () => setConfirming(null) }, t('cancel')),
        ),
      ),
    );
  }

  function apply(ctx, host) {
    ctx.effect(() => ctx.locale.register(namespace, dictionaries), 'spig-dsh-toolkit: archive manager locale');
    const t = ctx.locale.bind(namespace);
    if (host?.registerSettingsTab) {
      ctx.effect(() => host.registerSettingsTab({
        id: 'archive', order: 40, label: 'Archive',
        inject: () => ({ ctx }), component: ArchiveManagerPanel,
      }), 'spig-dsh-toolkit: archive settings tab');
      return;
    }
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id: 'spig-archive-manager', order: 87,
      label: () => t('title'), inject: () => ({ ctx }),
    }, ArchiveManagerPanel));
  }

  return { inject: ['slots', 'locale'], apply, ArchiveManagerPanel };
}
