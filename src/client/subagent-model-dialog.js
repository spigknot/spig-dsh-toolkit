// The tab determines the scope. The host still checks the exact target set
// between planning and writing; only the user confirmation is interactive.
async function applySubagentModels(connection, payload, save, responseValue) {
  const call = async body => responseValue(await connection.rpc.call('/api', 'spig-subagent.switch', body));
  const plan = await call(payload);
  if (!await save()) return null;
  const result = plan.count ? await call({ ...payload, token: plan.token }) : { changed: 0, failed: 0 };
  return { changed: result.changed, failed: result.failed, skipped: plan.skipped ?? 0 };
}

function subagentConfirmation(h, t, yes, cancel, buttonStyle) {
  return h('dialog', {
    'aria-label': t('confirm'),
    ref: node => { if (node && !node.open) node.showModal(); },
    onCancel: event => { event.preventDefault(); cancel(); },
    style: { margin: 'auto', padding: '20px', borderRadius: '10px', color: 'inherit',
      background: 'var(--dsw-alias-bg-layer-1, Canvas)', border: '1px solid var(--dsw-alias-border-l2)' },
  },
    h('strong', null, t('confirm')),
    h('div', { style: { display: 'flex', gap: '8px', marginTop: '16px' } },
      h('button', { type: 'button', style: buttonStyle(false), onClick: yes }, t('yes')),
      h('button', { type: 'button', style: buttonStyle(false), autoFocus: true, onClick: cancel }, t('cancel')),
    ),
  );
}
