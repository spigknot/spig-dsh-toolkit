function createArchiveManagerClient(require) {
  const ALL_PROJECTS = '__all__';
  const ALL_FOLDERS = '__all__';
  const SIDEBAR_PANEL_ID = 'spig-archive-manager';
  const namespace = 'spig-toolkit.archive-manager';
  const dictionaries = {
    en: {
      title: 'Archive Manager',
      subtitle: 'Search, preview, organize, move, and clean up archived or inactive conversations.',
      simulatedNote: 'Simulated trash: hidden conversations are skipped in Archive Manager and Toolkit Session Search, while files remain on disk.',
      physicalNote: 'Physical delete enabled: removing from Trash permanently erases session logs, cache, and subagent descendants from disk.',
      projectLabel: 'Project',
      allProjects: 'All projects',
      unassigned: 'No project',
      tabArchived: 'Archived',
      tabUnarchived: 'Unarchived',
      tabTrash: 'Trash',
      tabTools: 'Maintenance',
      searchPlaceholder: 'Search inside archived conversations…',
      searchButton: 'Search',
      clearSearch: 'Clear',
      refresh: 'Reload',
      loadingSessions: 'Loading sessions…',
      searching: 'Searching sessions…',
      statusFound: '{count} found',
      statusFoundPartial: '{count} found (more available)',
      statusListed: '{count} archived',
      statusUnarchived: '{count} unarchived',
      noProjects: 'No projects found.',
      noArchived: 'No archived conversations in this project.',
      noUnarchived: 'No unarchived conversations in this project.',
      noMatches: 'No matching archived conversations.',
      noMatchesYet: 'Nothing matched in the sessions checked so far. Continue searching to check the rest.',
      continueSearch: 'Continue searching',
      searchUnreadable: '{count} conversation(s) could not be read during search.',
      emptyTrash: 'Trash is empty.',
      untitled: 'Untitled conversation',
      archive: 'Archive',
      archiving: 'Archiving…',
      archiveSelected: 'Archive selected ({count})',
      archivedNote: 'Archived conversation.',
      archivedBatchNote: 'Archived {count} conversation(s).',
      undoBatch: 'Undo batch',
      unarchive: 'Unarchive',
      unarchiving: 'Unarchiving…',
      unarchiveAndOpen: 'Unarchive & open',
      openArchived: 'Open (keep archived)',
      openFailed: 'Could not open this conversation. Reload the page and try again.',
      moveToTrash: 'Move to trash',
      movingToTrash: 'Removing…',
      moveSelectedToTrash: 'Move selected to trash ({count})',
      moveAllToTrash: 'Move all to trash',
      removingProgress: 'Processing {done}/{total}…',
      selectAllVisible: 'Select all ({count})',
      clearSelection: 'Clear selection',
      movedAllToTrash: 'Moved {count} conversation(s) to trash.',
      confirmTrashAllTitle: 'Move all archived conversations to trash?',
      confirmTrashAllBody: 'This moves all archived conversations of "{project}" to the trash. You can restore them anytime from the Trash tab.',
      confirmTrashAllFilteredBody: 'This moves only the archived conversations matching the current filters in "{project}" to the trash. Conversations outside the current filters are not touched. You can restore them anytime from the Trash tab.',
      trashAllScopeChanged: 'The list or filters changed, so nothing was moved. Review the list and confirm again.',
      confirmTrashAllAction: 'Move all to trash',
      restore: 'Restore to archive',
      restoring: 'Restoring…',
      purge: 'Delete permanently',
      purging: 'Deleting…',
      purgeSelected: 'Delete selected ({count})',
      purgeAll: 'Delete all',
      purgeInterrupted: 'Permanent deletion was interrupted or is in progress. Restore is unavailable — retry the deletion to finish.',
      retryPurge: 'Retry deletion',
      loadMore: 'Load more',
      undo: 'Undo',
      movedToTrash: 'Moved to trash.',
      restoredNote: 'Restored to the archived list.',
      unarchivedNote: 'Unarchived and returned to the sidebar.',
      purgedNote: 'Removed from trash permanently (files on disk are not deleted).',
      purgedPhysicalNote: 'Permanently deleted from disk.',
      purgedManyNote: 'Removed {count} conversation(s) from trash permanently (files on disk are not deleted).',
      purgedManyPhysicalNote: 'Permanently deleted {count} conversation(s) from disk.',
      confirmTitle: 'Delete permanently?',
      confirmBody: 'This permanently hides "{title}" ({project}) from Archive Manager and Toolkit Session Search. You will not be able to restore it here. Session files on disk are not deleted.',
      confirmPhysicalBody: 'This permanently deletes "{title}" ({project}), its logs, cache, and subagent descendants from disk. This cannot be undone.',
      confirmDescendantsNote: 'Includes {count} known subagent descendant(s).',
      confirmPurgeSelectedTitle: 'Delete {count} selected conversation(s) permanently?',
      confirmPurgeSelectedBody: 'This permanently hides {count} selected conversation(s) from Archive Manager and Toolkit Session Search. You will not be able to restore them here. Session files on disk are not deleted.',
      confirmPurgeSelectedPhysicalBody: 'This permanently deletes {count} selected conversation(s), along with their logs, cache, and subagent descendants from disk. This cannot be undone.',
      confirmPurgeAllTitle: 'Delete all {count} conversation(s) permanently?',
      confirmPurgeAllBody: 'This permanently hides all {count} conversation(s) in Trash from Archive Manager and Toolkit Session Search. You will not be able to restore them here. Session files on disk are not deleted.',
      confirmPurgeAllPhysicalBody: 'This permanently deletes all {count} conversation(s) in Trash, along with their logs, cache, and subagent descendants from disk. This cannot be undone.',
      confirmAction: 'Delete permanently',
      cancel: 'Cancel',
      errorPrefix: 'Error: {error}',
      folders: 'Folders',
      folderNote: 'Filed sessions stay archived, out of the sidebar and general search. Search across all folders or inside any folder and its subfolders.',
      newFolder: 'New folder',
      newSubfolder: 'New subfolder',
      subfolders: 'Subfolders',
      oneSubfolder: '1 subfolder',
      subfolderCount: '{count} subfolders',
      parentFolder: 'Parent folder',
      topLevelFolder: 'Top level (root)',
      moveToFolder: 'Move to folder',
      moveMany: 'Move selection to folder ({count})',
      movedToFolder: 'Moved to “{name}”.',
      chooseFolder: 'Choose a destination',
      expandSubfolders: 'Expand subfolders of “{name}”',
      collapseSubfolders: 'Collapse subfolders of “{name}”',
      currentFolder: 'Current folder',
      noOtherFolders: 'No other destination folders yet. Create one above.',
      createAndMove: 'Create and move',
      folderCreated: 'Folder created.',
      allFoldersSearch: 'Search titles, descriptions and messages in all folders…',
      allFoldersNoMatches: 'No matches in any folder.',
      folderSearch: 'Search titles, descriptions and messages in this folder…',
      folderSubtreeSearch: 'Search titles, descriptions and messages in this folder and its subfolders…',
      folderNoMatches: 'No matches in this folder.',
      folderMore: 'Continue searching',
      trashSearch: 'Search titles and messages in Trash…',
      trashNoMatches: 'No matches in Trash.',
      description: 'Description (optional)',
      addDescription: 'Add description',
      editDescription: 'Edit description',
      descriptionHint: 'What would you like to remember about this session?',
      descriptionSaved: 'Description saved.',
      save: 'Save',
      folderTrash: 'Moved to Trash. Restore it there to return it to Archived.',
      partialCleanup: 'Some sessions could not be moved. Check the list and try again.',
      folderName: 'Folder name',
      duplicateFolder: 'That name is already in use. Choose another name.',
      createFolder: 'Create folder',
      oneSession: '1 session',
      sessionCount: '{count} sessions',
      emptyFolder: 'This folder is empty.',
      fileHint: 'In Archived, choose “Move to folder” next to a session.',
      backToArchive: 'Go to Archived',
      moveToArchive: 'Return to archive',
      folderUnavailable: 'No folders yet. Create one to organize your sessions.',
      folderRestart: 'The server does not have the folder API. Fully quit and restart DeepSeek Harness, then reload this panel. Refreshing the page alone is not enough.',
      renameFolder: 'Rename folder', deleteFolder: 'Delete folder',
      confirmFolder: 'Delete the empty folder “{name}”?',
      notEmpty: 'Move all sessions out of this folder before deleting it.',
      folderHasSubfolders: 'Delete or move subfolders out before deleting this folder.',
      folderDeleteCheckFailed: 'Could not verify whether this folder is empty. Try again.',
      retryCheck: 'Try again',
      folderDeleted: 'Folder deleted.', folderRenamed: 'Folder renamed.',
      movedToArchive: 'Moved back to the archived list.',
      sidebarToggle: 'Show shortcut in sidebar',
      favoritesOnly: 'Favorites only',
      sortLabel: 'Sort',
      sortUpdatedDesc: 'Recently updated',
      sortUpdatedAsc: 'Oldest updated',
      sortCreatedDesc: 'Newest created',
      sortTitleAsc: 'Title A–Z',
      dateFrom: 'From',
      dateTo: 'To',
      clearFilters: 'Reset filters',
      openFolder: 'Open folder',
      folderOpened: 'Opened workspace folder.',
      folderRequested: 'Opening requested on the host. You can also copy the path:',
      folderUnavailable: 'No folder opener available on the host. Copy the path:',
      copyId: 'Copy ID',
      copiedId: 'Session ID copied.',
      preview: 'Preview',
      previewLoading: 'Loading preview…',
      previewTitle: 'Quick preview',
      previewEmpty: 'No user or assistant text messages found.',
      previewEarlier: 'Earlier messages exist',
      previewLater: 'Later messages exist',
      close: 'Close',
      idleLabel: 'Idle cleanup (days)',
      idlePreview: 'Preview idle',
      idleNone: 'No idle sessions eligible (favorites, open, running, and pending chats are protected).',
      idleConfirm: 'Archive {count} idle session(s)',
      idleTitle: '{count} idle candidate(s) (≥ {days} days)',
      idleInvalidDays: 'Enter a whole number of days between 1 and 36500.',
      idleScopeChanged: 'Idle preview scope changed. Run Preview idle again before archiving.',
      scopeMismatch: 'The displayed list does not match the current project or filters. Reload and try again.',
      move: 'Move',
      moving: 'Moving…',
      moveSelect: 'Move to workspace…',
      movedWorkspace: 'Moved session to "{workspace}".',
      movedWithBackup: 'Moved to "{workspace}". Review the retained backup on the Host for additional files or events. Do not repeat the move.',
      renameSession: 'Rename',
      renameSessionTitle: 'Rename archived session',
      sessionTitleLabel: 'Session title',
      sessionTitlePlaceholder: 'Enter a new title…',
      sessionRenamed: 'Session renamed.',
      renameRestart: 'The server does not have the rename API. Fully quit and restart DeepSeek Harness, then reload this panel. Refreshing the page alone is not enough.',
      orphansTitle: 'Orphan subagents',
      orphansDesc: 'Find subagents whose parent session no longer exists. Review them in Trash before deleting permanently.',
      orphansScan: 'Scan orphans',
      orphansClean: 'Move {count} to Trash',
      orphansNone: 'No orphan subagents found.',
      orphansFound: '{count} orphan subagent(s) using {size}.',
      moreActions: 'More actions',
      cacheTitle: 'Session list cache',
      cacheDesc: 'Detect sessions missing list cache entries (blank titles) and rebuild them read-only.',
      cacheScan: 'Diagnose cache',
      cacheRebuild: 'Rebuild {count} entry(ies)',
      cacheNone: 'All session list caches look healthy.',
      cacheFound: '{count} session(s) missing list cache.',
      cacheRebuilt: 'Rebuilt {count} cache entry(ies).',
      cacheSummary: 'Rebuilt {rebuilt}, skipped {skipped}, missing source {missing}, failed {failed}.',
      cacheRetryFailed: 'Retry failed ({count})',
      cacheFailuresTitle: 'Failed cache entries:',
      cacheMissingTitle: 'Missing source logs:',
      toolsUnavailable: 'Not supported by this host version.',
    },
    pt: {
      title: 'Gerenciador de Arquivadas',
      subtitle: 'Busque, pré-visualize, organize, mova e limpe conversas arquivadas ou inativas.',
      simulatedNote: 'Lixeira simulada: conversas ocultas são ignoradas no Archive Manager e no Session Search do Toolkit, mas os arquivos continuam no disco.',
      physicalNote: 'Exclusão física ativa: excluir da Lixeira apaga permanentemente logs, cache e subagentes da sessão do disco.',
      projectLabel: 'Projeto',
      allProjects: 'Todos os projetos',
      unassigned: 'Sem projeto',
      tabArchived: 'Arquivadas',
      tabUnarchived: 'Não arquivadas',
      tabTrash: 'Lixeira',
      tabTools: 'Manutenção',
      searchPlaceholder: 'Buscar no conteúdo das conversas arquivadas…',
      searchButton: 'Buscar',
      clearSearch: 'Limpar',
      refresh: 'Recarregar',
      loadingSessions: 'Carregando sessões…',
      searching: 'Buscando sessões…',
      statusFound: '{count} encontrada(s)',
      statusFoundPartial: '{count} encontrada(s) (há mais)',
      statusListed: '{count} arquivada(s)',
      statusUnarchived: '{count} não arquivada(s)',
      noProjects: 'Nenhum projeto encontrado.',
      noArchived: 'Nenhuma conversa arquivada neste projeto.',
      noUnarchived: 'Nenhuma conversa não arquivada neste projeto.',
      noMatches: 'Nenhuma correspondência nas arquivadas.',
      noMatchesYet: 'Nenhuma correspondência nas sessões verificadas até agora. Continue a busca para verificar o restante.',
      continueSearch: 'Continuar busca',
      searchUnreadable: '{count} conversa(s) não puderam ser lidas durante a busca.',
      emptyTrash: 'A lixeira está vazia.',
      untitled: 'Conversa sem título',
      archive: 'Arquivar',
      archiving: 'Arquivando…',
      archiveSelected: 'Arquivar selecionadas ({count})',
      archivedNote: 'Conversa arquivada.',
      archivedBatchNote: '{count} conversa(s) arquivada(s).',
      undoBatch: 'Desfazer lote',
      unarchive: 'Desarquivar',
      unarchiving: 'Desarquivando…',
      unarchiveAndOpen: 'Desarquivar e abrir',
      openArchived: 'Abrir (manter arquivada)',
      openFailed: 'Não foi possível abrir esta conversa. Recarregue a página e tente novamente.',
      moveToTrash: 'Mover para a lixeira',
      movingToTrash: 'Removendo…',
      moveSelectedToTrash: 'Mandar selecionadas para a lixeira ({count})',
      moveAllToTrash: 'Mandar todas para a lixeira',
      removingProgress: 'Processando {done}/{total}…',
      selectAllVisible: 'Selecionar todas ({count})',
      clearSelection: 'Limpar seleção',
      movedAllToTrash: '{count} conversa(s) movida(s) para a lixeira.',
      confirmTrashAllTitle: 'Mandar todas as arquivadas para a lixeira?',
      confirmTrashAllBody: 'Isso move todas as conversas arquivadas de "{project}" para a lixeira. Você pode restaurá-las quando quiser na aba Lixeira.',
      confirmTrashAllFilteredBody: 'Isso move apenas as conversas arquivadas que correspondem aos filtros atuais em "{project}" para a lixeira. Conversas fora dos filtros atuais não são tocadas. Você pode restaurá-las quando quiser na aba Lixeira.',
      trashAllScopeChanged: 'A lista ou os filtros mudaram, então nada foi movido. Revise a lista e confirme novamente.',
      confirmTrashAllAction: 'Mandar todas para a lixeira',
      restore: 'Restaurar ao arquivo',
      restoring: 'Restaurando…',
      purge: 'Excluir permanentemente',
      purging: 'Excluindo…',
      purgeSelected: 'Excluir selecionadas ({count})',
      purgeAll: 'Excluir todas',
      purgeInterrupted: 'A exclusão permanente foi interrompida ou está em andamento. A restauração está indisponível — tente a exclusão novamente para concluir.',
      retryPurge: 'Tentar exclusão novamente',
      loadMore: 'Carregar mais',
      undo: 'Desfazer',
      movedToTrash: 'Movida para a lixeira.',
      restoredNote: 'Restaurada para a lista de arquivadas.',
      unarchivedNote: 'Desarquivada e devolvida à barra lateral.',
      purgedNote: 'Removida da lixeira para sempre (os arquivos no disco não são apagados).',
      purgedPhysicalNote: 'Excluída permanentemente do disco.',
      purgedManyNote: '{count} conversa(s) removida(s) da lixeira para sempre (os arquivos no disco não são apagados).',
      purgedManyPhysicalNote: '{count} conversa(s) excluída(s) permanentemente do disco.',
      confirmTitle: 'Excluir permanentemente?',
      confirmBody: 'Isso oculta permanentemente "{title}" ({project}) no Archive Manager e no Session Search do Toolkit. Não será possível restaurar por aqui. Os arquivos no disco não são apagados.',
      confirmPhysicalBody: 'Isso apaga permanentemente "{title}" ({project}), seus logs, cache e subagentes do disco. Esta ação não pode ser desfeita.',
      confirmDescendantsNote: 'Inclui {count} subagente(s) descendente(s) conhecido(s).',
      confirmPurgeSelectedTitle: 'Excluir {count} conversa(s) selecionada(s) permanentemente?',
      confirmPurgeSelectedBody: 'Isso oculta permanentemente {count} conversa(s) selecionada(s) no Archive Manager e no Session Search do Toolkit. Não será possível restaurá-las por aqui. Os arquivos no disco não são apagados.',
      confirmPurgeSelectedPhysicalBody: 'Isso apaga permanentemente {count} conversa(s) selecionada(s), seus logs, cache e subagentes do disco. Esta ação não pode ser desfeita.',
      confirmPurgeAllTitle: 'Excluir todas as {count} conversa(s) permanentemente?',
      confirmPurgeAllBody: 'Isso oculta permanentemente todas as {count} conversa(s) da Lixeira no Archive Manager e no Session Search do Toolkit. Não será possível restaurá-las por aqui. Os arquivos no disco não são apagados.',
      confirmPurgeAllPhysicalBody: 'Isso apaga permanentemente todas as {count} conversa(s) da Lixeira, seus logs, cache e subagentes do disco. Esta ação não pode ser desfeita.',
      confirmAction: 'Excluir permanentemente',
      cancel: 'Cancelar',
      errorPrefix: 'Erro: {error}',
      folders: 'Pastas',
      folderNote: 'As sessões nas pastas continuam arquivadas, fora da barra lateral e da busca geral. Busque em todas as pastas ou dentro de qualquer pasta e suas subpastas.',
      newFolder: 'Nova pasta',
      newSubfolder: 'Nova subpasta',
      subfolders: 'Subpastas',
      oneSubfolder: '1 subpasta',
      subfolderCount: '{count} subpastas',
      parentFolder: 'Pasta pai',
      topLevelFolder: 'Nível principal (raiz)',
      moveToFolder: 'Mover para pasta',
      moveMany: 'Mover selecionadas para pasta ({count})',
      movedToFolder: 'Movida(s) para “{name}”.',
      chooseFolder: 'Escolha a pasta de destino',
      expandSubfolders: 'Expandir subpastas de “{name}”',
      collapseSubfolders: 'Recolher subpastas de “{name}”',
      currentFolder: 'Pasta atual',
      noOtherFolders: 'Nenhuma outra pasta de destino ainda. Crie uma acima.',
      createAndMove: 'Criar e mover',
      folderCreated: 'Pasta criada.',
      allFoldersSearch: 'Buscar títulos, descrições e mensagens em todas as pastas…',
      allFoldersNoMatches: 'Nenhum resultado em nenhuma pasta.',
      folderSearch: 'Buscar títulos, descrições e mensagens nesta pasta…',
      folderSubtreeSearch: 'Buscar títulos, descrições e mensagens nesta pasta e subpastas…',
      folderNoMatches: 'Nenhum resultado nesta pasta.',
      folderMore: 'Continuar busca',
      trashSearch: 'Buscar títulos e mensagens na Lixeira…',
      trashNoMatches: 'Nenhum resultado na Lixeira.',
      description: 'Descrição (opcional)',
      addDescription: 'Adicionar descrição',
      editDescription: 'Editar descrição',
      descriptionHint: 'O que você quer lembrar sobre esta sessão?',
      descriptionSaved: 'Descrição salva.',
      save: 'Salvar',
      folderTrash: 'Sessão movida para a Lixeira. Restaure por lá para voltar a Arquivadas.',
      partialCleanup: 'Não foi possível mover todas as sessões. Confira a lista e tente novamente.',
      folderName: 'Nome da pasta',
      duplicateFolder: 'Já existe uma pasta com esse nome. Escolha outro.',
      createFolder: 'Criar pasta',
      oneSession: '1 sessão',
      sessionCount: '{count} sessões',
      emptyFolder: 'Esta pasta está vazia.',
      fileHint: 'Em Arquivadas, escolha “Mover para pasta” ao lado de uma sessão.',
      backToArchive: 'Ir para Arquivadas',
      moveToArchive: 'Voltar para Arquivadas',
      folderUnavailable: 'Nenhuma pasta ainda. Crie uma para organizar suas sessões.',
      folderRestart: 'O servidor não reconhece as rotas de pastas. Encerre completamente o DeepSeek Harness, abra-o novamente e recarregue este painel. Atualizar só a página não basta.',
      renameFolder: 'Renomear pasta', deleteFolder: 'Excluir pasta',
      confirmFolder: 'Excluir a pasta vazia “{name}”?',
      notEmpty: 'Mova todas as sessões para fora desta pasta antes de excluí-la.',
      folderHasSubfolders: 'Exclua ou mova as subpastas antes de excluir esta pasta.',
      folderDeleteCheckFailed: 'Não foi possível verificar se esta pasta está vazia. Tente novamente.',
      retryCheck: 'Tentar novamente',
      folderDeleted: 'Pasta excluída.', folderRenamed: 'Pasta renomeada.',
      movedToArchive: 'Devolvida à lista de arquivadas.',
      sidebarToggle: 'Mostrar atalho na barra lateral',
      favoritesOnly: 'Somente favoritas',
      sortLabel: 'Ordenar',
      sortUpdatedDesc: 'Atualizadas recentemente',
      sortUpdatedAsc: 'Mais antigas',
      sortCreatedDesc: 'Criadas recentemente',
      sortTitleAsc: 'Título A–Z',
      dateFrom: 'De',
      dateTo: 'Até',
      clearFilters: 'Limpar filtros',
      openFolder: 'Abrir pasta',
      folderOpened: 'Pasta do workspace aberta.',
      folderRequested: 'Abertura solicitada no servidor. Você também pode copiar o caminho:',
      folderUnavailable: 'Não foi possível abrir a pasta no servidor. Copie o caminho:',
      copyId: 'Copiar ID',
      copiedId: 'ID da sessão copiado.',
      preview: 'Preview',
      previewLoading: 'Carregando preview…',
      previewTitle: 'Pré-visualização rápida',
      previewEmpty: 'Nenhuma mensagem de usuário ou assistente encontrada.',
      previewEarlier: 'Há mensagens anteriores',
      previewLater: 'Há mensagens posteriores',
      close: 'Fechar',
      idleLabel: 'Limpeza de ociosas (dias)',
      idlePreview: 'Pré-visualizar ociosas',
      idleNone: 'Nenhuma sessão ociosa elegível (favoritas, abertas, em execução e pendentes são protegidas).',
      idleConfirm: 'Arquivar {count} ociosa(s)',
      idleTitle: '{count} candidata(s) ociosa(s) (≥ {days} dias)',
      idleInvalidDays: 'Informe um número inteiro de dias entre 1 e 36500.',
      idleScopeChanged: 'O escopo da prévia de ociosas mudou. Execute a prévia novamente antes de arquivar.',
      scopeMismatch: 'A lista exibida não corresponde ao projeto ou filtros atuais. Recarregue e tente novamente.',
      move: 'Mover',
      moving: 'Movendo…',
      moveSelect: 'Mover para workspace…',
      movedWorkspace: 'Sessão movida para "{workspace}".',
      movedWithBackup: 'Movida para "{workspace}". Confira se a cópia retida no Host contém arquivos ou eventos adicionais. Não repita a movimentação.',
      renameSession: 'Renomear',
      renameSessionTitle: 'Renomear sessão arquivada',
      sessionTitleLabel: 'Título da sessão',
      sessionTitlePlaceholder: 'Digite o novo título…',
      sessionRenamed: 'Sessão renomeada.',
      renameRestart: 'O servidor não reconhece a rota de renomeação. Encerre completamente o DeepSeek Harness, abra-o novamente e recarregue este painel. Atualizar só a página não basta.',
      orphansTitle: 'Subagentes órfãos',
      orphansDesc: 'Encontre subagentes cuja sessão principal não existe mais. Revise os itens na Lixeira antes de excluir permanentemente.',
      orphansScan: 'Escanear órfãos',
      orphansClean: 'Mover para a Lixeira ({count})',
      orphansNone: 'Nenhum subagente órfão encontrado.',
      orphansFound: '{count} subagente(s) órfão(s) ocupando {size}.',
      moreActions: 'Mais ações',
      cacheTitle: 'Cache de lista de sessões',
      cacheDesc: 'Detecta sessões sem cache de lista (títulos em branco) e reconstrói em modo somente-leitura.',
      cacheScan: 'Diagnosticar cache',
      cacheRebuild: 'Reconstruir {count} item(ns)',
      cacheNone: 'Todos os caches de lista estão saudáveis.',
      cacheFound: '{count} sessão(ões) sem cache de lista.',
      cacheRebuilt: '{count} entrada(s) de cache reconstruída(s).',
      cacheSummary: '{rebuilt} reconstruído(s), {skipped} ignorado(s), {missing} sem origem, {failed} com falha.',
      cacheRetryFailed: 'Tentar falhas novamente ({count})',
      cacheFailuresTitle: 'Falhas na reconstrução do cache:',
      cacheMissingTitle: 'Logs de origem ausentes:',
      toolsUnavailable: 'Não suportado por esta versão do host.',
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
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    const json = await res.json();
    if (json?.result?.ok !== true) {
      const err = new Error(json?.result?.error?.message ?? 'Invalid Host response');
      err.code = json?.result?.error?.code;
      throw err;
    }
    return json.result.value;
  }

  // Shared sidebar-entry state bus so Settings toggle and sidebar panel stay in sync.
  const sidebarListeners = new Set();
  let sidebarEntryEnabled = false;
  // Both panels and the launcher share one preference. Ignore reads that
  // overlap a local write, even if they finish after its acknowledgement.
  let sidebarRevision = 0;
  const sidebarWrites = typeof toolkitArchiveWrites === 'undefined' ? { pending: null } : toolkitArchiveWrites;
  async function readSidebar(rpc, signal) {
    if (signal?.aborted) return;
    if (sidebarWrites.pending) {
      // Only bound the reader. Never clear the page-wide durable write barrier.
      let timer, stop;
      const deadline = new Promise(resolve => {
        stop = () => resolve(false);
        timer = setTimeout(stop, 5000);
        signal?.addEventListener('abort', stop, { once: true });
      });
      try {
        while (sidebarWrites.pending) {
          const pending = sidebarWrites.pending;
          if (!await Promise.race([pending.then(() => true), deadline])) {
            if (signal?.aborted) return;
            // Stop waiting now, but let a surviving reader resync after the
            // durable write settles. Detach its panel references on abort.
            const revision = sidebarRevision;
            let resume = () => {
              if (!signal?.aborted && revision === sidebarRevision && !writingSidebar) refreshSidebar(rpc, signal);
            };
            const detach = () => { resume = undefined; };
            signal?.addEventListener('abort', detach, { once: true });
            const settled = () => {
              signal?.removeEventListener('abort', detach);
              resume?.();
            };
            pending.then(settled, settled);
            return;
          }
          if (signal?.aborted) return;
          if (pending === sidebarWrites.pending) break;
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
      }
    }
    if (signal?.aborted) return;
    return rpc('spig-archive.getSettings', {}, signal);
  }
  function refreshSidebar(rpc, signal) {
    const revision = sidebarRevision;
    readSidebar(rpc, signal).then(res => {
      if (!signal?.aborted) acceptSidebarRead(revision, res?.settings?.sidebarEntry);
    }).catch(() => {});
  }
  let confirmedSidebar; // Unknown until a successful read or write.
  let writingSidebar = false;
  function acceptSidebarRead(revision, value) {
    if (writingSidebar || revision !== sidebarRevision || typeof value !== 'boolean') return;
    confirmedSidebar = value;
    notifySidebarEntry(value);
  }
  function notifySidebarEntry(next) {
    sidebarEntryEnabled = Boolean(next);
    for (const fn of sidebarListeners) { try { fn(sidebarEntryEnabled); } catch {} }
  }

  // DSH closes the panel synchronously in openSession, then reconciles the
  // selection on session/workspace updates. The guard belongs to the plugin,
  // not to the React panel which initiated navigation.
  let componentNavigator;
  const navigationOwners = new WeakMap();
  function createArchivedNavigator(ctx) {
    let navigation;
    let shared;
    const owner = { ctx };

    function resolveNav() {
      const workspace = ctx?.get?.('uiWorkspace');
      const nav = typeof workspace?.openSession === 'function' ? workspace : workspace?.navigation ?? ctx?.get?.('navigation');
      if (!nav || nav === navigation) return navigation;
      restore();
      navigation = nav;
      shared = navigationOwners.get(nav);
      if (!shared) {
        const original = nav.clearArchivedCurrent;
        const descriptor = Object.getOwnPropertyDescriptor(nav, 'clearArchivedCurrent');
        const state = { descriptor, owners: new Set() };
        if (typeof original === 'function') {
          state.wrapped = function (...args) {
            const current = state.current;
            if (current?.allowedId) {
              const id = current.allowedId;
              const sessions = current.ctx?.get?.('sessions');
              // mainReference is the exact reference that DSH would release.
              // A subsequent selection (even of the same ID) is not exempt.
              const selected = 'mainReference' in nav
                ? nav.mainReference?.sessionId === id && (!current.reference || nav.mainReference === current.reference)
                : (sessions?.retainInfo?.(id)?.getSnapshot?.()?.retainedBy?.mainView
                  ?? sessions?.list?.getSnapshot?.()?.byId?.[id]?.retainedBy?.mainView ?? 0) > 0;
              const archived = current.ctx?.get?.('workspaces')?.list?.getSnapshot?.()?.archivedSessionIds;
              // The unarchive RPC may settle before the client sees the change.
              // Stop protecting immediately once the new snapshot arrives.
              if (selected && (archived ? archived.includes(id) : current.keepArchived)) return false;
              if (!current.opening) {
                current.reference = undefined;
                state.current = undefined;
              }
            }
            return original.apply(this, args);
          };
          try { nav.clearArchivedCurrent = state.wrapped; } catch { state.wrapped = undefined; }
        }
        navigationOwners.set(nav, state);
        shared = state;
      }
      shared.owners.add(owner);
      return navigation;
    }

    function open(sessionId, { keepArchived = true } = {}) {
      const nav = resolveNav();
      if (!sessionId || typeof nav?.openSession !== 'function') return false;
      const archived = ctx?.get?.('workspaces')?.list?.getSnapshot?.()?.archivedSessionIds;
      const protect = archived ? archived.includes(sessionId) : keepArchived;
      if (protect && typeof nav.clearArchivedCurrent === 'function' && !shared.wrapped) return false;
      const previous = shared.current;
      const guard = { ctx, owner, allowedId: sessionId, keepArchived, opening: true };
      shared.current = protect ? guard : undefined;
      try {
        nav.openSession(sessionId);
        guard.reference = nav.mainReference;
        if ('mainReference' in nav && guard.reference?.sessionId !== sessionId) {
          shared.current = previous;
          return false;
        }
        return true;
      } catch {
        shared.current = previous;
        return false;
      } finally { guard.opening = false; }
    }

    function restore() {
      if (!shared) return;
      const nav = navigation, state = shared;
      navigation = shared = undefined;
      state.owners.delete(owner);
      if (state.current?.owner === owner) state.current = undefined;
      if (state.owners.size) return;
      navigationOwners.delete(nav);
      if (state.wrapped && Object.getOwnPropertyDescriptor(nav, 'clearArchivedCurrent')?.value === state.wrapped) {
        if (state.descriptor) Object.defineProperty(nav, 'clearArchivedCurrent', state.descriptor);
        else delete nav.clearArchivedCurrent;
      }
    }

    return { open, dispose: restore };
  }

  const cardStyle = (wide = false) => ({
    padding: '14px 16px', borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.28))',
    background: 'var(--dsw-alias-bg-layer-1, transparent)', display: 'flex', flexDirection: 'column', gap: '12px',
    maxWidth: wide ? '960px' : '780px', width: '100%', minWidth: 0,
  });
  const btnStyle = (danger = false, disabled = false) => ({
    padding: '5px 10px', borderRadius: '7px',
    border: danger ? '1px solid rgba(239,68,68,0.45)' : '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.3))',
    background: danger ? 'rgba(239,68,68,0.1)' : 'transparent',
    color: danger ? 'var(--dsw-alias-state-error-primary, #ef4444)' : 'inherit',
    fontSize: '12px', cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1,
  });
  const inputStyle = {
    padding: '4px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.3))',
    background: 'transparent', color: 'inherit', fontSize: '12px',
  };
  const tabStyle = (active, color = 'inherit') => ({
    padding: '6px 12px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.3))',
    background: active ? 'var(--dsw-alias-bg-layer-2, rgba(148,163,184,0.18))' : 'transparent',
    color, fontSize: '12px', fontWeight: active ? 600 : 400, cursor: 'pointer',
  });
  const brand = 'var(--dsw-alias-brand-primary)';
  const secondary = 'var(--dsw-alias-label-secondary)';
  const flow = { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' };
  const stack = { display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0 };
  const accentButton = disabled => ({
    ...btnStyle(false, disabled), display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 550,
    color: brand, borderColor: `color-mix(in srgb, ${brand} 40%, transparent)`,
    background: `color-mix(in srgb, ${brand} 8%, transparent)`,
  });
  const folderCSS = `
    .spig-archive-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(100%,174px),1fr)); gap:10px }
    .spig-archive-tile { display:flex; align-items:center; gap:12px; padding:15px 14px; text-align:start; cursor:pointer;
      min-width:0; min-height:78px; color:inherit; background:var(--dsw-alias-bg-layer-1);
      border:1px solid var(--dsw-alias-border-l1); border-radius:12px; font:inherit }
    .spig-archive-tile:hover:not(:disabled), .spig-archive-tile:focus-visible {
      border-color:var(--dsw-alias-brand-primary); background:color-mix(in srgb,var(--dsw-alias-brand-primary) 6%,var(--dsw-alias-bg-layer-1)) }
    .spig-archive-tile:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px }
    .spig-archive-tile:disabled { cursor:wait; opacity:.6 }
    .spig-archive-tree { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:5px }
    .spig-archive-tree-children { list-style:none; margin:5px 0 0 11px; padding:0 0 0 10px;
      border-inline-start:1px solid var(--dsw-alias-border-l1); display:flex; flex-direction:column; gap:5px }
    .spig-archive-tree-row { display:flex; align-items:center; gap:5px; min-width:0 }
    .spig-archive-tree-toggle { flex-shrink:0; width:24px; height:24px; padding:0; display:inline-flex;
      align-items:center; justify-content:center; border:1px solid transparent; border-radius:6px;
      background:transparent; color:var(--dsw-alias-label-secondary); cursor:pointer }
    .spig-archive-tree-toggle:hover:not(:disabled), .spig-archive-tree-toggle:focus-visible {
      background:var(--dsw-alias-bg-layer-2); color:inherit; border-color:var(--dsw-alias-border-l1) }
    .spig-archive-tree-toggle:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px }
    .spig-archive-tree-toggle:disabled { cursor:wait; opacity:.5 }
    .spig-archive-tree-spacer { flex-shrink:0; width:24px; height:24px }
    .spig-archive-tree-item { flex:1; min-width:0; display:flex; align-items:center; gap:10px; padding:9px 12px;
      text-align:start; cursor:pointer; color:inherit; background:var(--dsw-alias-bg-layer-1);
      border:1px solid var(--dsw-alias-border-l1); border-radius:10px; font:inherit }
    .spig-archive-tree-item:hover:not(:disabled), .spig-archive-tree-item:focus-visible {
      border-color:var(--dsw-alias-brand-primary); background:color-mix(in srgb,var(--dsw-alias-brand-primary) 6%,var(--dsw-alias-bg-layer-1)) }
    .spig-archive-tree-item:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px }
    .spig-archive-tree-item:disabled { cursor:wait; opacity:.6 }
    .spig-archive-tree-item--current { border-style:dashed; background:transparent; color:var(--dsw-alias-label-secondary) }
    .spig-archive-more { margin-inline-start:auto }
    .spig-archive-more[open] { flex-basis:100% }
    .spig-archive-more summary { width:fit-content; margin-inline-start:auto }
    .spig-archive-dialog { box-sizing:border-box; width:min(480px,92vw); max-height:85vh; overflow:auto; overflow-wrap:anywhere;
      margin:auto; padding:18px; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-overlay);
      border:1px solid var(--dsw-alias-border-l2); border-radius:14px; font-size:13px }
    .spig-archive-dialog::backdrop { background:color-mix(in srgb,var(--dsw-alias-bg-base) 65%,transparent) }
  `;

  function folderIcon(h, size = 32) {
    return h('svg', { width: size, height: size, viewBox: '0 0 32 32', 'aria-hidden': true, style: { color: brand, flexShrink: 0 } },
      h('path', { d: 'M2 9a3 3 0 0 1 3-3h7l4 4h11a3 3 0 0 1 3 3v11a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3Z', fill: 'currentColor', fillOpacity: 0.28, stroke: 'currentColor', strokeWidth: 1.5 }),
      h('path', { d: 'M2 14h28v10a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3Z', fill: 'currentColor', fillOpacity: 0.68 }),
    );
  }

  function chevronIcon(h, expanded = false) {
    return h('svg', {
      width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': true,
      style: { flexShrink: 0, transition: 'transform 120ms ease', transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)' },
    }, h('path', { d: 'M4 2.5L7.5 6 4 9.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }));
  }

  function fmtDate(ms) {
    if (!ms) return '';
    try { return new Date(ms).toLocaleDateString(); } catch { return ''; }
  }
  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function renderHighlighted(h, text, term) {
    const needle = typeof term === 'string' ? term.trim() : '';
    if (!needle) return text;
    const idx = text.toLowerCase().indexOf(needle.toLowerCase());
    if (idx < 0) return text;
    return h('span', null,
      text.slice(0, idx),
      h('mark', { style: { background: 'rgba(250,204,21,0.35)', color: 'inherit', padding: '0 2px', borderRadius: '3px' } }, text.slice(idx, idx + needle.length)),
      text.slice(idx + needle.length),
    );
  }

  function ArchiveManagerPanel({ ctx, rpc = callRpc, wide = false, navigator: injectedNav = null }) {
    const { createElement: h, useState, useEffect, useRef, useSyncExternalStore } = require('react');
    const locale = ctx?.get?.('locale');
    useSyncExternalStore((l) => locale?.subscribe?.(l) ?? (() => {}), () => locale?.getSnapshot?.(), () => undefined);
    const t = (key, params) => {
      const raw = locale?.bind?.(namespace)?.(key, params) ?? dictionaries.en[key] ?? key;
      if (!params) return raw;
      return Object.entries(params).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, () => String(v)), raw);
    };

    const [tab, setTab] = useState('archived');
    const [caps, setCaps] = useState({});
    const [sidebarEntry, setSidebarEntry] = useState(sidebarEntryEnabled);
    const [projects, setProjects] = useState([]);
    const [projectId, setProjectId] = useState(ALL_PROJECTS);
    const [term, setTerm] = useState('');
    const [activeTerm, setActiveTerm] = useState('');
    const [favoritesOnly, setFavoritesOnly] = useState(false);
    const [dateFrom, setDateFrom] = useState('');
    const [dateTo, setDateTo] = useState('');
    const [sort, setSort] = useState('updatedDesc');
    const [items, setItems] = useState([]);
    const [listScope, setListScope] = useState(null);
    const [listError, setListError] = useState(null);
    const [unreadableCount, setUnreadableCount] = useState(0);
    const [nextCursor, setNextCursor] = useState(undefined);
    const [complete, setComplete] = useState(true);
    const [trashItems, setTrashItems] = useState([]);
    const [trashInput, setTrashInput] = useState('');
    const [trashTerm, setTrashTerm] = useState('');
    const [trashCursor, setTrashCursor] = useState();
    const [trashUnreadableCount, setTrashUnreadableCount] = useState(0);
    const [folders, setFolders] = useState([]);
    const [folderApiMissing, setFolderApiMissing] = useState(false);
    async function folderRpc(method, payload, signal) {
      try {
        const result = await rpc(method, payload, signal);
        if (!signal?.aborted && method === 'spig-archive.listFolders') setFolderApiMissing(false);
        return result;
      } catch (e) {
        if (signal?.aborted || e.status !== 404) throw e;
        setFolderApiMissing(true);
        setFolders([]);
        throw new Error(t('folderRestart'));
      }
    }
    const [folder, setFolder] = useState(null);
    const [folderItems, setFolderItems] = useState([]);
    const [folderUnreadableCount, setFolderUnreadableCount] = useState(0);
    const [folderInput, setFolderInput] = useState('');
    const [folderTerm, setFolderTerm] = useState('');
    const [folderCursor, setFolderCursor] = useState();
    const previewGen = useRef(0);
    const [folderDialog, setFolderDialog] = useState(null);
    const [draft, setDraft] = useState('');
    const [draftParentId, setDraftParentId] = useState('');
    const [dialogError, setDialogError] = useState(null);
    const [choosing, setChoosing] = useState(false);
    const [pickerExpanded, setPickerExpanded] = useState(() => new Set());
    const pickerGen = useRef(0);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(null);
    const [notice, setNotice] = useState(null);
    const [confirming, setConfirming] = useState(null);
    const [confirmingTrashAll, setConfirmingTrashAll] = useState(false);
    const [confirmingBatchPurge, setConfirmingBatchPurge] = useState(null);
    const [selectedIds, setSelectedIds] = useState(() => new Set());
    const [selectedTrashIds, setSelectedTrashIds] = useState(() => new Set());
    const [busyRow, setBusyRow] = useState(null);
    const [batchProgress, setBatchProgress] = useState(null);
    const [previewData, setPreviewData] = useState(null);
    const [previewLoading, setPreviewLoading] = useState(false);
    const [idleDays, setIdleDays] = useState(30);
    const [idlePreviewData, setIdlePreviewData] = useState(null);
    const [idleLoading, setIdleLoading] = useState(false);
    const [movingSessionId, setMovingSessionId] = useState(null);
    const [orphanDiag, setOrphanDiag] = useState(null);
    const [cacheDiag, setCacheDiag] = useState(null);
    const [cacheReport, setCacheReport] = useState(null);

    const reqGen = useRef(0);
    const idleReqGen = useRef(0);
    const idleAbortRef = useRef(null);
    const deleteCheckGen = useRef(0);
    const trashAllScopeRef = useRef(null);
    const abortRef = useRef(null);
    const panelSignal = useRef(null);

    function getCurrentSessionId() {
      try {
        const ws = ctx?.get?.('uiWorkspace') ?? ctx?.root?.get?.('uiWorkspace');
        const fromWs = ws?.mainReference?.sessionId ?? ws?.navigation?.mainReference?.sessionId;
        if (typeof fromWs === 'string' && fromWs) return fromWs;
        const nav = ctx?.get?.('navigation') ?? ctx?.root?.get?.('navigation');
        if (typeof nav?.mainReference?.sessionId === 'string' && nav.mainReference.sessionId) return nav.mainReference.sessionId;
        const sessions = ctx?.get?.('sessions') ?? ctx?.root?.get?.('sessions');
        const snap = sessions?.list?.getSnapshot?.();
        if (snap?.byId && typeof snap.byId === 'object') {
          for (const row of Object.values(snap.byId)) {
            if (row?.retainedBy?.mainView > 0 && typeof row.id === 'string' && row.id) return row.id;
          }
        }
      } catch {}
      return undefined;
    }

    function invalidatePendingList() {
      abortRef.current?.abort();
      reqGen.current += 1;
      setLoading(false);
    }

    function parseIdleDays(value) {
      const raw = String(value ?? '').trim();
      if (!/^\d+$/.test(raw)) return null;
      const n = Number(raw);
      return Number.isSafeInteger(n) && n >= 1 && n <= 36500 ? n : null;
    }
    const navRef = useRef(null);
    if (!navRef.current) navRef.current = injectedNav ?? componentNavigator ?? createArchivedNavigator(ctx);
    function openConversation(sessionId, keepArchived) {
      if (navRef.current?.open(sessionId, { keepArchived }) === false) setError(t('openFailed'));
    }

    // A pagination cursor is bound to the exact ordered/filtered ID set; any
    // membership change (including local mutations) makes it stale. callRpc
    // preserves `err.code` from the host reply (verified at callRpc), with a
    // nested-details fallback for wrapped transports.
    const isStaleCursorError = (e) => ['archive/stale', 'archive/bad-cursor', 'search/stale-cursor', 'search/bad-cursor'].includes(e?.code ?? e?.details?.code);
    // Identity of the exact list/scope the Move-all confirmation was opened
    // against. Any filter, project, cursor, or membership change afterwards
    // (reload, local mutation, failed reload) must abort the confirm — the
    // destructive target must never silently widen or drift.
    const scopeMatches = Boolean(
      listScope
      && listScope.tab === tab
      && listScope.projectId === projectId
      && listScope.activeTerm === (tab === 'archived' ? activeTerm : '')
      && listScope.favoritesOnly === favoritesOnly
      && listScope.dateFrom === dateFrom
      && listScope.dateTo === dateTo
      && listScope.sort === sort,
    );
    const trashAllScopeSignature = () => JSON.stringify([
      listScope?.projectId ?? '', projectId, activeTerm, favoritesOnly, dateFrom, dateTo, sort,
      nextCursor ?? '', items.map((it) => it.sessionId).join('\u0001'),
    ]);
    function openTrashAllConfirm() {
      if (!scopeMatches || listError || !items.length) {
        setError(t('scopeMismatch'));
        return;
      }
      trashAllScopeRef.current = trashAllScopeSignature();
      setConfirmingTrashAll(true);
    }

    function startRequest() {
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      reqGen.current += 1;
      return { gen: reqGen.current, signal: ac.signal };
    }

    async function loadBoot(signal) {
      refreshSidebar(rpc, signal);
      try {
        const caps = await rpc('spig-archive.capabilities', {}, signal);
        if (!signal.aborted && caps) setCaps(caps);
      } catch {}
    }

    async function loadProjects() {
      const signal = panelSignal.current;
      if (signal?.aborted) return;
      try {
        const data = await rpc('spig-archive.projects', {}, signal);
        if (signal?.aborted) return;
        const list = data.projects ?? [];
        setProjects(list);
        setProjectId((prev) => (prev === ALL_PROJECTS || list.some((p) => p.id === prev) ? prev : ALL_PROJECTS));
      } catch (e) {
        if (!signal?.aborted) setError(e.message);
      }
    }

    async function loadSessionList(scope, wsId, query, cursor, append = false, retried = false) {
      if (!wsId) {
        setItems([]);
        setListScope(null);
        setListError(null);
        setUnreadableCount(0);
        setNextCursor(undefined);
        setComplete(true);
        return;
      }
      if (panelSignal.current?.aborted) return;
      const { gen, signal } = startRequest();
      setLoading(true);
      setError(null);
      if (!append) {
        setItems([]);
        setListScope(null);
        setListError(null);
        setUnreadableCount(0);
        setNextCursor(undefined);
        setComplete(true);
        setSelectedIds(new Set());
        setConfirmingTrashAll(false);
        closePreview();
      }
      const appliedScope = {
        tab: scope,
        projectId: wsId,
        activeTerm: scope === 'archived' ? query : '',
        favoritesOnly,
        dateFrom,
        dateTo,
        sort,
      };
      try {
        const isSearch = scope === 'archived' && Boolean(query);
        const method = isSearch
          ? 'spig-archive.searchArchived'
          : scope === 'unarchived'
            ? 'spig-archive.listUnarchived'
            : 'spig-archive.listArchived';
        const payload = {
          workspaceId: wsId,
          ...(isSearch ? { term: query } : {}),
          ...(cursor ? { cursor } : {}),
          ...(dateFrom ? { dateFrom } : {}),
          ...(dateTo ? { dateTo } : {}),
          ...(favoritesOnly ? { favoritesOnly: true } : {}),
          ...(sort ? { sort } : {}),
        };
        const res = await rpc(method, payload, signal);
        if (reqGen.current !== gen) return;
        setItems((prev) => (append ? [...prev, ...(res.items ?? [])] : (res.items ?? [])));
        setListScope(appliedScope);
        setListError(null);
        setNextCursor(res.nextCursor);
        setComplete(res.complete !== false && !res.nextCursor);
        const bad = Array.isArray(res.unreadable) ? res.unreadable.length : 0;
        setUnreadableCount((prev) => (append ? prev + bad : bad));
      } catch (e) {
        if (reqGen.current !== gen || e.name === 'AbortError' || e.code === 'archive/cancelled') return;
        // BUG11/BUG12: a dead cursor or mid-flight concurrent move must not
        // linger. Invalidate and restart once from page 1 with a fresh scope.
        if ((cursor && isStaleCursorError(e)) || (!cursor && !retried && (e?.code ?? e?.details?.code) === 'archive/stale')) {
          setNextCursor(undefined);
          setComplete(false);
          void loadSessionList(scope, wsId, query, undefined, false, true);
          return;
        }
        if (!append) {
          setItems([]);
          setListScope(null);
        }
        setListError(e.message);
        setError(e.message);
      } finally {
        if (reqGen.current === gen) setLoading(false);
      }
    }

    async function loadTrash({ preserveError = false, cursor, query = trashTerm } = {}) {
      if (panelSignal.current?.aborted) return;
      const { gen, signal } = startRequest();
      setLoading(true);
      // preserveError: a reload triggered by a failed confirmPurge must show
      // the fresh (possibly `purging`) list without erasing its error.
      if (!preserveError) setError(null);
      if (!cursor) {
        setTrashCursor(undefined);
        setTrashUnreadableCount(0);
        if (query) setTrashItems([]);
      }
      try {
        const payload = query ? { term: query, ...(cursor ? { cursor } : {}) } : {};
        const res = await rpc('spig-archive.listTrash', payload, signal);
        if (reqGen.current !== gen) return;
        setTrashItems((prev) => (cursor ? [...prev, ...(res.items ?? [])] : (res.items ?? [])));
        setTrashCursor(res.nextCursor);
        const bad = Array.isArray(res.unreadable) ? res.unreadable.length : 0;
        setTrashUnreadableCount((prev) => (cursor ? prev + bad : bad));
      } catch (e) {
        if (reqGen.current !== gen || e.name === 'AbortError' || e.code === 'archive/cancelled') return;
        if (cursor && isStaleCursorError(e)) return void loadTrash({ preserveError, cursor: undefined, query });
        setError(e.message);
      } finally {
        if (reqGen.current === gen) setLoading(false);
      }
    }

    function navigate(nextTab, nextFolder = null) {
      if (tab === nextTab && folder === nextFolder && !folderTerm && !trashTerm) return;
      abortRef.current?.abort();
      reqGen.current += 1;
      idleAbortRef.current?.abort();
      idleReqGen.current += 1;
      setLoading(false);
      setNotice(null);
      setError(null);
      setListError(null);
      setListScope(null);
      setUnreadableCount(0);
      setIdlePreviewData(null);
      setIdleLoading(false);
      closePreview();
      setConfirmingTrashAll(false);
      setConfirmingBatchPurge(null);
      setSelectedIds(new Set());
      setSelectedTrashIds(new Set());
      setFolderInput('');
      setFolderTerm('');
      setFolderCursor(undefined);
      setFolderItems([]);
      setFolderUnreadableCount(0);
      setTrashInput('');
      setTrashTerm('');
      setTrashCursor(undefined);
      setTrashUnreadableCount(0);
      setFolder(nextFolder);
      setTab(nextTab);
    }

    async function loadFolders(cursor, query = folderTerm) {
      if (panelSignal.current?.aborted) return;
      const { gen, signal } = startRequest();
      setLoading(true);
      setError(null);
      if (!cursor) {
        setFolderItems([]);
        setFolderCursor(undefined);
        setFolderUnreadableCount(0);
      }
      try {
        if (folder) {
          const [res, listRes] = await Promise.all([
            folderRpc('spig-archive.listSafe', { folderId: folder.id, ...(query ? { term: query, cursor } : {}) }, signal),
            !cursor && !query ? folderRpc('spig-archive.listFolders', {}, signal).catch(() => null) : Promise.resolve(null),
          ]);
          if (reqGen.current !== gen) return;
          if (Array.isArray(listRes?.folders)) setFolders(listRes.folders);
          setFolderItems(prev => cursor ? [...prev, ...(res.items ?? [])] : (res.items ?? []));
          setFolderCursor(res.nextCursor);
          const bad = Array.isArray(res.unreadable) ? res.unreadable.length : 0;
          setFolderUnreadableCount(prev => cursor ? prev + bad : bad);
        } else if (query) {
          const res = await folderRpc('spig-archive.listSafe', { folderId: ALL_FOLDERS, term: query, ...(cursor ? { cursor } : {}) }, signal);
          if (reqGen.current !== gen) return;
          setFolderItems(prev => cursor ? [...prev, ...(res.items ?? [])] : (res.items ?? []));
          setFolderCursor(res.nextCursor);
          const bad = Array.isArray(res.unreadable) ? res.unreadable.length : 0;
          setFolderUnreadableCount(prev => cursor ? prev + bad : bad);
        } else {
          const res = await folderRpc('spig-archive.listFolders', {}, signal);
          if (reqGen.current !== gen) return;
          setFolders(res.folders ?? []);
        }
      } catch (e) {
        if (reqGen.current !== gen || e.name === 'AbortError' || e.code === 'archive/cancelled') return;
        if (cursor && isStaleCursorError(e)) return void loadFolders(undefined, query);
        setError(e.message);
      } finally {
        if (reqGen.current === gen) setLoading(false);
      }
    }

    const reloadTab = () => {
      if (tab === 'archived') void loadSessionList('archived', projectId, activeTerm);
      else if (tab === 'unarchived') void loadSessionList('unarchived', projectId, '');
      else if (tab === 'folders') void loadFolders();
      else if (tab === 'trash') void loadTrash();
    };

    useEffect(() => {
      const boot = new AbortController();
      panelSignal.current = boot.signal;
      void loadBoot(boot.signal);
      void loadProjects();
      const onSync = (val) => setSidebarEntry(val);
      sidebarListeners.add(onSync);
      return () => {
        boot.abort();
        sidebarListeners.delete(onSync);
        reqGen.current += 1;
        abortRef.current?.abort();
        idleReqGen.current += 1;
        idleAbortRef.current?.abort();
        deleteCheckGen.current += 1;
        if (!injectedNav && navRef.current !== componentNavigator) navRef.current?.dispose?.();
      };
    }, []);

    useEffect(() => { reloadTab(); }, [tab, folder, projectId, activeTerm, favoritesOnly, dateFrom, dateTo, sort]);

    // A filter/project change invalidates the scope a dangling Move-all
    // confirmation or preview was opened against (BUG-06).
    useEffect(() => {
      setConfirmingTrashAll(false);
      closePreview();
    }, [favoritesOnly, dateFrom, dateTo, sort, projectId, activeTerm]);

    // Changing project, threshold days, or tab invalidates any idle preview
    // and cancels in-flight idleRequests so late replies cannot land under B (BUG-05).
    useEffect(() => {
      idleReqGen.current += 1;
      idleAbortRef.current?.abort();
      setIdleLoading(false);
      setIdlePreviewData(null);
    }, [projectId, idleDays, tab]);

    // Reconcile selection whenever the rendered list changes so filtered-out
    // rows cannot remain invisibly selected (BUG-09).
    useEffect(() => {
      const visible = new Set(items.map((it) => it.sessionId));
      setSelectedIds((prev) => {
        let changed = false;
        for (const id of prev) { if (!visible.has(id)) { changed = true; break; } }
        if (!changed) return prev;
        const next = new Set();
        for (const id of prev) { if (visible.has(id)) next.add(id); }
        return next;
      });
    }, [items]);

    useEffect(() => {
      const visible = new Set(trashItems.map((it) => it.entryId));
      setSelectedTrashIds((prev) => {
        let changed = false;
        for (const id of prev) { if (!visible.has(id)) { changed = true; break; } }
        if (!changed) return prev;
        const next = new Set();
        for (const id of prev) { if (visible.has(id)) next.add(id); }
        return next;
      });
    }, [trashItems]);

    useEffect(() => {
      if (!confirming && !confirmingTrashAll && !confirmingBatchPurge && !previewData) return;
      const onKey = (e) => {
        if (e.key === 'Escape') { setConfirming(null); setConfirmingTrashAll(false); setConfirmingBatchPurge(null); closePreview(); }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [confirming, confirmingTrashAll, confirmingBatchPurge, previewData]);

    function toggleSelect(sessionId) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(sessionId)) next.delete(sessionId);
        else next.add(sessionId);
        return next;
      });
    }

    function toggleTrashSelect(entryId) {
      setSelectedTrashIds((prev) => {
        const next = new Set(prev);
        if (next.has(entryId)) next.delete(entryId);
        else next.add(entryId);
        return next;
      });
    }

    async function handleToggleSidebar(next) {
      const revision = ++sidebarRevision;
      writingSidebar = true;
      setError(null);
      notifySidebarEntry(next);
      // Serialize writes across both panels; only the latest intent owns the UI.
      const write = (sidebarWrites.pending ?? Promise.resolve()).then(() => rpc('spig-archive.updateSettings', { sidebarEntry: next }));
      const pending = write.then(() => {}, () => {});
      sidebarWrites.pending = pending;
      pending.then(() => { if (sidebarWrites.pending === pending) sidebarWrites.pending = null; });
      try {
        const res = await write;
        if (typeof res?.settings?.sidebarEntry !== 'boolean') throw new Error('Invalid Host response');
        confirmedSidebar = res.settings.sidebarEntry;
      } catch (e) {
        if (revision === sidebarRevision) setError(e.message);
      } finally {
        if (revision === sidebarRevision) {
          writingSidebar = false;
          sidebarRevision++;
          if (typeof confirmedSidebar === 'boolean') notifySidebarEntry(confirmedSidebar);
          else refreshSidebar(rpc, panelSignal.current);
        }
      }
    }

    async function handleToggleFavorite(item) {
      const nextFav = !item.favorite;
      setError(null);
      setBusyRow({ id: item.sessionId, action: 'favorite' });
      try {
        await rpc('spig-archive.setFavorite', { sessionId: item.sessionId, favorite: nextFav });
        setItems((prev) => prev
          .map((it) => (it.sessionId === item.sessionId ? { ...it, favorite: nextFav } : it))
          .filter((it) => !favoritesOnly || it.favorite));
        if (favoritesOnly && !nextFav) {
          setSelectedIds((prev) => {
            if (!prev.has(item.sessionId)) return prev;
            const next = new Set(prev);
            next.delete(item.sessionId);
            return next;
          });
        }
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    function closePreview() {
      previewGen.current++;
      setPreviewData(null);
    }

    async function handlePreview(item) {
      const gen = ++previewGen.current;
      const query = tab === 'folders' ? folderTerm : tab === 'trash' ? trashTerm : activeTerm;
      setError(null);
      setPreviewLoading(true);
      setPreviewData({ sessionId: item.sessionId, title: item.title || t('untitled'), messages: [] });
      try {
        const res = await rpc('spig-archive.preview', { sessionId: item.sessionId, term: query });
        if (gen === previewGen.current) setPreviewData({ ...res, title: item.title || t('untitled'), term: query });
      } catch (e) {
        if (gen !== previewGen.current) return;
        setPreviewData(null);
        setError(e.message);
      } finally {
        if (gen === previewGen.current) setPreviewLoading(false);
      }
    }

    async function handleCopyId(sessionId) {
      try {
        await globalThis.navigator?.clipboard?.writeText(sessionId);
        setNotice({ text: t('copiedId') });
      } catch (e) {
        setError(e?.message ?? 'Clipboard unavailable');
      }
    }

    async function handleOpenFolder() {
      if (!projectId || projectId === ALL_PROJECTS) return;
      setError(null);
      try {
        const result = await rpc('spig-archive.openWorkspaceFolder', { workspaceId: projectId });
        if (result?.opened) setNotice({ text: t('folderOpened') });
        else setNotice({ text: t(result?.requested ? 'folderRequested' : 'folderUnavailable'), path: result?.path });
      } catch (e) { setError(e.message); }
    }

    async function handleArchiveOne(item) {
      if (!scopeMatches || listError || (projectId !== ALL_PROJECTS && item.workspaceId && item.workspaceId !== projectId)) {
        setError(t('scopeMismatch'));
        return;
      }
      setError(null);
      setBusyRow({ id: item.sessionId, action: 'archive' });
      try {
        await rpc('spig-archive.archive', {
          sessionId: item.sessionId,
          ...(projectId !== ALL_PROJECTS ? { workspaceId: projectId } : {}),
        });
        invalidatePendingList();
        setItems((prev) => prev.filter((it) => it.sessionId !== item.sessionId));
        setSelectedIds((prev) => { const n = new Set(prev); n.delete(item.sessionId); return n; });
        setNotice({ text: t('archivedNote'), undoArchiveIds: [item.sessionId] });
        void loadProjects();
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    async function archiveBatch(sessionIds, extraPayload = {}) {
      if (sessionIds.length === 0) return;
      setError(null);
      setBatchProgress({ done: 0, total: sessionIds.length });
      const succeeded = [];
      let done = 0;
      try {
        for (const sid of sessionIds) {
          try {
            await rpc('spig-archive.archive', { sessionId: sid, ...extraPayload });
            succeeded.push(sid);
            invalidatePendingList();
            setItems((prev) => prev.filter((it) => it.sessionId !== sid));
            setSelectedIds((prev) => { const n = new Set(prev); n.delete(sid); return n; });
          } catch (e) {
            setError(e.message);
          }
          done += 1;
          setBatchProgress({ done, total: sessionIds.length });
        }
        if (succeeded.length > 0) {
          setNotice({ text: t('archivedBatchNote', { count: succeeded.length }), undoArchiveIds: succeeded });
          void loadProjects();
        }
      } finally {
        setBatchProgress(null);
      }
    }

    async function handleUndoArchiveBatch(ids) {
      if (!ids?.length) return;
      setError(null);
      setBatchProgress({ done: 0, total: ids.length });
      let done = 0;
      try {
        for (const sid of ids) {
          await rpc('spig-archive.unarchive', { sessionId: sid });
          done += 1;
          setBatchProgress({ done, total: ids.length });
        }
        setNotice({ text: t('unarchivedNote') });
        void loadProjects();
        reloadTab();
      } catch (e) { setError(e.message); } finally { setBatchProgress(null); }
    }

    async function handlePreviewIdle() {
      const days = parseIdleDays(idleDays);
      if (days === null) {
        setIdlePreviewData(null);
        setError(t('idleInvalidDays'));
        return;
      }
      if (panelSignal.current?.aborted) return;
      idleAbortRef.current?.abort();
      const ac = new AbortController();
      idleAbortRef.current = ac;
      const gen = ++idleReqGen.current;
      const requestedProject = projectId;
      const currentSessionId = getCurrentSessionId();
      setError(null);
      setIdlePreviewData(null);
      setIdleLoading(true);
      try {
        const payload = {
          workspaceId: requestedProject,
          days,
          ...(currentSessionId ? { currentSessionId } : {}),
        };
        const res = await rpc('spig-archive.idleCandidates', payload, ac.signal);
        if (idleReqGen.current !== gen || panelSignal.current?.aborted) return;
        setIdlePreviewData({ ...res, workspaceId: requestedProject, days });
      } catch (e) {
        if (idleReqGen.current !== gen || e.name === 'AbortError' || e.code === 'archive/cancelled') return;
        setError(e.message);
      } finally {
        if (idleReqGen.current === gen) setIdleLoading(false);
      }
    }

    async function handleConfirmIdleArchive() {
      const currentDays = parseIdleDays(idleDays);
      if (!idlePreviewData || idlePreviewData.workspaceId !== projectId || idlePreviewData.days !== currentDays) {
        setIdlePreviewData(null);
        setError(t('idleScopeChanged'));
        return;
      }
      const snapshot = idlePreviewData;
      const ids = (snapshot.items ?? []).map((it) => it.sessionId);
      setIdlePreviewData(null);
      const currentSessionId = getCurrentSessionId();
      await archiveBatch(ids, {
        workspaceId: snapshot.workspaceId,
        idleOnly: true,
        days: snapshot.days,
        ...(currentSessionId ? { currentSessionId } : {}),
      });
    }

    async function handleMoveSession(item, targetWorkspaceId) {
      if (!targetWorkspaceId || targetWorkspaceId === item.workspaceId) return;
      setMovingSessionId(null);
      setError(null);
      setBusyRow({ id: item.sessionId, action: 'move' });
      try {
        const res = await rpc('spig-archive.moveSession', { sessionId: item.sessionId, targetWorkspaceId });
        setNotice({
          text: t(res.backupRetained ? 'movedWithBackup' : 'movedWorkspace', { workspace: res.toWorkspaceTitle || targetWorkspaceId }),
          path: res.backupRetained,
        });
        void loadProjects();
        reloadTab();
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    async function handleTrash(item) {
      if (!scopeMatches || listError || (projectId !== ALL_PROJECTS && item.workspaceId && item.workspaceId !== projectId)) {
        setError(t('scopeMismatch'));
        return;
      }
      setError(null);
      setBusyRow({ id: item.sessionId, action: 'trash' });
      try {
        const entry = await rpc('spig-archive.trash', { sessionId: item.sessionId, workspaceId: item.workspaceId || projectId });
        invalidatePendingList();
        updateSidebarTrash?.([item.sessionId], true);
        setItems((prev) => prev.filter((it) => it.sessionId !== item.sessionId));
        setSelectedIds((prev) => { const n = new Set(prev); n.delete(item.sessionId); return n; });
        setNotice({ text: t('movedToTrash'), undoEntry: entry });
        void loadProjects();
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    function closeFolderDialog() {
      pickerGen.current++;
      deleteCheckGen.current++;
      setFolderDialog(null);
      setDialogError(null);
      setDraft('');
      setDraftParentId('');
      setChoosing(false);
      setPickerExpanded(new Set());
    }

    async function openDeleteFolderDialog() {
      if (!folder) return;
      const gen = ++deleteCheckGen.current;
      if (folders.some((f) => f.parentId === folder.id)) {
        setFolderDialog({ deleting: true, checkingDelete: false, deleteCount: 0, hasSubfolders: true, deleteCheckError: null });
        return;
      }
      if (!folderTerm && !error) {
        setFolderDialog({ deleting: true, checkingDelete: false, deleteCount: folderItems.length, hasSubfolders: false, deleteCheckError: null });
        return;
      }
      setFolderDialog({ deleting: true, checkingDelete: true, deleteCount: null, hasSubfolders: false, deleteCheckError: null });
      try {
        const res = await folderRpc('spig-archive.listSafe', { folderId: folder.id }, panelSignal.current);
        if (deleteCheckGen.current !== gen || panelSignal.current?.aborted) return;
        setFolderDialog({ deleting: true, checkingDelete: false, deleteCount: (res?.items ?? []).length, hasSubfolders: false, deleteCheckError: null });
      } catch (e) {
        if (deleteCheckGen.current !== gen || panelSignal.current?.aborted || e.name === 'AbortError') return;
        setFolderDialog({ deleting: true, checkingDelete: false, deleteCount: null, hasSubfolders: false, deleteCheckError: e.message });
      }
    }

    async function chooseDestination(rows) {
      const gen = ++pickerGen.current;
      const signal = panelSignal.current;
      setFolderDialog({ rows });
      setPickerExpanded(new Set());
      setChoosing(true);
      setDialogError(null);
      try {
        const res = await folderRpc('spig-archive.listFolders', {}, signal);
        if (gen !== pickerGen.current || signal?.aborted) return;
        setFolders(res.folders ?? []);
      } catch (e) {
        if (gen === pickerGen.current && !signal?.aborted) {
          setFolders([]);
          setDialogError(e.message);
        }
      } finally { if (gen === pickerGen.current) setChoosing(false); }
    }

    async function fileSessions(destination) {
      const rows = folderDialog.rows;
      const fromArchive = rows.some((r) => r.entryId === undefined);
      if (fromArchive && (!scopeMatches || listError || (projectId !== ALL_PROJECTS && rows.some((r) => r.workspaceId && r.workspaceId !== projectId)))) {
        throw new Error(t('scopeMismatch'));
      }
      const targets = rows.map(({ sessionId, workspaceId, entryId, revision }) => entryId
        ? { sessionId, entryId, revision } : { sessionId, workspaceId: workspaceId || projectId });
      await folderRpc('spig-archive.moveToFolder', { folderId: destination.id, items: targets });
      invalidatePendingList();
      const moved = new Set(rows.map(row => row.sessionId));
      updateSidebarTrash?.(moved, true);
      setItems(prev => prev.filter(it => !moved.has(it.sessionId)));
      setSelectedIds(prev => new Set([...prev].filter(id => !moved.has(id))));
      setFolderItems(prev => prev.filter(it => !moved.has(it.sessionId)));
      setFolders(prev => prev.map((f) => {
        let delta = f.id === destination.id ? rows.length : 0;
        for (const r of rows) { if (r.folderId && r.folderId === f.id) delta -= 1; }
        return delta ? { ...f, count: Math.max(0, (f.count ?? 0) + delta) } : f;
      }));
      closePreview();
      setError(null);
      setNotice({ text: t('movedToFolder', { name: destination.name }), destination });
      void loadProjects();
    }

    async function changeFolder(action) {
      if (busy) return;
      setBusyRow({ action });
      setDialogError(null);
      try {
        const updated = await folderRpc('spig-archive.updateFolder', {
          action, folderId: folder.id, previous: folder.name,
          ...(action === 'rename' ? { name: draft.trim() } : {}),
        });
        closeFolderDialog();
        if (action === 'delete') {
          const parentFolder = folder.parentId ? (folders.find((f) => f.id === folder.parentId) ?? null) : null;
          setFolders((prev) => prev.filter((f) => f.id !== folder.id));
          navigate('folders', parentFolder);
        } else {
          setFolders((prev) => prev.map((f) => (f.id === updated.id ? { ...f, ...updated } : f)));
          setFolder(updated);
        }
        setNotice({ text: t(action === 'delete' ? 'folderDeleted' : 'folderRenamed') });
      } catch (e) {
        const notEmptyMsg = e.message?.toLowerCase?.().includes('subfolder') ? t('folderHasSubfolders') : t('notEmpty');
        setDialogError(e.code === 'archive/folder-not-empty' ? notEmptyMsg : e.code === 'archive/duplicate-folder' ? t('duplicateFolder') : e.message);
      } finally { setBusyRow(null); }
    }

    async function saveFolder(destination) {
      if (busy) return;
      setBusyRow({ action: 'filing' });
      setDialogError(null);
      try {
        if (!destination) {
          const parentId = draftParentId || undefined;
          destination = await folderRpc('spig-archive.createFolder', {
            name: draft.trim(),
            ...(parentId ? { parentId } : {}),
          });
          setFolders(prev => [...prev, { ...destination, count: 0 }]);
          setDraft('');
          setDraftParentId('');
          setFolderDialog(prev => ({ ...prev, creating: false }));
        }
        if (folderDialog.rows) await fileSessions(destination);
        else setNotice({ text: t('folderCreated'), destination });
        closeFolderDialog();
      } catch (e) {
        setDialogError(e.code === 'archive/duplicate-folder' ? t('duplicateFolder') : e.message);
      } finally { setBusyRow(null); }
    }

    async function leaveFolder(entry, method, message) {
      setError(null);
      setBusyRow({ id: entry.entryId, action: method });
      try {
        await folderRpc(method, { entryId: entry.entryId, revision: entry.revision });
        invalidatePendingList();
        updateSidebarTrash?.([entry.sessionId], method === 'spig-archive.folderToTrash');
        setFolderItems(prev => prev.filter(it => it.entryId !== entry.entryId));
        if (entry.folderId) {
          setFolders(prev => prev.map((f) => (f.id === entry.folderId ? { ...f, count: Math.max(0, (f.count ?? 0) - 1) } : f)));
        }
        closePreview();
        setNotice({ text: t(message) });
        void loadProjects();
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    async function saveDescription(entry) {
      if (busy) return;
      setBusyRow({ id: entry.entryId, action: 'description' });
      setDialogError(null);
      try {
        await folderRpc('spig-archive.setDescription', {
          sessionId: entry.sessionId, entryId: entry.entryId, revision: entry.revision,
          previous: entry.description ?? '', description: draft,
        });
        setFolderItems(prev => prev.map(it => it.entryId === entry.entryId ? { ...it, description: draft } : it));
        if (folderTerm) void loadFolders();
        setNotice({ text: t('descriptionSaved') });
        closeFolderDialog();
      } catch (e) { setDialogError(e.message); } finally { setBusyRow(null); }
    }

    function openRenameSessionDialog(target) {
      setDraft(target?.title ?? '');
      setDialogError(null);
      setFolderDialog({ renameSession: target });
    }

    async function saveSessionTitle(target) {
      const nextTitle = draft.trim();
      if (busy || !nextTitle) return;
      setBusyRow({ id: target.sessionId, action: 'rename' });
      setDialogError(null);
      try {
        const res = await rpc('spig-archive.renameSession', { sessionId: target.sessionId, title: nextTitle });
        if (panelSignal.current?.aborted) return;
        const accepted = typeof res?.title === 'string' && res.title.length > 0 ? res.title : nextTitle;
        setItems((prev) => {
          const updated = prev.map((it) => (it.sessionId === target.sessionId ? { ...it, title: accepted } : it));
          if (tab === 'archived' && sort === 'titleAsc') {
            return updated.slice().sort((a, b) => (a.title || '').localeCompare(b.title || '') || a.sessionId.localeCompare(b.sessionId));
          }
          return updated;
        });
        setFolderItems((prev) => prev.map((it) => (it.sessionId === target.sessionId ? { ...it, title: accepted } : it)));
        setPreviewData((prev) => (prev && prev.sessionId === target.sessionId ? { ...prev, title: accepted } : prev));
        if (tab === 'archived' && sort === 'titleAsc' && nextCursor) {
          void loadSessionList('archived', projectId, activeTerm);
        } else if (tab === 'folders' && folderTerm) {
          void loadFolders();
        }
        setNotice({ text: t('sessionRenamed') });
        closeFolderDialog();
      } catch (e) {
        if (panelSignal.current?.aborted) return;
        setDialogError(e?.status === 404 ? t('renameRestart') : e.message);
      } finally {
        if (!panelSignal.current?.aborted) setBusyRow(null);
      }
    }

    function searchFolder(query) {
      if (busy) return;
      setFolderTerm(query);
      setNotice(null);
      closePreview();
      void loadFolders(undefined, query);
    }

    function searchTrash(query) {
      if (busy) return;
      setTrashTerm(query);
      setSelectedTrashIds(new Set());
      setConfirmingBatchPurge(null);
      setNotice(null);
      closePreview();
      void loadTrash({ query });
    }

    async function trashBatch(targets) {
      if (targets.length === 0) return;
      if (!scopeMatches || listError || (projectId !== ALL_PROJECTS && targets.some((it) => it.workspaceId && it.workspaceId !== projectId))) {
        setError(t('scopeMismatch'));
        return;
      }
      setError(null);
      setBatchProgress({ done: 0, total: targets.length });
      let done = 0;
      try {
        for (const item of targets) {
          await rpc('spig-archive.trash', { sessionId: item.sessionId, workspaceId: item.workspaceId || projectId });
          done += 1;
          invalidatePendingList();
          setItems((prev) => prev.filter((it) => it.sessionId !== item.sessionId));
          setSelectedIds((prev) => { const n = new Set(prev); n.delete(item.sessionId); return n; });
          setBatchProgress({ done, total: targets.length });
        }
        setNotice({ text: t('movedAllToTrash', { count: done }) });
        void loadProjects();
      } catch (e) {
        setError(e.message);
      } finally {
        // Publish once, including the committed prefix if a later move failed.
        if (done) updateSidebarTrash?.(targets.slice(0, done).map(item => item.sessionId), true);
        setBatchProgress(null);
      }
    }

    async function handleTrashAll() {
      setConfirmingTrashAll(false);
      if (!projectId) return;
      // Defense in depth: abort if the scope drifted since the dialog opened
      // or the visible list does not match the current project/filters (BUG-06).
      if (error || listError || !scopeMatches || !trashAllScopeRef.current || trashAllScopeRef.current !== trashAllScopeSignature()) {
        setError(t('trashAllScopeChanged'));
        return;
      }
      setError(null);
      // No cursor: `items` is already the complete result for the current
      // scope (unfiltered, or the exact filtered set the confirmation named).
      if (!nextCursor) { await trashBatch(items); return; }
      setBatchProgress({ done: 0, total: items.length });
      const all = [...items];
      const seenIds = new Set(all.map((it) => it.sessionId));
      const seenCursors = new Set([nextCursor]);
      let cursor = nextCursor;
      try {
        // BUG10: replay the SAME query fingerprint as page 1 (sort/date/
        // favorites). Omitting `sort` made the server reject the cursor as
        // stale whenever the UI sort differs from its default.
        while (cursor) {
          const page = await rpc('spig-archive.listArchived', {
            workspaceId: projectId, limit: 200, cursor,
            ...(dateFrom ? { dateFrom } : {}),
            ...(dateTo ? { dateTo } : {}),
            ...(favoritesOnly ? { favoritesOnly: true } : {}),
            ...(sort ? { sort } : {}),
          });
          for (const item of page.items ?? []) {
            if (item?.sessionId && !seenIds.has(item.sessionId)) { seenIds.add(item.sessionId); all.push(item); }
          }
          cursor = page.nextCursor;
          if (cursor && seenCursors.has(cursor)) {
            throw Object.assign(new Error('Invalid or stale pagination cursor.'), { code: 'archive/bad-cursor' });
          }
          if (cursor) seenCursors.add(cursor);
        }
      } catch (e) {
        // Never trash a partially drained list under an "all" confirmation:
        // abort, invalidate the dead cursor, and restart pagination fresh.
        setBatchProgress(null);
        if (isStaleCursorError(e)) {
          setNextCursor(undefined);
          void loadSessionList('archived', projectId, activeTerm);
        }
        setError(e.message);
        return;
      }
      setBatchProgress(null);
      if (all.length === 0) return;
      await trashBatch(all);
    }

    async function handleRestore(entry) {
      // A `purging` entry is reserved for permanent deletion — restore is
      // unavailable until the deletion finishes or is retried (host refuses).
      if (entry?.state === 'purging') return;
      setError(null);
      setBusyRow({ id: entry.entryId, action: 'restore' });
      try {
        await rpc('spig-archive.restore', { entryId: entry.entryId, revision: entry.revision });
        invalidatePendingList();
        updateSidebarTrash?.([entry.sessionId], false);
        setTrashItems((prev) => prev.filter((it) => it.entryId !== entry.entryId));
        setNotice({ text: t('restoredNote') });
        void loadProjects();
        if (tab === 'archived') void loadSessionList('archived', projectId, activeTerm);
      } catch (e) { setError(e.message); } finally { setBusyRow(null); }
    }

    async function handleUnarchive(item, openAfter = false) {
      if (!scopeMatches || listError || (projectId !== ALL_PROJECTS && item.workspaceId && item.workspaceId !== projectId)) {
        setError(t('scopeMismatch'));
        return;
      }
      setError(null);
      setBusyRow({ id: item.sessionId, action: 'unarchive' });
      try {
        await rpc('spig-archive.unarchive', { sessionId: item.sessionId });
        invalidatePendingList();
        setItems((prev) => prev.filter((it) => it.sessionId !== item.sessionId));
        setSelectedIds((prev) => { const n = new Set(prev); n.delete(item.sessionId); return n; });
        setNotice({ text: t('unarchivedNote') });
        void loadProjects();
        if (openAfter && !panelSignal.current?.aborted) openConversation(item.sessionId, false);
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
        const res = await rpc('spig-archive.confirmPurge', { token });
        invalidatePendingList();
        setTrashItems((prev) => prev.filter((it) => it.entryId !== entryId));
        setNotice({ text: t(res?.physicallyDeleted ? 'purgedPhysicalNote' : 'purgedNote') });
        void loadProjects();
      } catch (e) {
        // The host may have durably reserved the entry (`purging`) before
        // failing: reload the Trash so the row reflects reality, while the
        // original error stays on screen.
        setError(e.message);
        void loadTrash({ preserveError: true });
      } finally { setBusyRow(null); }
    }

    function openBatchPurgeConfirm(mode, entries) {
      if (!entries || entries.length === 0 || busy || loading) return;
      setConfirming(null);
      setConfirmingBatchPurge({ mode, entries: [...entries] });
    }

    async function handleConfirmBatchPurge() {
      const plan = confirmingBatchPurge;
      if (!plan || plan.entries.length === 0) return;
      setConfirmingBatchPurge(null);
      setError(null);
      setBatchProgress({ done: 0, total: plan.entries.length });
      let done = 0;
      let anyPhysical = false;
      try {
        for (const entry of plan.entries) {
          if (panelSignal.current?.aborted) break;
          const prep = await rpc('spig-archive.preparePurge', { entryId: entry.entryId, revision: entry.revision });
          const res = await rpc('spig-archive.confirmPurge', { token: prep.token });
          done += 1;
          if (res?.physicallyDeleted) anyPhysical = true;
          invalidatePendingList();
          setTrashItems((prev) => prev.filter((it) => it.entryId !== entry.entryId));
          setSelectedTrashIds((prev) => {
            if (!prev.has(entry.entryId)) return prev;
            const next = new Set(prev);
            next.delete(entry.entryId);
            return next;
          });
          setBatchProgress({ done, total: plan.entries.length });
        }
        if (done > 0) {
          setNotice({ text: t(anyPhysical ? 'purgedManyPhysicalNote' : 'purgedManyNote', { count: done }) });
          void loadProjects();
        }
      } catch (e) {
        setError(e.message);
        if (done > 0) void loadProjects();
        void loadTrash({ preserveError: true });
      } finally {
        setBatchProgress(null);
      }
    }

    async function handleScanOrphans() {
      setError(null);
      setLoading(true);
      try { setOrphanDiag(await rpc('spig-archive.diagnoseOrphans')); }
      catch (e) { setError(e.message); }
      finally { setLoading(false); }
    }

    async function handleCleanOrphans() {
      if (!orphanDiag?.items?.length) return;
      setError(null);
      setLoading(true);
      try {
        const res = await rpc('spig-archive.cleanOrphans', { sessionIds: orphanDiag.items.map((i) => i.sessionId) });
        const ids = res.cleanedSessionIds ?? [];
        updateSidebarTrash?.(ids, true);
        setNotice({ text: t('movedAllToTrash', { count: ids.length }) });
        if (res.failures?.length) setError(t('partialCleanup'));
        void loadProjects();
        setOrphanDiag(await rpc('spig-archive.diagnoseOrphans'));
      } catch (e) { setError(e.message); } finally { setLoading(false); }
    }

    async function handleScanCaches() {
      setError(null);
      setCacheReport(null);
      setLoading(true);
      try { setCacheDiag(await rpc('spig-archive.diagnoseCaches')); }
      catch (e) { setError(e.message); }
      finally { setLoading(false); }
    }

    async function handleRebuildCaches(overrideItems = null) {
      const list = Array.isArray(overrideItems) ? overrideItems : (cacheDiag?.items ?? []);
      if (list.length === 0) return;
      const byId = new Map(list.map((it) => [it.sessionId, it]));
      setError(null);
      setBatchProgress({ done: 0, total: list.length });
      const rebuiltSessionIds = [];
      const missingSourceSessionIds = [];
      const skippedSessionIds = [];
      const failures = [];
      try {
        for (let i = 0; i < list.length; i += 20) {
          const chunk = list.slice(i, i + 20);
          const res = await rpc('spig-archive.rebuildCaches', { items: chunk });
          const missing = new Set(res?.missingSourceSessionIds ?? []);
          for (const id of res?.rebuiltSessionIds ?? []) rebuiltSessionIds.push(id);
          for (const id of missing) missingSourceSessionIds.push(id);
          for (const id of res?.skippedSessionIds ?? []) { if (!missing.has(id)) skippedSessionIds.push(id); }
          for (const f of res?.failures ?? []) {
            const orig = byId.get(f.sessionId);
            failures.push({ ...f, ...(orig?.identity ? { identity: orig.identity } : {}) });
          }
          setBatchProgress({ done: Math.min(i + chunk.length, list.length), total: list.length });
        }
        const report = { rebuiltSessionIds, skippedSessionIds, missingSourceSessionIds, failures };
        setCacheReport(report);
        const hasExtra = skippedSessionIds.length > 0 || missingSourceSessionIds.length > 0 || failures.length > 0;
        setNotice({
          text: hasExtra
            ? t('cacheSummary', {
              rebuilt: rebuiltSessionIds.length,
              skipped: skippedSessionIds.length,
              missing: missingSourceSessionIds.length,
              failed: failures.length,
            })
            : t('cacheRebuilt', { count: rebuiltSessionIds.length }),
        });
        if (failures.length > 0) setError(failures.map((f) => `${f.sessionId} (${f.stage || 'error'}): ${f.message}`).join('; '));
        try { setCacheDiag(await rpc('spig-archive.diagnoseCaches')); } catch {}
      } catch (e) { setError(e.message); } finally { setBatchProgress(null); }
    }

    const totalAllArchived = projects.reduce((sum, p) => sum + (p.archivedCount ?? 0), 0);
    const totalAllUnarchived = projects.reduce((sum, p) => sum + (p.unarchivedCount ?? 0), 0);
    const realWorkspaces = projects.filter((p) => !p.unassigned && p.path);
    const selectedProject = projects.find((p) => p.id === projectId);
    const busy = Boolean(busyRow) || Boolean(batchProgress);
    const visibleSelected = items.filter((it) => selectedIds.has(it.sessionId));
    const visibleTrashSelected = trashItems.filter((it) => selectedTrashIds.has(it.entryId));
    const trashAllFiltered = Boolean(favoritesOnly || dateFrom || dateTo);
    const currentProjectLabel = projectId === ALL_PROJECTS
      ? t('allProjects')
      : ((selectedProject?.unassigned ? t('unassigned') : selectedProject?.title) || t('unassigned'));

    const statusText = batchProgress
      ? (batchProgress.total > 0 ? t('removingProgress', batchProgress) : t('loadingSessions'))
      : (loading || idleLoading)
        ? ((tab === 'folders' ? folderTerm : tab === 'trash' ? trashTerm : activeTerm) ? t('searching') : t('loadingSessions'))
        : tab === 'archived'
          ? (activeTerm
            ? t(complete ? 'statusFound' : 'statusFoundPartial', { count: items.length })
            : t('statusListed', { count: items.length }))
          : tab === 'unarchived'
            ? t('statusUnarchived', { count: items.length })
            : tab === 'tools'
              ? ''
              : tab === 'folders'
                ? ''
                : trashTerm
                  ? `${t(trashCursor ? 'statusFoundPartial' : 'statusFound', { count: trashItems.length })} · “${trashTerm}”`
                  : `${trashItems.length}`;

    const showProjectBar = tab === 'archived' || tab === 'unarchived';

    const folderById = new Map(folders.map((f) => [f.id, f]));
    const childrenOf = (parentId = null) => folders.filter((f) => (f.parentId ?? null) === (parentId ?? null));
    const breadcrumbsOf = (target) => {
      if (!target) return [];
      const chain = [];
      const seen = new Set();
      let cur = folderById.get(target.id) ?? target;
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        chain.unshift(cur);
        cur = cur.parentId ? folderById.get(cur.parentId) : null;
      }
      return chain;
    };
    const pathLabelOf = (target) => breadcrumbsOf(target).map((f) => f.name).join(' / ');
    const subtreeStats = (rootId) => {
      const visited = new Set([rootId]);
      const queue = [rootId];
      let totalCount = 0;
      let directSubfolders = 0;
      while (queue.length > 0) {
        const id = queue.shift();
        const node = folderById.get(id);
        if (node) totalCount += node.count ?? 0;
        for (const child of folders) {
          if (child.parentId === id) {
            if (id === rootId) directSubfolders += 1;
            if (!visited.has(child.id)) {
              visited.add(child.id);
              queue.push(child.id);
            }
          }
        }
      }
      return { totalCount, directSubfolders };
    };
    const orderedFolderTree = () => {
      const out = [];
      const visited = new Set();
      const walk = (parentId, depth, prefix) => {
        for (const f of childrenOf(parentId)) {
          if (visited.has(f.id)) continue;
          visited.add(f.id);
          const path = prefix ? `${prefix} / ${f.name}` : f.name;
          out.push({ folder: f, depth, path });
          walk(f.id, depth + 1, path);
        }
      };
      walk(null, 0, '');
      for (const f of folders) {
        if (!visited.has(f.id)) out.push({ folder: f, depth: 0, path: f.name });
      }
      return out;
    };

    const countText = count => count === 1 ? t('oneSession') : t('sessionCount', { count });
    const subfolderCountText = count => count === 1 ? t('oneSubfolder') : t('subfolderCount', { count });
    const tileStatsText = (f) => {
      const { totalCount, directSubfolders } = subtreeStats(f.id);
      if (directSubfolders > 0) return `${countText(totalCount)} · ${subfolderCountText(directSubfolders)}`;
      return countText(f.count ?? 0);
    };
    const togglePickerFolder = (folderId) => {
      setPickerExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(folderId)) next.delete(folderId);
        else next.add(folderId);
        return next;
      });
    };
    const renderPickerTree = () => {
      const rows = folderDialog?.rows;
      const excludedFolderId = rows?.length && rows.every((r) => r.folderId && r.folderId === rows[0].folderId)
        ? rows[0].folderId
        : folder?.id;
      const visited = new Set();
      const buildNodes = (parentId, prefix) => {
        const nodes = [];
        for (const f of childrenOf(parentId)) {
          if (visited.has(f.id)) continue;
          visited.add(f.id);
          const path = prefix ? `${prefix} / ${f.name}` : f.name;
          const children = buildNodes(f.id, path);
          const excluded = f.id === excludedFolderId;
          if (excluded && children.length === 0) continue;
          nodes.push({ folder: f, path, excluded, children });
        }
        return nodes;
      };
      const roots = buildNodes(null, '');
      for (const f of folders) {
        if (visited.has(f.id)) continue;
        visited.add(f.id);
        const children = buildNodes(f.id, f.name);
        const excluded = f.id === excludedFolderId;
        if (excluded && children.length === 0) continue;
        roots.push({ folder: f, path: f.name, excluded, children });
      }
      if (roots.length === 0) {
        return h('span', { role: 'status', style: { color: secondary } }, t(folders.length ? 'noOtherFolders' : 'folderUnavailable'));
      }
      const renderNodes = (nodes, depth = 0) => {
        const levelHasBranches = nodes.some((n) => n.children.length > 0);
        return h('ul', {
          className: depth === 0 ? 'spig-archive-tree' : 'spig-archive-tree-children',
          'data-spig-archive-picker-tree': depth === 0 ? 'root' : undefined,
        },
        nodes.map(({ folder: f, path, excluded, children }) => {
          const hasChildren = children.length > 0;
          const expanded = hasChildren && pickerExpanded.has(f.id);
          const metaText = excluded
            ? `${t('currentFolder')} · ${subfolderCountText(children.length)}`
            : hasChildren
              ? `${countText(f.count ?? 0)} · ${subfolderCountText(children.length)}`
              : countText(f.count ?? 0);
          return h('li', { key: f.id, 'data-spig-archive-tree-depth': depth },
            h('div', { className: 'spig-archive-tree-row' },
              hasChildren
                ? h('button', {
                  type: 'button', className: 'spig-archive-tree-toggle', disabled: busy,
                  'data-spig-archive-tree-toggle': f.id,
                  'aria-expanded': expanded,
                  'aria-label': t(expanded ? 'collapseSubfolders' : 'expandSubfolders', { name: f.name }),
                  onClick: () => togglePickerFolder(f.id),
                }, chevronIcon(h, expanded))
                : levelHasBranches && h('span', { className: 'spig-archive-tree-spacer', 'aria-hidden': true }),
              excluded
                ? h('button', {
                  type: 'button', className: 'spig-archive-tree-item spig-archive-tree-item--current', disabled: busy,
                  'data-spig-archive-tree-branch': f.id, 'aria-expanded': expanded, title: path,
                  onClick: () => togglePickerFolder(f.id),
                }, folderIcon(h, 20),
                h('span', { style: { ...stack, gap: '2px', flex: 1 } },
                  h('strong', { style: { fontSize: '13px', overflowWrap: 'anywhere' } }, f.name),
                  h('span', { style: { fontSize: '11px', color: secondary } }, metaText),
                ))
                : h('button', {
                  type: 'button', className: 'spig-archive-tree-item', disabled: busy,
                  'data-spig-archive-folder': f.id, title: path,
                  onClick: () => void saveFolder(f),
                }, folderIcon(h, 20),
                h('span', { style: { ...stack, gap: '2px', flex: 1 } },
                  h('strong', { style: { fontSize: '13px', overflowWrap: 'anywhere' } }, f.name),
                  h('span', { style: { fontSize: '11px', color: secondary } }, metaText),
                )),
            ),
            expanded && renderNodes(children, depth + 1),
          );
        }));
      };
      return renderNodes(roots, 0);
    };
    const folderGrid = (listOverride = null) => {
      const visibleFolders = listOverride ?? childrenOf(null);
      return h('div', { className: 'spig-archive-grid' },
        visibleFolders.map(f =>
          h('button', {
            key: f.id, type: 'button', className: 'spig-archive-tile', disabled: busy,
            'data-spig-archive-folder': f.id, title: pathLabelOf(f) || f.name,
            onClick: () => navigate('folders', f),
          }, folderIcon(h),
          h('span', { style: { ...stack, gap: '4px' } },
            h('strong', { style: { fontSize: '14px', overflowWrap: 'anywhere' } }, f.name),
            h('span', { style: { fontSize: '12px', color: secondary } }, tileStatsText(f)),
          )),
        ),
      );
    };
    const newFolderButton = h('button', {
      type: 'button', 'data-spig-archive-action': 'new-folder', disabled: busy || loading || choosing || folderApiMissing,
      style: accentButton(busy || loading || choosing || folderApiMissing),
      onClick: () => { setDraft(''); setDraftParentId(''); setDialogError(null); setFolderDialog(prev => ({ ...prev, creating: true, parentId: '' })); },
    }, '+ ', t('newFolder'));
    const newSubfolderButton = folder && h('button', {
      type: 'button', 'data-spig-archive-action': 'new-subfolder', disabled: busy || loading || choosing || folderApiMissing,
      style: accentButton(busy || loading || choosing || folderApiMissing),
      onClick: () => { setDraft(''); setDraftParentId(folder.id); setDialogError(null); setFolderDialog({ creating: true, parentId: folder.id }); },
    }, '+ ', t('newSubfolder'));
    const moveButton = (rows, batch = false) => h('button', {
      type: 'button', 'data-spig-archive-action': batch ? 'move-selected' : 'move-to-folder',
      style: accentButton(busy || loading), disabled: busy || loading, onClick: () => void chooseDestination(rows),
    }, folderIcon(h, 16), batch ? t('moveMany', { count: rows.length }) : t('moveToFolder'));

    function renderFolderItemsList(showFolderBadge) {
      return h('ul', { style: { ...stack, listStyle: 'none', margin: 0, padding: 0 } },
        folderItems.map(entry => {
          const entryFolder = entry.folderId ? folderById.get(entry.folderId) : null;
          const entryFolderLabel = entry.folderPath || (entryFolder ? pathLabelOf(entryFolder) : entry.folderId);
          const badgeVisible = showFolderBadge && Boolean(entryFolderLabel) && (!folder || entry.folderId !== folder.id);
          return h('li', {
            key: entry.entryId, style: { ...stack, border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', padding: '12px', overflowWrap: 'anywhere' },
          },
            h('div', { style: { ...flow, justifyContent: 'space-between' } },
              h('strong', { style: { fontSize: '14px' } }, entry.title || t('untitled')),
              h('span', { style: { color: secondary, fontSize: '12px' } }, `${entry.projectTitle || t('unassigned')} · ${fmtDate(entry.savedAt)}`),
            ),
            badgeVisible && h('div', { style: flow },
              h('button', {
                type: 'button', 'data-spig-archive-action': 'open-result-folder', disabled: busy,
                style: { ...btnStyle(false, busy), display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '2px 8px', fontSize: '11px', color: secondary },
                onClick: () => navigate('folders', entryFolder ?? { id: entry.folderId, name: entryFolderLabel }),
              }, folderIcon(h, 13), entryFolderLabel),
            ),
            h('button', {
              type: 'button', 'data-spig-archive-action': 'description', disabled: busy || loading,
              onClick: () => { setDraft(entry.description ?? ''); setFolderDialog({ entry }); },
              style: { ...stack, alignItems: 'flex-start', gap: '4px', padding: '8px 10px', borderRadius: '7px', border: 0,
                color: 'inherit', background: 'var(--dsw-alias-bg-layer-2)', fontSize: '13px', cursor: 'pointer', textAlign: 'start' },
            },
              entry.description && h('span', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '9em', overflowY: 'auto', width: '100%' } }, renderHighlighted(h, entry.description, folderTerm)),
              h('span', { style: { color: brand, fontSize: '12px' } }, t(entry.description ? 'editDescription' : 'addDescription')),
            ),
            entry.snippet && h('span', { style: { fontSize: '12px', color: secondary } }, renderHighlighted(h, entry.snippet, folderTerm)),
            h('div', { style: flow },
              moveButton([entry]),
              h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => void handlePreview(entry) }, t('preview')),
              h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => openConversation(entry.sessionId, true) }, t('openArchived')),
              caps.canRenameSession !== false && h('button', {
                type: 'button', 'data-spig-archive-action': 'rename-session', style: btnStyle(false, busy), disabled: busy,
                onClick: () => openRenameSessionDialog(entry),
              }, t('renameSession')),
              h('details', { className: 'spig-archive-more' },
                h('summary', { style: { ...btnStyle(), color: secondary } }, t('moreActions')),
                h('div', { style: { ...flow, paddingTop: '8px' } },
                  h('button', { type: 'button', 'data-spig-archive-action': 'safe-to-archive', style: btnStyle(false, busy || loading), disabled: busy || loading, onClick: () => void leaveFolder(entry, 'spig-archive.safeToArchive', 'movedToArchive') }, t('moveToArchive')),
                  h('button', { type: 'button', 'data-spig-archive-action': 'safe-unarchive', style: btnStyle(false, busy || loading), disabled: busy || loading, onClick: () => void leaveFolder(entry, 'spig-archive.safeUnarchive', 'unarchivedNote') }, t('unarchive')),
                  h('button', { type: 'button', 'data-spig-archive-action': 'folder-to-trash', style: { ...btnStyle(true, busy || loading), marginLeft: 'auto' }, disabled: busy || loading, onClick: () => void leaveFolder(entry, 'spig-archive.folderToTrash', 'folderTrash') }, t('moveToTrash')),
                ),
              ),
            ),
          );
        }),
      );
    }

    function renderFolders() {
      if (!folder) {
        const rootFolders = childrenOf(null);
        return h('div', { style: stack },
          h('div', { style: { ...flow, justifyContent: 'space-between' } },
            h('div', { style: flow },
              h('strong', { style: { fontSize: '14px' } }, t('folders')),
              folderTerm && !loading && h('span', { role: 'status', style: { fontSize: '12px', color: secondary, overflowWrap: 'anywhere' } },
                `${t(folderCursor ? 'statusFoundPartial' : 'statusFound', { count: folderItems.length })} · “${folderTerm}”`),
            ),
            newFolderButton,
          ),
          !folderApiMissing && h('form', {
            'data-spig-archive-form': 'folder-search', style: flow,
            onSubmit: e => { e.preventDefault(); searchFolder(folderInput.trim()); },
          },
            h('input', {
              'data-spig-archive-input': 'folder-search', type: 'search', value: folderInput,
              placeholder: t('allFoldersSearch'), 'aria-label': t('allFoldersSearch'), disabled: busy,
              style: { ...inputStyle, minWidth: 0, flex: '1 1 230px', padding: '8px 10px', fontSize: '13px' },
              onChange: e => { setFolderInput(e.target.value); if (!e.target.value && folderTerm) searchFolder(''); },
            }),
            h('button', { type: 'submit', disabled: busy, style: accentButton(busy) }, t('searchButton')),
            folderTerm && h('button', { type: 'button', disabled: busy, style: btnStyle(false, busy), onClick: () => { setFolderInput(''); searchFolder(''); } }, t('clearSearch')),
          ),
          folderTerm
            ? h('div', { style: stack },
              folderUnreadableCount > 0 && h('span', { role: 'status', style: { fontSize: '12px', color: 'var(--dsw-alias-state-warning-secondary, #b45309)' } }, t('searchUnreadable', { count: folderUnreadableCount })),
              !folderItems.length && !loading && !error && folderCursor && h('span', { role: 'status', style: { fontSize: '13px', color: secondary } }, t('noMatchesYet')),
              !folderItems.length && !loading && !error && !folderCursor && h('span', { role: 'status', style: { fontSize: '13px', color: secondary } }, t('allFoldersNoMatches')),
              folderItems.length > 0 && renderFolderItemsList(true),
              folderCursor && h('button', { type: 'button', 'data-spig-archive-action': 'continue-folder-search', disabled: busy || loading, style: btnStyle(false, busy || loading), onClick: () => void loadFolders(folderCursor) }, t('folderMore')),
            )
            : h('div', { style: stack },
              !loading && !error && !rootFolders.length && h('span', { role: 'status' }, t(folderApiMissing ? 'folderRestart' : 'folderUnavailable')),
              folderGrid(rootFolders),
            ),
        );
      }
      const directSubfolders = childrenOf(folder.id);
      const chain = breadcrumbsOf(folder);
      const ancestors = chain.slice(0, -1);
      const searchPlaceholder = directSubfolders.length > 0 ? t('folderSubtreeSearch') : t('folderSearch');
      return h('div', { style: stack },
        h('div', { style: flow },
          h('button', { type: 'button', 'data-spig-archive-action': 'all-folders', style: btnStyle(false, busy), disabled: busy, onClick: () => navigate('folders') }, '← ', t('folders')),
          ancestors.map((anc) => h('span', { key: anc.id, style: flow },
            h('span', { style: { color: secondary, fontSize: '12px' } }, '/'),
            h('button', {
              type: 'button', 'data-spig-archive-breadcrumb': anc.id, style: btnStyle(false, busy), disabled: busy,
              onClick: () => navigate('folders', anc),
            }, anc.name),
          )),
          ancestors.length > 0 && h('span', { style: { color: secondary, fontSize: '12px' } }, '/'),
          folderIcon(h, 22), h('strong', { style: { fontSize: '15px', overflowWrap: 'anywhere' } }, folder.name),
          !loading && h('span', { role: 'status', style: { fontSize: '12px', color: secondary, overflowWrap: 'anywhere' } }, folderTerm
            ? `${t(folderCursor ? 'statusFoundPartial' : 'statusFound', { count: folderItems.length })} · “${folderTerm}”` : countText(folderItems.length)),
        ),
        h('div', { style: flow },
          newSubfolderButton,
          h('button', { type: 'button', 'data-spig-archive-action': 'rename-folder', style: btnStyle(false, busy), disabled: busy,
            onClick: () => { setDraft(folder.name); setFolderDialog({ renaming: true }); } }, t('renameFolder')),
          h('button', { type: 'button', 'data-spig-archive-action': 'delete-folder', style: btnStyle(true, busy || loading), disabled: busy || loading,
            onClick: () => void openDeleteFolderDialog() }, t('deleteFolder')),
        ),
        h('form', {
          'data-spig-archive-form': 'folder-search', style: flow,
          onSubmit: e => { e.preventDefault(); searchFolder(folderInput.trim()); },
        },
          h('input', {
            'data-spig-archive-input': 'folder-search', type: 'search', value: folderInput,
            placeholder: searchPlaceholder, 'aria-label': searchPlaceholder, disabled: busy,
            style: { ...inputStyle, minWidth: 0, flex: '1 1 230px', padding: '8px 10px', fontSize: '13px' },
            onChange: e => { setFolderInput(e.target.value); if (!e.target.value && folderTerm) searchFolder(''); },
          }),
          h('button', { type: 'submit', disabled: busy, style: accentButton(busy) }, t('searchButton')),
          folderTerm && h('button', { type: 'button', disabled: busy, style: btnStyle(false, busy), onClick: () => { setFolderInput(''); searchFolder(''); } }, t('clearSearch')),
        ),
        !folderTerm && directSubfolders.length > 0 && h('div', { style: stack },
          h('span', { style: { fontSize: '12px', fontWeight: 600, color: secondary } }, t('subfolders')),
          folderGrid(directSubfolders),
        ),
        folderUnreadableCount > 0 && h('span', { role: 'status', style: { fontSize: '12px', color: 'var(--dsw-alias-state-warning-secondary, #b45309)' } }, t('searchUnreadable', { count: folderUnreadableCount })),
        !folderItems.length && !loading && !error && folderTerm && folderCursor && h('span', { role: 'status', style: { fontSize: '13px', color: secondary } }, t('noMatchesYet')),
        !folderItems.length && !loading && !error && !folderCursor && (folderTerm
          ? h('span', { role: 'status', style: { fontSize: '13px', color: secondary } }, t('folderNoMatches'))
          : directSubfolders.length === 0 && h('div', { style: { ...stack, padding: '28px 12px', alignItems: 'center', textAlign: 'center', fontSize: '13px' } },
          folderIcon(h, 40), h('strong', null, t('emptyFolder')),
          h('span', { style: { color: secondary } }, t('fileHint')),
          h('button', { type: 'button', style: accentButton(busy), disabled: busy, onClick: () => navigate('archived') }, t('backToArchive')),
        )),
        folderItems.length > 0 && renderFolderItemsList(Boolean(folderTerm)),
        folderCursor && h('button', { type: 'button', 'data-spig-archive-action': 'continue-folder-search', disabled: busy || loading, style: btnStyle(false, busy || loading), onClick: () => void loadFolders(folderCursor) }, t('folderMore')),
      );
    }

    function renderFolderDialog() {
      const { creating, rows, entry, renaming, renameSession, deleting, checkingDelete, deleteCount, hasSubfolders, deleteCheckError } = folderDialog;
      const isSubfolderCreate = creating && Boolean(draftParentId);
      const heading = t(deleting ? 'deleteFolder' : renaming ? 'renameFolder' : renameSession ? 'renameSessionTitle' : entry ? 'description' : isSubfolderCreate ? 'newSubfolder' : creating ? 'newFolder' : 'chooseFolder');
      const parentOptions = creating ? orderedFolderTree() : [];
      return h('dialog', {
        className: 'spig-archive-dialog', 'aria-label': heading,
        ref: node => { if (node && !node.open) node.showModal(); },
        onCancel: event => { event.preventDefault(); if (!busy) closeFolderDialog(); },
        onKeyDown: e => { if (e.key === 'Escape') e.stopPropagation(); },
      }, h('div', { style: { ...stack, gap: '14px' } },
        h('div', { style: { ...flow, justifyContent: 'space-between' } },
          h('strong', { style: { fontSize: '15px' } }, heading),
          rows && !creating && newFolderButton,
        ),
        rows && h('span', { style: { color: secondary } }, rows.length === 1 ? rows[0].title || t('untitled') : countText(rows.length)),
        deleting ? (checkingDelete
          ? h('span', { role: 'status' }, t('loadingSessions'))
          : deleteCheckError
            ? h('div', { style: stack },
              h('span', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)' } }, `${t('folderDeleteCheckFailed')} (${deleteCheckError})`),
              h('button', { type: 'button', 'data-spig-archive-action': 'retry-delete-check', style: btnStyle(false, busy), disabled: busy, onClick: () => void openDeleteFolderDialog() }, t('retryCheck')),
            )
            : hasSubfolders
              ? h('span', null, t('folderHasSubfolders'))
              : deleteCount > 0
                ? h('span', null, t('notEmpty'))
                : h('div', { style: stack },
                  h('span', null, t('confirmFolder', { name: folder.name })),
                  h('button', { type: 'button', 'data-spig-archive-action': 'confirm-delete-folder', style: btnStyle(true, busy), disabled: busy, onClick: () => void changeFolder('delete') }, t('deleteFolder')),
                )) : renameSession ? h('form', {
          'data-spig-archive-form': 'session-title', style: stack,
          onSubmit: e => { e.preventDefault(); if (draft.trim()) void saveSessionTitle(renameSession); },
        },
          h('input', {
            'data-spig-archive-input': 'session-title', type: 'text', autoFocus: true, required: true,
            value: draft, maxLength: 200, placeholder: t('sessionTitlePlaceholder'), 'aria-label': t('sessionTitleLabel'),
            onChange: e => setDraft(e.target.value), style: { ...inputStyle, padding: '9px' }, disabled: busy,
          }),
          h('button', { type: 'submit', disabled: busy || !draft.trim(), style: { ...accentButton(busy || !draft.trim()), justifyContent: 'center', padding: '8px' } }, t('save')),
        ) : entry ? h('form', {
          'data-spig-archive-form': 'description', style: stack,
          onSubmit: e => { e.preventDefault(); void saveDescription(entry); },
        },
          h('span', { style: { color: secondary } }, entry.title || t('untitled')),
          h('textarea', {
            'data-spig-archive-input': 'description', 'aria-label': t('description'), autoFocus: true,
            placeholder: t('descriptionHint'), value: draft, rows: 5, maxLength: 10000, disabled: busy,
            onChange: e => setDraft(e.target.value),
            style: { ...inputStyle, padding: '10px', resize: 'vertical', font: 'inherit', lineHeight: 1.5 },
          }),
          h('button', { type: 'submit', disabled: busy, style: { ...accentButton(busy), justifyContent: 'center', padding: '8px' } }, t('save')),
        ) : creating || renaming ? h('form', {
          'data-spig-archive-form': 'folder-name', style: stack,
          onSubmit: e => { e.preventDefault(); if (draft.trim()) void (renaming ? changeFolder('rename') : saveFolder()); },
        },
          creating && parentOptions.length > 0 && h('label', { style: { ...stack, gap: '4px', fontSize: '12px', color: secondary } },
            t('parentFolder'),
            h('select', {
              'data-spig-archive-input': 'folder-parent', value: draftParentId, disabled: busy,
              onChange: e => setDraftParentId(e.target.value),
              style: { ...inputStyle, padding: '7px 9px', color: 'var(--dsw-alias-label-primary, inherit)' },
            },
              h('option', { value: '' }, t('topLevelFolder')),
              parentOptions.map(({ folder: pf, path }) => h('option', { key: pf.id, value: pf.id }, path)),
            ),
          ),
          h('input', {
            'data-spig-archive-input': 'folder-name', type: 'text', autoFocus: true, required: true,
            value: draft, maxLength: 120, placeholder: t('folderName'), 'aria-label': t('folderName'),
            onChange: e => setDraft(e.target.value), style: { ...inputStyle, padding: '9px' }, disabled: busy,
          }),
          h('button', { type: 'submit', disabled: busy || !draft.trim(), style: { ...accentButton(busy || !draft.trim()), justifyContent: 'center', padding: '8px' } }, t(renaming ? 'save' : rows ? 'createAndMove' : 'createFolder')),
        ) : choosing ? h('span', { role: 'status' }, t('loadingSessions')) : renderPickerTree(),
        dialogError && h('span', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)' } }, dialogError),
        h('button', { type: 'button', autoFocus: deleting, disabled: busy, style: { ...btnStyle(false, busy), alignSelf: 'flex-end' }, onClick: closeFolderDialog }, t('cancel')),
      ));
    }

    return h('section', { 'aria-label': t('title'), style: cardStyle(wide) },
      h('style', null, folderCSS),
      folderDialog && renderFolderDialog(),
      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' } },
        h('div', null,
          h('h2', { style: { margin: '0 0 4px', fontSize: '16px', fontWeight: 600 } }, t('title')),
          h('p', { style: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.8 } }, t('subtitle')),
        ),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              'data-spig-archive-setting': 'sidebar-entry',
              checked: sidebarEntry,
              disabled: busy,
              onChange: (e) => void handleToggleSidebar(e.target.checked),
            }),
            t('sidebarToggle'),
          ),
          h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => { void loadProjects(); reloadTab(); } }, t('refresh')),
        ),
      ),
      h('p', { style: { margin: 0, fontSize: '11px', opacity: 0.72 } },
        t(tab === 'folders' ? 'folderNote' : caps.physicalDeleteSupported ? 'physicalNote' : 'simulatedNote'),
      ),
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
        [['archived', 'tabArchived'], ['folders', 'folders'], ['unarchived', 'tabUnarchived'], ['trash', 'tabTrash'], ['tools', 'tabTools']].map(([id, label]) =>
          h('button', {
            key: id, type: 'button', 'data-spig-archive-tab': id, 'aria-pressed': tab === id,
            style: { ...tabStyle(tab === id, tab === id ? brand : 'inherit'), display: 'inline-flex', alignItems: 'center', gap: '6px' },
            disabled: busy, onClick: () => navigate(id),
          }, id === 'folders' ? folderIcon(h, 16) : null, t(label)),
        ),
        showProjectBar && h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginLeft: 'auto', flexWrap: 'wrap' } },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' } },
            t('projectLabel'),
            h('select', { value: projectId, disabled: busy, onChange: (e) => setProjectId(e.target.value), style: inputStyle },
              h('option', { value: ALL_PROJECTS }, `${t('allProjects')} (${tab === 'unarchived' ? totalAllUnarchived : totalAllArchived})`),
              projects.map((p) => h('option', { key: p.id, value: p.id },
                `${p.unassigned ? t('unassigned') : p.title} (${tab === 'unarchived' ? (p.unarchivedCount ?? 0) : (p.archivedCount ?? 0)})`,
              )),
            ),
          ),
          selectedProject && !selectedProject.unassigned && selectedProject.path && h('button', {
            type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => void handleOpenFolder(),
          }, t('openFolder')),
        ),
      ),
      showProjectBar && h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', fontSize: '12px' } },
        h('label', { style: { display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: favoritesOnly, disabled: busy, onChange: (e) => setFavoritesOnly(e.target.checked) }),
          `★ ${t('favoritesOnly')}`,
        ),
        h('label', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
          t('dateFrom'),
          h('input', { type: 'date', value: dateFrom, disabled: busy, onChange: (e) => setDateFrom(e.target.value), style: inputStyle }),
        ),
        h('label', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
          t('dateTo'),
          h('input', { type: 'date', value: dateTo, disabled: busy, onChange: (e) => setDateTo(e.target.value), style: inputStyle }),
        ),
        h('label', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
          t('sortLabel'),
          h('select', { value: sort, disabled: busy, onChange: (e) => setSort(e.target.value), style: inputStyle },
            h('option', { value: 'updatedDesc' }, t('sortUpdatedDesc')),
            h('option', { value: 'updatedAsc' }, t('sortUpdatedAsc')),
            h('option', { value: 'createdDesc' }, t('sortCreatedDesc')),
            h('option', { value: 'titleAsc' }, t('sortTitleAsc')),
          ),
        ),
        (favoritesOnly || dateFrom || dateTo) && h('button', {
          type: 'button', style: btnStyle(false, busy), disabled: busy,
          onClick: () => { setFavoritesOnly(false); setDateFrom(''); setDateTo(''); },
        }, t('clearFilters')),
      ),
      tab === 'unarchived' && h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', padding: '8px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.22))', fontSize: '12px' } },
        h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
          t('idleLabel'),
          h('input', {
            type: 'number', min: 1, max: 36500, value: idleDays, disabled: busy,
            onChange: (e) => setIdleDays(e.target.value),
            style: { ...inputStyle, width: '76px' },
          }),
        ),
        h('button', { type: 'button', style: btnStyle(false, busy || loading || idleLoading), disabled: busy || loading || idleLoading, onClick: () => void handlePreviewIdle() }, t('idlePreview')),
      ),
      idlePreviewData && tab === 'unarchived' && h('div', { role: 'region', style: { padding: '10px 12px', borderRadius: '8px', border: '1px solid rgba(59,130,246,0.4)', background: 'rgba(59,130,246,0.06)', display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '12px' } },
        h('strong', null, t('idleTitle', { count: idlePreviewData.items?.length ?? 0, days: idlePreviewData.days })),
        (idlePreviewData.items?.length ?? 0) === 0
          ? h('p', { style: { margin: 0, opacity: 0.8 } }, t('idleNone'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '140px', overflowY: 'auto' } },
            idlePreviewData.items.map((it) => h('div', { key: it.sessionId }, `${it.title || t('untitled')} · ${fmtDate(it.updatedAt || it.createdAt)}`)),
          ),
        h('div', { style: { display: 'flex', gap: '8px' } },
          (idlePreviewData.items?.length ?? 0) > 0 && h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => void handleConfirmIdleArchive() }, t('idleConfirm', { count: idlePreviewData.items.length })),
          h('button', { type: 'button', style: btnStyle(), onClick: () => setIdlePreviewData(null) }, t('cancel')),
        ),
      ),
      statusText && h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
        h('div', { role: 'status', style: { fontSize: '12px', fontWeight: batchProgress || loading ? 600 : 400, opacity: 0.85 } }, statusText),
        showProjectBar && items.length > 0 && scopeMatches && !listError && h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          h('button', {
            type: 'button', style: btnStyle(false, busy || loading), disabled: busy || loading,
            onClick: () => {
              if (visibleSelected.length === items.length) setSelectedIds(new Set());
              else setSelectedIds(new Set(items.map((i) => i.sessionId)));
            },
          }, visibleSelected.length === items.length ? t('clearSelection') : t('selectAllVisible', { count: items.length })),
          tab === 'archived' && visibleSelected.length > 0 && moveButton(visibleSelected, true),
          tab === 'archived' && visibleSelected.length > 0 && h('button', {
            type: 'button', style: btnStyle(true, busy || loading), disabled: busy || loading,
            onClick: () => void trashBatch(visibleSelected),
          }, t('moveSelectedToTrash', { count: visibleSelected.length })),
          tab === 'archived' && !activeTerm && h('button', {
            type: 'button', style: btnStyle(true, busy || loading), disabled: busy || loading,
            onClick: () => openTrashAllConfirm(),
          }, t('moveAllToTrash')),
          tab === 'unarchived' && visibleSelected.length > 0 && h('button', {
            type: 'button', style: btnStyle(false, busy || loading), disabled: busy || loading,
            onClick: () => void archiveBatch(visibleSelected.map((it) => it.sessionId), projectId !== ALL_PROJECTS ? { workspaceId: projectId } : {}),
          }, t('archiveSelected', { count: visibleSelected.length })),
        ),
        tab === 'trash' && trashItems.length > 0 && h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          h('button', {
            type: 'button', 'data-spig-archive-action': 'trash-select-all',
            style: btnStyle(false, busy || loading), disabled: busy || loading,
            onClick: () => {
              if (visibleTrashSelected.length === trashItems.length) setSelectedTrashIds(new Set());
              else setSelectedTrashIds(new Set(trashItems.map((i) => i.entryId)));
            },
          }, visibleTrashSelected.length === trashItems.length ? t('clearSelection') : t('selectAllVisible', { count: trashItems.length })),
          visibleTrashSelected.length > 0 && h('button', {
            type: 'button', 'data-spig-archive-action': 'purge-selected',
            style: btnStyle(true, busy || loading), disabled: busy || loading,
            onClick: () => openBatchPurgeConfirm('selected', visibleTrashSelected),
          }, t('purgeSelected', { count: visibleTrashSelected.length })),
          !trashTerm && h('button', {
            type: 'button', 'data-spig-archive-action': 'purge-all',
            style: btnStyle(true, busy || loading), disabled: busy || loading,
            onClick: () => openBatchPurgeConfirm('all', trashItems),
          }, t('purgeAll')),
        ),
      ),
      confirmingTrashAll && h('div', { role: 'dialog', 'aria-modal': 'true', 'aria-label': t('confirmTrashAllTitle'), style: { padding: '12px 14px', borderRadius: '8px', border: '1px solid rgba(239,68,68,0.45)', background: 'rgba(239,68,68,0.08)', display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('strong', { style: { fontSize: '13px' } }, t('confirmTrashAllTitle')),
        h('p', { style: { margin: 0, fontSize: '12px' } }, t(trashAllFiltered ? 'confirmTrashAllFilteredBody' : 'confirmTrashAllBody', { project: currentProjectLabel })),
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
          type: 'search', value: term, placeholder: t('searchPlaceholder'),
          onChange: (e) => setTerm(e.target.value),
          style: { flex: 1, padding: '6px 10px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.3))', background: 'transparent', color: 'inherit', fontSize: '13px' },
        }),
        h('button', { type: 'submit', style: btnStyle(false, busy), disabled: busy }, t('searchButton')),
        activeTerm && h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => { setTerm(''); setActiveTerm(''); } }, t('clearSearch')),
      ),
      notice && h('div', { role: 'status', style: { display: 'flex', alignItems: 'center', gap: '10px', fontSize: '12px', padding: '8px 10px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.3))' } },
        h('span', { style: { overflowWrap: 'anywhere' } }, notice.text),
        notice.destination && h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => navigate('folders', notice.destination) }, t('openFolder')),
        notice.path && h('input', {
          type: 'text', readOnly: true, value: notice.path, 'aria-label': t('projectLabel'),
          onFocus: e => e.currentTarget.select(), style: { ...inputStyle, minWidth: 0, flex: 1 },
        }),
        notice.undoEntry && h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => void handleRestore(notice.undoEntry) }, t('undo')),
        notice.undoArchiveIds && h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => void handleUndoArchiveBatch(notice.undoArchiveIds) }, t('undoBatch')),
      ),
      error && h('div', { role: 'alert', style: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary, #ef4444)' } }, t('errorPrefix', { error })),
      tab === 'archived' && activeTerm && unreadableCount > 0 && h('div', { role: 'status', style: { fontSize: '12px', color: 'var(--dsw-alias-state-warning-secondary, #b45309)' } }, t('searchUnreadable', { count: unreadableCount })),
      previewData && h('div', { role: 'dialog', 'aria-label': t('previewTitle'), style: { padding: '12px 14px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.35))', background: 'var(--dsw-alias-bg-layer-2, rgba(148,163,184,0.06))', display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } },
          h('strong', { style: { fontSize: '13px' } }, `${t('previewTitle')}: ${previewData.title}`),
          h('button', { type: 'button', style: btnStyle(), onClick: closePreview }, t('close')),
        ),
        previewLoading
          ? h('p', { style: { margin: 0, fontSize: '12px', opacity: 0.75 } }, t('previewLoading'))
          : (previewData.messages?.length ?? 0) === 0
            ? h('p', { style: { margin: 0, fontSize: '12px', opacity: 0.75 } }, t('previewEmpty'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '260px', overflowY: 'auto', fontSize: '12px' } },
              previewData.hasEarlier && h('div', { style: { fontSize: '11px', opacity: 0.65 } }, `↑ ${t('previewEarlier')}`),
              previewData.messages.map((m) => h('div', {
                key: `${m.seq}-${m.role}`,
                style: { padding: '6px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.2))' },
              },
                h('div', { style: { fontSize: '11px', fontWeight: 600, opacity: 0.75, marginBottom: '2px' } }, m.role === 'user' ? 'User' : 'Assistant'),
                h('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, renderHighlighted(h, m.text, previewData.term)),
              )),
              previewData.hasLater && h('div', { style: { fontSize: '11px', opacity: 0.65 } }, `↓ ${t('previewLater')}`),
            ),
      ),
      (tab === 'archived' || tab === 'unarchived')
        ? (items.length === 0 && !loading
          ? h('p', { style: { margin: 0, fontSize: '12px', opacity: 0.7 } }, tab === 'unarchived' ? t('noUnarchived') : (activeTerm ? ((!complete || nextCursor) ? t('noMatchesYet') : t('noMatches')) : t('noArchived')))
          : h('ul', { style: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '8px' } },
            items.map((item) => {
              const rowBusy = busyRow?.id === item.sessionId;
              const canMoveHere = caps.canMoveSession && realWorkspaces.length > 1;
              return h('li', { key: item.sessionId, style: { padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.22))', display: 'flex', flexDirection: 'column', gap: '6px', opacity: rowBusy ? 0.65 : 1 } },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                    h('input', {
                      type: 'checkbox', checked: selectedIds.has(item.sessionId), disabled: busy,
                      onChange: () => toggleSelect(item.sessionId),
                    }),
                    h('button', {
                      type: 'button',
                      'aria-label': item.favorite ? 'Unfavorite' : 'Favorite',
                      disabled: busy,
                      onClick: () => void handleToggleFavorite(item),
                      style: { border: 'none', background: 'transparent', cursor: 'pointer', padding: 0, fontSize: '14px', color: item.favorite ? '#eab308' : 'inherit', opacity: item.favorite ? 1 : 0.45 },
                    }, item.favorite ? '★' : '☆'),
                    h('strong', { style: { fontSize: '13px' } }, item.title || t('untitled')),
                  ),
                  h('span', { style: { fontSize: '11px', opacity: 0.65 } },
                    `${item.projectTitle ? `${item.projectTitle} · ` : ''}${fmtDate(item.updatedAt || item.createdAt)}`,
                  ),
                ),
                item.snippet && h('p', {
                  onClick: () => void handlePreview(item),
                  style: { margin: 0, fontSize: '12px', opacity: 0.82, cursor: 'pointer' },
                }, renderHighlighted(h, item.snippet, activeTerm)),
                h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
                  h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => void handlePreview(item) }, t('preview')),
                  tab === 'archived' && h('button', {
                    type: 'button', style: btnStyle(false, busy), disabled: busy,
                    onClick: () => openConversation(item.sessionId, true),
                  }, t('openArchived')),
                  tab === 'archived' && caps.canRenameSession !== false && h('button', {
                    type: 'button', 'data-spig-archive-action': 'rename-session', style: btnStyle(false, busy), disabled: busy,
                    onClick: () => openRenameSessionDialog(item),
                  }, t('renameSession')),
                  tab === 'archived' && h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => void handleUnarchive(item, false) },
                    rowBusy && busyRow.action === 'unarchive' ? t('unarchiving') : t('unarchive'),
                  ),
                  tab === 'archived' && h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => void handleUnarchive(item, true) }, t('unarchiveAndOpen')),
                  tab === 'archived' && moveButton([item]),
                  tab === 'archived' && h('button', { type: 'button', style: btnStyle(true, busy), disabled: busy, onClick: () => void handleTrash(item) },
                    rowBusy && busyRow.action === 'trash' ? t('movingToTrash') : t('moveToTrash'),
                  ),
                  tab === 'unarchived' && h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => void handleArchiveOne(item) },
                    rowBusy && busyRow.action === 'archive' ? t('archiving') : t('archive'),
                  ),
                  canMoveHere && (movingSessionId === item.sessionId
                    ? h('select', {
                      defaultValue: '',
                      style: inputStyle,
                      onChange: (e) => { if (e.target.value) void handleMoveSession(item, e.target.value); else setMovingSessionId(null); },
                      onBlur: () => setMovingSessionId(null),
                    },
                      h('option', { value: '' }, t('moveSelect')),
                      realWorkspaces.filter((w) => w.id !== item.workspaceId).map((w) => h('option', { key: w.id, value: w.id }, w.title)),
                    )
                    : h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => setMovingSessionId(item.sessionId) },
                      rowBusy && busyRow.action === 'move' ? t('moving') : t('move'),
                    )),
                  h('button', { type: 'button', style: btnStyle(false, busy), disabled: busy, onClick: () => void handleCopyId(item.sessionId) }, t('copyId')),
                ),
              );
            }),
          ))
        : tab === 'folders'
        ? renderFolders()
        : tab === 'tools'
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
          h('div', { style: { padding: '12px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.25))', display: 'flex', flexDirection: 'column', gap: '8px' } },
            h('strong', { style: { fontSize: '13px' } }, t('orphansTitle')),
            h('p', { style: { margin: 0, fontSize: '12px', opacity: 0.8 } }, t('orphansDesc')),
            !caps.canCleanOrphans
              ? h('p', { style: { margin: 0, fontSize: '12px', opacity: 0.65 } }, t('toolsUnavailable'))
              : h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                h('button', { type: 'button', style: btnStyle(false, loading || busy), disabled: loading || busy, onClick: () => void handleScanOrphans() }, t('orphansScan')),
                orphanDiag && orphanDiag.count > 0 && h('button', { type: 'button', style: btnStyle(true, loading || busy), disabled: loading || busy, onClick: () => void handleCleanOrphans() }, t('orphansClean', { count: orphanDiag.count })),
                orphanDiag && h('span', { style: { fontSize: '12px' } },
                  orphanDiag.count === 0 ? t('orphansNone') : t('orphansFound', { count: orphanDiag.count, size: fmtBytes(orphanDiag.totalSizeBytes) }),
                ),
              ),
          ),
          h('div', { style: { padding: '12px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.25))', display: 'flex', flexDirection: 'column', gap: '8px' } },
            h('strong', { style: { fontSize: '13px' } }, t('cacheTitle')),
            h('p', { style: { margin: 0, fontSize: '12px', opacity: 0.8 } }, t('cacheDesc')),
            !caps.canRebuildCache
              ? h('p', { style: { margin: 0, fontSize: '12px', opacity: 0.65 } }, t('toolsUnavailable'))
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                  h('button', { type: 'button', style: btnStyle(false, loading || busy), disabled: loading || busy, onClick: () => void handleScanCaches() }, t('cacheScan')),
                  cacheDiag && cacheDiag.count > 0 && h('button', { type: 'button', style: btnStyle(false, loading || busy), disabled: loading || busy, onClick: () => void handleRebuildCaches() }, t('cacheRebuild', { count: cacheDiag.count })),
                  cacheDiag && h('span', { style: { fontSize: '12px' } },
                    cacheDiag.count === 0 ? t('cacheNone') : t('cacheFound', { count: cacheDiag.count }),
                  ),
                ),
                cacheReport && h('div', { 'data-spig-archive-report': 'cache', style: { display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px', padding: '8px 10px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.25))' } },
                  h('span', { role: 'status' }, t('cacheSummary', {
                    rebuilt: cacheReport.rebuiltSessionIds.length,
                    skipped: cacheReport.skippedSessionIds.length,
                    missing: cacheReport.missingSourceSessionIds.length,
                    failed: cacheReport.failures.length,
                  })),
                  cacheReport.missingSourceSessionIds.length > 0 && h('div', { style: { opacity: 0.85 } },
                    `${t('cacheMissingTitle')} ${cacheReport.missingSourceSessionIds.join(', ')}`,
                  ),
                  cacheReport.failures.length > 0 && h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                    h('strong', { style: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary, #ef4444)' } }, t('cacheFailuresTitle')),
                    h('ul', { style: { margin: 0, paddingLeft: '18px' } },
                      cacheReport.failures.map((f) => h('li', { key: `${f.sessionId}-${f.stage ?? ''}` }, `${f.sessionId} [${f.stage || 'error'}]: ${f.message}`)),
                    ),
                    cacheReport.failures.some((f) => f.identity) && h('button', {
                      type: 'button', 'data-spig-archive-action': 'retry-cache-failures',
                      style: { ...btnStyle(false, loading || busy), alignSelf: 'flex-start' },
                      disabled: loading || busy,
                      onClick: () => void handleRebuildCaches(cacheReport.failures.filter((f) => f.identity).map((f) => ({ sessionId: f.sessionId, identity: f.identity }))),
                    }, t('cacheRetryFailed', { count: cacheReport.failures.filter((f) => f.identity).length })),
                  ),
                ),
              ),
          ),
        )
        : h('div', { style: stack },
          h('form', {
            'data-spig-archive-form': 'trash-search', style: flow,
            onSubmit: e => { e.preventDefault(); searchTrash(trashInput.trim()); },
          },
            h('input', {
              'data-spig-archive-input': 'trash-search', type: 'search', value: trashInput,
              placeholder: t('trashSearch'), 'aria-label': t('trashSearch'), disabled: busy,
              style: { ...inputStyle, minWidth: 0, flex: '1 1 230px', padding: '8px 10px', fontSize: '13px' },
              onChange: e => { setTrashInput(e.target.value); if (!e.target.value && trashTerm) searchTrash(''); },
            }),
            h('button', { type: 'submit', disabled: busy, style: accentButton(busy) }, t('searchButton')),
            trashTerm && h('button', { type: 'button', disabled: busy, style: btnStyle(false, busy), onClick: () => { setTrashInput(''); searchTrash(''); } }, t('clearSearch')),
          ),
          trashUnreadableCount > 0 && h('span', { role: 'status', style: { fontSize: '12px', color: 'var(--dsw-alias-state-warning-secondary, #b45309)' } }, t('searchUnreadable', { count: trashUnreadableCount })),
          trashItems.length === 0 && !loading
            ? h('p', { style: { margin: 0, fontSize: '12px', opacity: 0.7 } },
              trashTerm ? (trashCursor ? t('noMatchesYet') : t('trashNoMatches')) : t('emptyTrash'))
            : h('ul', { style: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '8px' } },
              trashItems.map((entry) => {
                const rowBusy = busyRow?.id === entry.entryId;
                // `purging`: deletion was reserved durably but interrupted (or
                // is still running). Warn, block restore, offer retry — the
                // retry re-confirms via preparePurge with the fresh revision.
                const purging = entry.state === 'purging';
                return h('li', { key: entry.entryId, style: { padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.22))', display: 'flex', flexDirection: 'column', gap: '6px', opacity: rowBusy ? 0.65 : 1 } },
                  h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                      h('input', {
                        type: 'checkbox', checked: selectedTrashIds.has(entry.entryId), disabled: busy,
                        'aria-label': entry.title || t('untitled'),
                        onChange: () => toggleTrashSelect(entry.entryId),
                      }),
                      h('strong', { style: { fontSize: '13px' } }, entry.title || t('untitled')),
                    ),
                    h('span', { style: { fontSize: '11px', opacity: 0.65 } }, `${entry.projectTitle || t('unassigned')} · ${fmtDate(entry.trashedAt)}`),
                  ),
                  entry.snippet && h('span', { style: { fontSize: '12px', color: secondary } }, renderHighlighted(h, entry.snippet, trashTerm)),
                  purging && h('p', { role: 'status', style: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-state-warning-secondary, #b45309)' } }, t('purgeInterrupted')),
                  h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                    h('button', { type: 'button', style: btnStyle(false, busy || purging), disabled: busy || purging, onClick: () => void handleRestore(entry) },
                      rowBusy && busyRow.action === 'restore' ? t('restoring') : t('restore'),
                    ),
                    h('button', { type: 'button', style: btnStyle(true, busy), disabled: busy, onClick: () => void handlePreparePurge(entry) },
                      rowBusy && busyRow.action === 'purge' ? t('purging') : purging ? t('retryPurge') : t('purge'),
                    ),
                  ),
                );
              }),
            ),
          trashCursor && h('button', { type: 'button', 'data-spig-archive-action': 'continue-trash-search', disabled: busy || loading, style: btnStyle(false, busy || loading), onClick: () => void loadTrash({ cursor: trashCursor, query: trashTerm }) }, t('continueSearch')),
        ),
      showProjectBar && nextCursor && h('button', {
        type: 'button', style: btnStyle(false, loading || busy), disabled: loading || busy,
        onClick: () => void loadSessionList(tab, projectId, activeTerm, nextCursor, true),
      }, tab === 'archived' && activeTerm ? t('continueSearch') : t('loadMore')),
      // A normal-flow confirmation below the Trash list can be off screen.
      confirming && h('dialog', {
        'aria-label': t('confirmTitle'),
        ref: node => { if (node && !node.open) node.showModal(); },
        onCancel: event => { event.preventDefault(); setConfirming(null); },
        onKeyDown: event => { if (event.key === 'Escape') event.stopPropagation(); },
        style: {
          margin: 'auto', padding: '20px', borderRadius: '10px', color: 'inherit',
          background: 'var(--dsw-alias-bg-layer-1, Canvas)', border: '1px solid var(--dsw-alias-border-l2)',
          boxSizing: 'border-box', maxWidth: 'min(440px, 92vw)', maxHeight: '90vh', overflow: 'auto', overflowWrap: 'anywhere',
        },
      },
        h('strong', { style: { fontSize: '13px' } }, t('confirmTitle')),
        h('p', { style: { margin: '12px 0 16px', fontSize: '12px' } },
          t(confirming.physicalDeleteSupported ? 'confirmPhysicalBody' : 'confirmBody', {
            title: confirming.title || t('untitled'),
            project: confirming.projectTitle || t('unassigned'),
          }),
        ),
        confirming.physicalDeleteSupported && confirming.descendantCount > 0 && h('p', { style: { margin: '0 0 14px', fontSize: '12px', color: 'var(--dsw-alias-state-warning-secondary, #b45309)' } },
          t('confirmDescendantsNote', { count: confirming.descendantCount }),
        ),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: '8px' } },
          h('button', { type: 'button', autoFocus: true, style: btnStyle(), onClick: () => setConfirming(null) }, t('cancel')),
          h('button', { type: 'button', style: btnStyle(true), onClick: () => void handleConfirmPurge() }, t('confirmAction')),
        ),
      ),
      confirmingBatchPurge && h('dialog', {
        'data-spig-archive-dialog': 'batch-purge',
        'aria-label': t(confirmingBatchPurge.mode === 'all' ? 'confirmPurgeAllTitle' : 'confirmPurgeSelectedTitle', { count: confirmingBatchPurge.entries.length }),
        ref: node => { if (node && !node.open) node.showModal(); },
        onCancel: event => { event.preventDefault(); setConfirmingBatchPurge(null); },
        onKeyDown: event => { if (event.key === 'Escape') event.stopPropagation(); },
        style: {
          margin: 'auto', padding: '20px', borderRadius: '10px', color: 'inherit',
          background: 'var(--dsw-alias-bg-layer-1, Canvas)', border: '1px solid var(--dsw-alias-border-l2)',
          boxSizing: 'border-box', maxWidth: 'min(440px, 92vw)', maxHeight: '90vh', overflow: 'auto', overflowWrap: 'anywhere',
        },
      },
        h('strong', { style: { fontSize: '13px' } }, t(confirmingBatchPurge.mode === 'all' ? 'confirmPurgeAllTitle' : 'confirmPurgeSelectedTitle', { count: confirmingBatchPurge.entries.length })),
        h('p', { style: { margin: '12px 0 16px', fontSize: '12px' } },
          t(
            confirmingBatchPurge.mode === 'all'
              ? (caps.physicalDeleteSupported ? 'confirmPurgeAllPhysicalBody' : 'confirmPurgeAllBody')
              : (caps.physicalDeleteSupported ? 'confirmPurgeSelectedPhysicalBody' : 'confirmPurgeSelectedBody'),
            { count: confirmingBatchPurge.entries.length },
          ),
        ),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: '8px' } },
          h('button', { type: 'button', autoFocus: true, style: btnStyle(), onClick: () => setConfirmingBatchPurge(null) }, t('cancel')),
          h('button', { type: 'button', 'data-spig-archive-action': 'confirm-batch-purge', style: btnStyle(true), onClick: () => void handleConfirmBatchPurge() }, t('confirmAction')),
        ),
      ),
    );
  }

  function ArchiveSidebarIcon({ size = 16 } = {}) {
    const { createElement: h } = require('react');
    return h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
    },
      h('rect', { x: 2, y: 4, width: 20, height: 5, rx: 1 }),
      h('path', { d: 'M4 9v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9' }),
      h('path', { d: 'M10 13h4' }),
    );
  }

  // Filter the snapshot before DSH computes groups, watermarks and search hits.
  // Grouped rows resolve workspace members by ID even if absent from list.ids.
  function sidebarSessions(list, hidden) {
    if (!hidden.size) return list;
    let byId;
    for (const id of hidden) {
      if (!Object.hasOwn(list.byId, id)) continue;
      byId ??= { ...list.byId };
      delete byId[id];
    }
    if (!byId) return list;
    return { ...list, ids: list.ids.filter(id => !hidden.has(id)), byId };
  }

  const VISIBILITY_KEY = Symbol.for('spig.toolkit.sessionVisibility');
  let updateSidebarTrash;
  function setupSidebarTrash(ctx) {
    const { slots } = ctx;
    if (!slots.entriesOfSlot || !slots.provideRoot) return () => {};
    const { createElement: h, useMemo, useSyncExternalStore } = require('react');
    let hidden = null;
    let disposed = false;
    let retryTimer = null;
    const listeners = new Set();
    const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn); };
    const snapshot = () => hidden;
    const publish = next => {
      hidden = next;
      for (const fn of listeners) { try { fn(); } catch {} }
    };
    // Publish hidden-session visibility via the neutral per-context registry
    // so sibling surfaces (such as Global Search) exclude folders/Trash without
    // coupling directly to Archive Manager (BUG-17 / BUG-18).
    const visHost = ctx?.[Symbol.for('cordis.root')] ?? ctx;
    let visReg = null;
    const visProvider = { getHiddenSnapshot: snapshot, subscribe };
    if (visHost && typeof visHost === 'object') {
      try {
        visReg = visHost[VISIBILITY_KEY];
        if (!visReg) {
          visReg = { providers: new Set(), listeners: new Set() };
          visHost[VISIBILITY_KEY] = visReg;
        }
        visReg.providers.add(visProvider);
        for (const fn of visReg.listeners) { try { fn(); } catch {} }
      } catch { visReg = null; }
    }
    // Reapply successful local writes if a boot/focus snapshot was already in flight.
    let pending;
    const update = (ids, trashed) => {
      const next = hidden ? new Set(hidden) : null;
      for (const id of ids) {
        pending?.changes.set(id, trashed);
        if (next) { if (trashed) next.add(id); else next.delete(id); }
      }
      if (next) publish(next);
    };
    updateSidebarTrash = update;
    const clearRetry = () => {
      if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
    };
    const scheduleRetry = () => {
      if (disposed || retryTimer !== null) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!disposed) void refresh();
      }, 3000);
      retryTimer?.unref?.();
    };
    async function refresh() {
      if (disposed) return;
      clearRetry();
      pending?.controller.abort();
      const controller = new AbortController();
      const changes = new Map();
      pending = { controller, changes };
      let next;
      let failed = false;
      try {
        const data = await callRpc('spig-archive.listTrash', { idsOnly: true }, controller.signal);
        if (data?.corrupt === true) {
          // Fail closed on corrupt registry: hide all archived sessions until fixed.
          if (!controller.signal.aborted && !disposed) {
            pending = undefined;
            if (hidden !== null) publish(null);
          }
          return;
        }
        next = new Set(data.sessionIds ?? data.items.map(item => item.sessionId));
      } catch {
        failed = true;
      }
      if (controller.signal.aborted || disposed) return;
      pending = undefined;
      if (failed) {
        // BUG-18: NEVER convert an initial unknown state (`null`) into an empty
        // Set on fetch failure — keep fail-closed (`null`) and retry.
        if (hidden === null) {
          scheduleRetry();
          return;
        }
        next = new Set(hidden);
      }
      for (const [id, trashed] of changes) {
        if (trashed) next.add(id); else next.delete(id);
      }
      if (!hidden || hidden.size !== next.size || [...next].some(id => !hidden.has(id))) publish(next);
    }
    void refresh();
    globalThis.addEventListener?.('focus', refresh);

    // The single browser slot has no row predicate. Its child declaration follows
    // the native entry's lifetime, including late mounts. Keep its store, actions,
    // child slots and the global session controller untouched.
    const child = 'sidebar.workspaces.session.row.action';
    const detach = slots.inject(child, () => {
      const entry = slots.entriesOfSlot('sidebar.workspaces').find(e => e.children?.[child]);
      const Browser = entry?.component;
      if (typeof Browser !== 'function' || Object.isFrozen(entry)) return () => {};
      function FilteredBrowser(props) {
        const excluded = useSyncExternalStore(subscribe, snapshot, snapshot);
        const list = props.useSessions(state => state);
        const archived = props.useWorkspaces(state => state.archivedSessionIds);
        const visible = useMemo(() => sidebarSessions(list, excluded ?? new Set(archived)), [list, excluded, archived]);
        return h(Browser, { ...props, useSessions: select => select(visible) });
      }
      entry.component = FilteredBrowser;
      // Republish the root binding so an already mounted browser picks up the
      // wrapper (and drops it again on disposal) without remounting the shell.
      const invalidate = slots.provideRoot({});
      return () => {
        if (entry.component === FilteredBrowser) entry.component = Browser;
        invalidate();
      };
    });
    return () => {
      disposed = true;
      clearRetry();
      globalThis.removeEventListener?.('focus', refresh);
      pending?.controller.abort();
      if (updateSidebarTrash === update) updateSidebarTrash = undefined;
      if (visReg) {
        visReg.providers.delete(visProvider);
        for (const fn of visReg.listeners) { try { fn(); } catch {} }
      }
      detach();
    };
  }

  function setupSidebarEntry(ctx, t) {
    const { createElement: h } = require('react');
    let mainReady = false;
    let sidebarReady = false;
    let offMain = null;
    let offRow = null;
    let destroyed = false;

    const unmountMain = () => { if (offMain) { try { offMain(); } catch {} offMain = null; } };
    const unmountRow = () => { if (offRow) { try { offRow(); } catch {} offRow = null; } };
    const sync = () => {
      if (destroyed) return;
      if (sidebarEntryEnabled) {
        if (mainReady && !offMain) {
          const res = ctx.slots.register({
            name: 'main', key: SIDEBAR_PANEL_ID, locale: namespace,
          }, () => h('div', {
            style: { boxSizing: 'border-box', height: '100%', overflowY: 'auto', display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '24px 32px 40px' },
          }, h(ArchiveManagerPanel, { ctx, wide: true })));
          offMain = typeof res === 'function' ? res : () => {};
        }
        if (sidebarReady && !offRow) {
          const res = ctx.slots.register({
            name: 'sidebar.panellist', id: SIDEBAR_PANEL_ID, order: 42,
            label: () => t('title'), locale: namespace,
          }, (props) => h(ArchiveSidebarIcon, props));
          offRow = typeof res === 'function' ? res : () => {};
        }
      } else {
        const layout = confirmedSidebar === false && !writingSidebar ? ctx.get?.('layout') : undefined;
        try {
          if (layout?.panelInfo?.getSnapshot?.()?.activePanelId === SIDEBAR_PANEL_ID) {
            layout.selectPanel?.(null);
          }
        } catch {}
        unmountRow();
        unmountMain();
      }
    };

    const onToggle = () => sync();
    sidebarListeners.add(onToggle);

    ctx.slots.inject('main', () => {
      mainReady = true;
      sync();
      return () => { mainReady = false; unmountMain(); };
    });
    ctx.slots.inject('sidebar.panellist', () => {
      sidebarReady = true;
      sync();
      return () => { sidebarReady = false; unmountRow(); };
    });

    const revision = sidebarRevision;
    const boot = new AbortController();
    readSidebar(callRpc, boot.signal).then((res) => {
      if (!destroyed) acceptSidebarRead(revision, res?.settings?.sidebarEntry);
    }).catch(() => {});

    return () => {
      destroyed = true;
      boot.abort();
      sidebarListeners.delete(onToggle);
      unmountRow();
      unmountMain();
    };
  }

  function apply(ctx, host) {
    ctx.effect(() => {
      const navigator = createArchivedNavigator(ctx);
      componentNavigator = navigator;
      return () => {
        navigator.dispose();
        if (componentNavigator === navigator) componentNavigator = undefined;
      };
    }, 'spig-dsh-toolkit: archive session navigation');
    ctx.effect(() => ctx.locale.register(namespace, dictionaries), 'spig-dsh-toolkit: archive manager locale');
    const t = ctx.locale.bind(namespace);
    ctx.effect(() => setupSidebarTrash(ctx), 'spig-dsh-toolkit: hide trash in workspace browser');
    ctx.effect(() => setupSidebarEntry(ctx, t), 'spig-dsh-toolkit: archive manager sidebar entry');
    if (host?.registerSettingsTab) {
      ctx.effect(() => host.registerSettingsTab({
        id: 'archive', order: 40, label: 'Archive Manager',
        inject: () => ({ ctx }), component: ArchiveManagerPanel,
      }), 'spig-dsh-toolkit: archive settings tab');
      return;
    }
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id: 'spig-archive-manager', order: 87,
      label: () => t('title'), inject: () => ({ ctx }),
    }, ArchiveManagerPanel));
  }

  return { inject: ['slots', 'locale'], apply, ArchiveManagerPanel, createArchivedNavigator };
}
