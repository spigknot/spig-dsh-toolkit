// effects-compat.js — plain-JS port of the Mobile compat effects.
// Upstream: dsh-web-mobile/src/client/effects/ (compat cluster), concatenated
// in this order inside the shared inlined scope (scripts/build.mjs):
//   session-row-fiber.ts, session-menu.ts, file-share.ts,
//   file-viewer-compat.ts, aionui-compat.ts, preview-fullscreen.ts,
//   stats-line.ts, plugin-card-tap.ts, installed-list.ts
// NO ESM import/export. In-scope names come from locales.js (MOBILE_NS,
// FILE_SHARE_NS, MOBILE_EN_LOCALE, FILE_SHARE_EN_LOCALE, NATIVE_FILE_COPY,
// makeEnglishTranslator), platform.js (installMobileEffect, MOBILE_QUERY,
// TOUCH_QUERY, getFrame, locateRing via core/platform) and core.js
// (createRafScheduler, TEXT_MUTATION_SCOPE, currentSessionIdOf,
// verifySessionDeleted, decidePluginCardTap, Toast), plus the component
// factories from components.js (createFilePreviewShareButton,
// createFilesRowShare, createFileDeliveryActions, installNativeFileActions)
// and toggleDrawer from the shell effects. Every install* returns a guarded
// once-disposer; effects that register a reconciler task take 'reconciler'
// as a parameter (no module-level singleton).

/** English-only translator for a locales.js dictionary (flat or { en: {...} }). */
function compatMakeTranslator(dict) {
  if (typeof makeEnglishTranslator === 'function') {
    try {
      const made = makeEnglishTranslator(dict);
      if (typeof made === 'function') return made;
    } catch (e) {
      // fall through to the local English lookup
    }
  }
  const table = dict !== null && typeof dict === 'object'
    ? (dict.en !== null && typeof dict.en === 'object' ? dict.en : dict)
    : {};
  return function (key, params) {
    let text = typeof table[key] === 'string' ? table[key] : key;
    if (params) {
      text = text.replace(/\{(\w+)\}/g, (whole, name) =>
        params[name] !== undefined ? String(params[name]) : whole);
    }
    return text;
  };
}

// ---------------------------------------------------------------------------
// session-row-fiber.ts
// ---------------------------------------------------------------------------
// session-row-fiber.ts — DOM-free core behind the drawer session-row tap
// fallback (#49 / PR #49): on some WebKit/iOS builds a tap on a session row
// never produces a `click`, so the row's own React onClick never runs and
// navigation silently does nothing. The runtime half resolves the tapped
// element's fiber with `reactFiberOf`, walks it with `findSessionIdInFiber`,
// and hands the id to the host. This file is the PURE half, so the walk is
// unit-testable with no DOM, no renderer and no DSH runtime.
//
// Deliberately has ZERO import statements, like reconciler-core.ts: node:test
// loads it directly through Node's native type stripping, and the client bundle
// has nothing to resolve. Nothing here touches `document` or `window`.
//
// Two measured facts from the live 0.1.5-rc.2 host shaped the walk:
//  - the row ITEM fiber is 3 hops above the tapped element and carries the
//    session id at `props.node.id`;
//  - hop 32 is a `ScopeProvider` ancestor whose `props.scope` is the literal
//    string 'session-maybe'. Anything trusting the SHAPE of an id
//    (/^session[-_]/) would hand that string to `ctx.sessions.open(id)`, and
//    that contract fails loud on unknown ids. So a value counts only when the
//    caller's `isKnownId` accepts it — there is no shape-based fallback, and a
//    "plausible looking id" must never be guessed.

/** The only part of a React fiber this walk reads. */

/**
 * Hop budget for one walk. The measured row item fiber is 3 hops up and the
 * whole chain is well under this; the bound exists so an unexpectedly deep or
 * malformed chain cannot spin.
 */
const FIBER_WALK_LIMIT = 60

/** Props keys holding an OBJECT with an `.id` (row items, session records). */
const SESSION_FIBER_OBJECT_KEYS = ['node', 'session', 'summary', 'result'] 
/** Props keys holding the id STRING directly. */
const SESSION_FIBER_ID_KEYS = ['sessionId', 'id'] 
/** React stamps a fiber on a node under a per-renderer random suffix. */
const SESSION_FIBER_KEY_PREFIXES = ['__reactFiber$', '__reactInternalInstance$'] 

/** `value.id` when `value` is an object carrying a string id, else null. */
function sessionFiberObjectIdOf(value){
  if (typeof value !== 'object' || value === null) return null
  const id = (value ).id
  return typeof id === 'string' ? id : null
}

/** The first id this hop's props offer that `isKnownId` accepts. */
function sessionFiberAcceptedIdInProps(
  props,
  isKnownId,
){
  if (props === null || props === undefined) return null
  for (const key of SESSION_FIBER_OBJECT_KEYS) {
    const candidate = sessionFiberObjectIdOf(props[key])
    if (candidate !== null && isKnownId(candidate)) return candidate
  }
  for (const key of SESSION_FIBER_ID_KEYS) {
    const candidate = props[key]
    if (typeof candidate === 'string' && isKnownId(candidate)) return candidate
  }
  return null
}

/**
 * Walk from `fiber` towards the root (`.return`) and return the session id of
 * the NEAREST hop offering one the caller knows. A hop whose candidate is
 * rejected does not stop the walk, so an outer row item fiber still wins over
 * an inner fiber carrying an unrelated or stale id. Returns null when nothing
 * within `limit` hops (the starting fiber counts as the first) is accepted.
 */
function findSessionIdInFiber(
  fiber,
  isKnownId,
  limit= FIBER_WALK_LIMIT,
){
  let hop= fiber
  for (let walked = 0; walked < limit && hop !== null && hop !== undefined; walked += 1) {
    const found = sessionFiberAcceptedIdInProps(hop.memoizedProps, isKnownId)
    if (found !== null) return found
    hop = hop.return
  }
  return null
}

/**
 * The React fiber a DOM node (or any renderer-stamped object) carries: React
 * assigns it under `__reactFiber$<rendererKey>` and keeps the legacy
 * `__reactInternalInstance$<rendererKey>` alias. First stamp wins; null when
 * the value is not a stamped object.
 */
function reactFiberOf(instance){
  if (instance === null || instance === undefined) return null
  if (typeof instance !== 'object') return null
  const record = instance 
  for (const prefix of SESSION_FIBER_KEY_PREFIXES) {
    for (const key of Object.keys(record)) {
      if (!key.startsWith(prefix)) continue
      const fiber = record[key]
      if (typeof fiber === 'object' && fiber !== null) return fiber 
    }
  }
  return null
}

/**
 * Whether a pointer release still counts as a tap: it stayed within `slopPx` on
 * BOTH axes (max-norm, not Euclidean). The drawer list scrolls vertically, so a
 * 60px vertical drift must not navigate.
 */
function isTapWithinSlop(
  from,
  to,
  slopPx,
){
  return Math.abs(to.x - from.x) <= slopPx && Math.abs(to.y - from.y) <= slopPx
}


// ---------------------------------------------------------------------------
// session-menu.ts — MOBILE_NS / MOBILE_EN_LOCALE from locales.js (100% English); toggleDrawer supplied by shell effects
// ---------------------------------------------------------------------------
/**
 * Session-row action-menu injection: on touch-primary devices, adds a
 * "delete session" item to the host's per-row ⋯ menu (beside the host's own
 * items — rename / fork / archive, plus the 0.1.7 pin item; blank rows stay
 * host-native) and drives the whole delete flow: row → session id
 * resolution, a confirm dialog, the host delete endpoint, and the list
 * refresh.
 *
 * The host menu is React-owned (ui-workspace) with no extension slot, so the
 * item is injected into the portaled `[role="menu"]` list by cloning the
 * host's own item markup (reusing the hashed classes keeps the styling
 * identical), and re-injected whenever React recreates the menu. The item
 * shape is the primitives Menu's: `_itemIcon` + `_itemLabel` spans inside the
 * `role="menuitem"` button (dsh-client-ui-primitives 0.2.2 lib/index.js
 * MenuItem). The 0.1.5 bare-text item shape was dropped with the host floor.
 *
 * Row → session id: session rows carry no id in the DOM, so the id is read
 * off the host's own stable anchors (see `rowSessionId`).
 *
 * Ported from community-fork wzxmt-zhc v2.7.0; the only mainline delta is
 * where the delete-dialog CSS lives: base.css.ts, with corrected animation
 * names (`dsh-web-mobile-*`; the fork's originals referenced the pre-rename
 * `dsh-mobile-nav-*` names, which silently no-op).
 */

/** The ui-workspace dictionary namespace the host session menu labels come from. */
const SESSION_MENU_WORKSPACE_NS = 'workspace'

/** Marker on the injected menu item (idempotence across React re-renders). */
const SESSION_DELETE_ITEM_MARKER = 'data-mobile-nav="session-delete"'

/** Danger accent read from the theme, with a fixed fallback. */
const SESSION_DELETE_DANGER_COLOR = 'var(--dsw-alias-state-error-primary, #b91c1c)'

/** 16px outline trash glyph (IconTrashOutline16 path), currentColor-filled. */
const SESSION_DELETE_TRASH_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">'
  + '<path d="M14.4782 4.84067L14.2138 10.1152C14.1102 12.1872 14.067 13.0115 13.3866 13.9607C13.1044 14.3546 12.7498 14.6912 12.3424 14.9535C11.8239 15.2872 11.2415 15.4316 10.5585 15.4998C9.88727 15.5668 9.04946 15.5656 7.99998 15.5656C6.95051 15.5656 6.1127 15.5668 5.44142 15.4998C4.75851 15.4316 4.17602 15.2872 3.65753 14.9535C3.25012 14.6912 2.89559 14.3546 2.61332 13.9607C1.93296 13.0115 1.88979 12.1872 1.78619 10.1152L1.52179 4.84067L2.89006 4.77277L3.15343 10.0463C3.26221 12.2218 3.32452 12.6015 3.72646 13.1624C3.90825 13.4161 4.13686 13.6334 4.39927 13.8023C4.66204 13.9714 5.00263 14.0792 5.57825 14.1367C6.16562 14.1953 6.92298 14.1963 7.99998 14.1963C9.07699 14.1963 9.83434 14.1953 10.4217 14.1367C10.9973 14.0792 11.3379 14.1367 11.6007 13.8023C11.8631 13.6334 12.0917 13.4161 12.2735 13.1624C12.6755 12.6015 12.7378 12.2218 12.8465 10.0463L13.1099 4.77277L14.4782 4.84067ZM5.43011 6.22849H6.7994V11.3909H5.43011V6.22849ZM9.20056 6.22849H10.5699V11.3909H9.20056V6.22849ZM8.53597 0.434431C9.17976 0.434431 9.6522 0.426926 10.0966 0.571258C10.2357 0.616451 10.3717 0.672554 10.502 0.738948C10.9182 0.951107 11.2464 1.29099 11.7015 1.74612L12.4978 2.54136H15.3742V3.91169H0.625732V2.54136H3.50218L4.29845 1.74612C4.75358 1.29099 5.08174 0.951107 5.49801 0.738948C5.62831 0.672554 5.76425 0.616451 5.90334 0.571258C6.34776 0.426926 6.82021 0.434431 7.46399 0.434431H8.53597ZM7.46399 1.80476C6.73208 1.80476 6.51641 1.81187 6.32617 1.87369C6.25545 1.89667 6.18668 1.92533 6.12041 1.95907C5.96398 2.03878 5.82348 2.16253 5.44142 2.54136H10.5585C10.1765 2.16253 10.036 2.03878 9.87955 1.95907C9.81329 1.92533 9.74452 1.89667 9.6738 1.87369C9.48356 1.81187 9.26789 1.80476 8.53597 1.80476H7.46399Z" fill="currentColor" /></svg>'

/** One captured session-row menu anchor. */

/** Host delete-endpoint response shape. */

/** Escape text destined for innerHTML (session titles are user content). */
function sessionMenuEscapeHtml(value){
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/**
 * Install the mobile session-delete menu machinery. Touch-gated: the whole
 * effect arms under TOUCH_QUERY — (pointer: coarse) at EVERY width — so a
 * large tablet in landscape keeps the desktop layout but still gets the
 * delete item, while any mouse-driven or pointer-less window stays a
 * complete no-op. Returns a disposer (via installMobileEffect) that removes
 * every listener, observer, injected node, and the confirm dialog.
 * @param ctx - client root context.
 */
function installSessionMenuDelete(ctx){
  let innerCleanup = null;
  let disposed = false;
  const stopGate = installMobileEffect(ctx, 'dsh-web-mobile: session-menu delete', () => {
    disposed = false;
    innerCleanup = null;
    const navT = compatMakeTranslator(MOBILE_EN_LOCALE)
    // Host workspace-browser dictionary for menu-signature detection. Bound
    // lazily so a later-registered dictionary is picked up; the general
    // overload accepts the raw namespace id.
    const wsT = (key, params)=>
      ctx.locale.bind(SESSION_MENU_WORKSPACE_NS)(key, params)

    let anchor= null
    let injectRaf = 0
    let dialogHost= null
    let closeDialogOnKey= null

    // 请求身份（epoch），每次确认点击自增。更晚的删除一发起，在途响应即过期 ——
    // 过期结果不得 closeDialog / 收抽屉，否则会拿旧响应改新对话框与新当前会话。
    let deleteEpoch = 0

    // Generation closure: this arm's in-flight delete continuation must not
    // act after the arm was disarmed (viewport/pointer flip or dispose) —
    // a re-armed newer generation owns the dialog, drawer and session list
    // by then, and the shared disposed latch has already been reset for it.
    let armAlive = true;

    /**
     * The session id of one row, from the host's own stable anchors.
     *
     * 2026-10-07 — this replaces the whole "match the displayed title, then
     * disambiguate duplicates by group position" heuristic, which 0.2.0-rc.2
     * broke twice over on the real drawer: every row is now wrapped in the
     * host's `HoverCard` `<span>`, so `:scope > [class*="_sessionRow"]` and the
     * `_projectRow` group header matched NOTHING → duplicate titles silently
     * resolved to the FIRST session with that title, i.e. **deleting the wrong
     * conversation**.
     *
     * Order of preference, all host-owned:
     *  1. `data-row-key="session:<id>"` — the same attribute the host's own
     *     `AnimatedRows.readPositions()` uses, so it is a real contract;
     *  2. `data-dsha-session-select` — the DSHA build stamps the id directly;
     *  3. the React fiber (`session-row-fiber.ts`, the proven path long-press
     *     navigation already uses).
     * @param row - the session row element.
     * @returns the session id, or null when the row offers none.
     */
    const rowSessionId = (row)=> {
      const rowKey = row.getAttribute('data-row-key') ?? ''
      if (rowKey.startsWith('session:')) {
        const id = rowKey.slice('session:'.length)
        if (id !== '') return id
      }
      const stamped = row.getAttribute('data-dsha-session-select')
      if (stamped !== null && stamped !== '') return stamped
      return findSessionIdInFiber(reactFiberOf(row), isKnownSessionId)
    }

    /** Read one menu item's visible label from its `_itemLabel` span. */
    const itemLabel = (item)=>
      item.querySelector('[class*="_itemLabel"]')?.textContent?.trim() ?? ''

    /**
     * Whether a menu list is the host's per-session row menu. Containment
     * style, never an exact item count: 0.1.7 added a fourth 「置顶会话」
     * item (menu.pinSession, alongside rename / fork / archive) — a
     * `length === 3` gate silently disabled the whole feature on 0.1.7.
     * rename + fork + archiveSession is the discriminating triple (a
     * full-host label audit: the fork label exists only in ui-workspace's
     * session menu). Archived rows swap archive for 取消归档, so they do NOT
     * match this signature and get no delete item — the host's own look
     * (delete via unarchive first); resolution excludes archived ids anyway,
     * so an injected item there would be a doomed deleteErrorResolve tap
     * (#V1 N1: the removed unarchive branch used to inject exactly that).
     */
    const isSessionMenu = (menu)=> {
      const labels = [...menu.querySelectorAll('[role="menuitem"]')]
        .map(itemLabel)
      const rename = wsT('rename')
      const fork = wsT('menu.fork')
      return labels.includes(rename) && labels.includes(fork)
        && labels.includes(wsT('menu.archiveSession'))
    }

    const closeDialog = ()=> {
      if (closeDialogOnKey !== null) {
        document.removeEventListener('keydown', closeDialogOnKey, true)
        closeDialogOnKey = null
      }
      if (dialogHost !== null) {
        dialogHost.backdrop.remove()
        dialogHost.card.remove()
        dialogHost = null
      }
    }

    /** Show the delete confirmation as a centered frosted-glass modal over
     *  the frame. Mounted on <body>, NOT in the frame: the third-party mobile
     *  shim (@linxin666/dsh-web-all) listens in the CAPTURE phase on the frame
     *  and, while the drawer is open, answers every click inside the frame but
     *  outside [data-pane="sidebar"] with preventDefault + stopPropagation.
     *  A card inside the frame therefore had dead buttons — measured
     *  2026-09-14: a real touch tap on 「取消」 left the card open, and only
     *  Escape closed it. Body-level, the shim's listener never sees these
     *  clicks (its sibling menus are portaled there for the same reason), and
     *  the dialog's band lives in base.css (backdrop z 1400 above the drawer
     *  on the mobile branch). The card is appended INTO the backdrop so the
     *  backdrop's flex centers it (base.css 2026-09-24 rework). */
    const showDeleteDialog = (sessionId, title)=> {
      closeDialog()
      const host = document.body
      const backdrop = document.createElement('div')
      backdrop.dataset.mobileNav = 'delete-dialog-backdrop'
      const card = document.createElement('div')
      card.dataset.mobileNav = 'delete-dialog'
      card.setAttribute('role', 'dialog')
      card.setAttribute('aria-modal', 'true')
      card.innerHTML = `
        <div data-mobile-nav="delete-confirm-title">${sessionMenuEscapeHtml(navT('deleteConfirmTitle'))}</div>
        <div data-mobile-nav="delete-confirm-desc">${sessionMenuEscapeHtml(navT('deleteConfirmDesc', { title }))}</div>
        <div data-mobile-nav="delete-confirm-actions">
          <button type="button" data-mobile-nav="delete-confirm-no">${sessionMenuEscapeHtml(navT('deleteConfirmNo'))}</button>
          <button type="button" data-mobile-nav="delete-confirm-yes">${sessionMenuEscapeHtml(navT('deleteConfirmYes'))}</button>
        </div>
        <div data-mobile-nav="delete-error" role="alert" hidden></div>`
      const noButton = card.querySelector('[data-mobile-nav="delete-confirm-no"]')
      const yesButton = card.querySelector('[data-mobile-nav="delete-confirm-yes"]')
      const errorLine = card.querySelector('[data-mobile-nav="delete-error"]')
      noButton?.addEventListener('click', closeDialog)
      // The card is a CHILD of the backdrop (the CSS centers it through the
      // backdrop's flex), so close only on genuine backdrop taps — without
      // the target guard every card click (the async yes tap included) would
      // bubble here and close the dialog before the fetch settles, killing
      // the pending state and the error display path.
      backdrop.addEventListener('click', (event) => {
        if (event.target !== backdrop) return
        closeDialog()
      })
      const onKey = (event)=> {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          closeDialog()
        }
      }
      document.addEventListener('keydown', onKey, true)
      closeDialogOnKey = onKey

      const resetButtons = ()=> {
        if (yesButton !== null) {
          yesButton.disabled = false
          yesButton.textContent = navT('deleteConfirmYes')
        }
        if (noButton !== null) noButton.disabled = false
      }
      const fail = (message)=> {
        if (errorLine !== null) {
          errorLine.textContent = message
          errorLine.hidden = false
        }
        resetButtons()
      }
      // Server warnings ride along on any outcome (failure or partial
      // success). They are plain strings from the host contract; surface
      // them verbatim next to the mapped copy, never as silent success.
      const warningsOf = (payload)=> {
        const list = payload?.warnings
        if (!Array.isArray(list)) return []
        return list.filter((item) => typeof item === 'string' && item !== '')
      }
      const withWarnings = (base, payload)=> {
        const warnings = warningsOf(payload)
        return warnings.length ? base + ' ' + warnings.join(' ') : base
      }
      const mapError = (payload, reason)=> {
        const code = payload?.error?.code
        if (code === 'session-not-found') return withWarnings(navT('deleteErrorNotFound'), payload)
        if (code === 'session-busy') return withWarnings(navT('deleteErrorBusy'), payload)
        if (code === 'session-protected') return withWarnings(navT('deleteErrorProtected'), payload)
        if (code === 'protection-unknown') return withWarnings(navT('deleteErrorProtectionUnknown'), payload)
        if (code === 'recovery-required') return withWarnings(navT('deleteErrorRecoveryRequired'), payload)
        const message = payload?.error?.message ?? (reason instanceof Error ? reason.message : String(reason))
        return withWarnings(navT('deleteErrorGeneric', { message }), payload)
      }
      yesButton?.addEventListener('click', async () => {
        yesButton.disabled = true
        if (noButton !== null) noButton.disabled = true
        yesButton.textContent = navT('deletePending')
        if (errorLine !== null) errorLine.hidden = true
        // 请求身份：本次点击的序号。期间又发起删除时，这次的结果就过期了。
        const epoch = ++deleteEpoch
        const stale = () => !armAlive || epoch !== deleteEpoch
        try {
          const response = await fetch('/api/mobile-nav.session.delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId }),
          })
          const payload = await response.json().catch(() => null)
          if (stale()) return
          if (!response.ok || payload === null || payload.ok !== true) {
            fail(mapError(payload, new Error(`HTTP ${response.status}`)))
            return
          }
          // Partial success: the host moved the logs but reports warnings
          // (e.g. trash manifest unwritten, workspace still referencing the
          // session). Never report this as unrestricted success: show the
          // warning card, refresh the list, and do NOT toggle the drawer.
          const warnings = warningsOf(payload)
          if (warnings.length) {
            if (stale()) return
            closeDialog()
            showDeleteWarning(warnings)
            const sessions = ctx.sessions
            try {
              await sessions.refresh?.()
            } catch (reason) {
              console.warn('[dsh-web-mobile] session list refresh after delete failed:', reason)
            }
            return
          }
        } catch (reason) {
          // A rejected fetch proves nothing (DSHA's host half aborts the reply
          // after the trash move — see verifySessionDeleted). Ask the session
          // list instead; only a session that survives every re-read failed.
          // Verification itself must not become the new failure mode.
          let landed = false
          try {
            landed = await verifySessionDeleted({
              listed: () => ctx.sessions.list.getSnapshot()?.byId?.[sessionId] !== undefined,
              // Called AS A METHOD: refresh() reads `this.manager`.
              refresh: async () => {
                await (ctx.sessions ).refresh?.()
              },
              sleep: (ms) => new Promise((resolve) => {
                window.setTimeout(() => { resolve() }, ms)
              }),
            })
          } catch {
            landed = false
          }
          if (!landed) {
            if (!stale()) fail(mapError(null, reason))
            return
          }
        }
        // 「是否仍是当前会话」必须在**请求完成时**重新核对：请求期间用户可能已经切到
        // 别的会话，用请求前算好的旧值会把新当前会话所在的抽屉收掉（2026-10-11）。
        // （宿主 >=0.2.2 没有 sessions.clear()，旧代的「清选中态」一步已随下限删除。）
        const wasCurrent = currentSessionIdOf(ctx.sessions.list.getSnapshot()) === sessionId
        // 过期结果（期间又发起过删除）只丢弃，不关别人的对话框、也不动状态。
        // Same for a result whose arm was disarmed and re-armed meanwhile:
        // the newer generation owns every UI/host action from here on.
        if (stale()) return
        closeDialog()
        // Repull the baseline so the deleted row disappears; called AS A METHOD
        // on ctx.sessions because refresh() reads `this.manager`.
        const sessions = ctx.sessions 
        try {
          await sessions.refresh?.()
        } catch (reason) {
          // 列表重拉失败只影响刷新，不代表删除失败 —— 单独 warn，也不许变成未处理 rejection。
          console.warn('[dsh-web-mobile] session list refresh after delete failed:', reason)
        }
        // 手机档抽屉里就是列表，删完当前会话顺手收起；桌面档的面板不得被收起（MOBILE_QUERY
        // 门保持）。只有抽屉**确实开着**才关：盲 toggle 会把已关的抽屉重新打开（2026-10-11）。
        const frame = getFrame()
        if (frame === null || frame.hasAttribute('data-sidebar-collapsed')) return
        if (wasCurrent && window.matchMedia(MOBILE_QUERY).matches) toggleDrawer(ctx)
      })

      host.appendChild(backdrop)
      backdrop.appendChild(card)
      dialogHost = { backdrop, card }
    }

    /** Show a non-destructive error card (session could not be resolved). */
    const showError = (message)=> {
      closeDialog()
      const host = document.body
      const backdrop = document.createElement('div')
      backdrop.dataset.mobileNav = 'delete-dialog-backdrop'
      const card = document.createElement('div')
      card.dataset.mobileNav = 'delete-dialog'
      card.setAttribute('role', 'dialog')
      card.setAttribute('aria-modal', 'true')
      card.innerHTML = `
        <div data-mobile-nav="delete-confirm-title">${sessionMenuEscapeHtml(navT('deleteSession'))}</div>
        <div data-mobile-nav="delete-error" role="alert">${sessionMenuEscapeHtml(message)}</div>
        <div data-mobile-nav="delete-confirm-actions">
          <button type="button" data-mobile-nav="delete-confirm-no">${sessionMenuEscapeHtml(navT('deleteConfirmNo'))}</button>
        </div>`
      card.querySelector('[data-mobile-nav="delete-confirm-no"]')?.addEventListener('click', closeDialog)
      // Same child-of-backdrop target guard as showDeleteDialog: error-card
      // taps must not bubble into the backdrop's close.
      backdrop.addEventListener('click', (event) => {
        if (event.target !== backdrop) return
        closeDialog()
      })
      const onKey = (event)=> {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          closeDialog()
        }
      }
      document.addEventListener('keydown', onKey, true)
      closeDialogOnKey = onKey
      host.appendChild(backdrop)
      backdrop.appendChild(card)
      dialogHost = { backdrop, card }
    }

    /** Show the partial-success warning card: logs moved, but the host
     *  reported warnings, so the outcome is NOT clean success. Same
     *  acknowledge-only shape as the error card; lists the warnings and
     *  points at the physical trash on the Host. */
    const showDeleteWarning = (warnings)=> {
      const message = navT('deletePartialWarning', { warnings: warnings.join(' ') })
      closeDialog()
      const host = document.body
      const backdrop = document.createElement('div')
      backdrop.dataset.mobileNav = 'delete-dialog-backdrop'
      const card = document.createElement('div')
      card.dataset.mobileNav = 'delete-warning'
      card.setAttribute('role', 'dialog')
      card.setAttribute('aria-modal', 'true')
      card.innerHTML = `
        <div data-mobile-nav="delete-confirm-title">${sessionMenuEscapeHtml(navT('deleteSession'))}</div>
        <div data-mobile-nav="delete-error" role="alert">${sessionMenuEscapeHtml(message)}</div>
        <div data-mobile-nav="delete-confirm-actions">
          <button type="button" data-mobile-nav="delete-confirm-no">${sessionMenuEscapeHtml(navT('deleteConfirmNo'))}</button>
        </div>`
      card.querySelector('[data-mobile-nav="delete-confirm-no"]')?.addEventListener('click', closeDialog)
      backdrop.addEventListener('click', (event) => {
        if (event.target !== backdrop) return
        closeDialog()
      })
      const onKey = (event)=> {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          closeDialog()
        }
      }
      document.addEventListener('keydown', onKey, true)
      closeDialogOnKey = onKey
      host.appendChild(backdrop)
      backdrop.appendChild(card)
      dialogHost = { backdrop, card }
    }

    /**
     * The clones injected into host menus. They are plugin-owned nodes inside
     * React-owned lists, so disposal must remove them explicitly — the host
     * never unmounts them on our behalf, and the click listener rides the clone
     * (issue #86: the old disposer left the node and its listener behind, and a
     * later tap went through showError on a dead anchor).
     */
    const injected = new Set()

    /** Inject the delete item into one open session menu (idempotent). */
    const injectInto = (menu)=> {
      if (menu.querySelector(`[${SESSION_DELETE_ITEM_MARKER}]`) !== null) return
      const template = menu.querySelector('[role="menuitem"]')
      // `?? null` collapses the optional chain so the guard is exact: the old
      // `wrap === undefined` arm was unreachable once `template === null` had
      // returned (issue #86).
      const wrap = template?.parentElement ?? null
      const viewport = menu.querySelector('[class*="_viewport"]')
      if (template === null || wrap === null || viewport === null) return
      const clone = wrap.cloneNode(true) 
      const button = clone.querySelector('[role="menuitem"]')
      if (button === null) return
      const icon = button.querySelector('[class*="_itemIcon"]')
      if (icon !== null) {
        icon.innerHTML = SESSION_DELETE_TRASH_SVG
        icon.style.color = SESSION_DELETE_DANGER_COLOR
      }
      // A template without a label span is an unknown shape: inject nothing
      // rather than ship a delete item that reads as the cloned host action.
      const label = button.querySelector('[class*="_itemLabel"]')
      if (label === null) return
      label.textContent = navT('deleteSession')
      label.style.color = SESSION_DELETE_DANGER_COLOR
      button.setAttribute('data-mobile-nav', 'session-delete')
      button.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        const captured = anchor
        // Close the host menu by toggling its anchor (React-owned state).
        captured?.button.click()
        try {
          if (captured === null) {
            showError(navT('deleteErrorResolve'))
            return
          }
          // 用录制点击时从行上读到的会话 id（`data-row-key` → DSHA 戳 → fiber）。
          // 读不到就报错，不再按标题/行序猜 —— 2026-10-07 实测那条路在 0.2.0-rc.2
          // 上会静默删到**另一个同名会话**（宿主把行包进 HoverCard 后 `:scope >` 取不到行，
          // rowIndex 变成 -1，于是永远取"第一个同名 id"）。
          const sessionId = captured.sessionId
          if (sessionId === null) {
            showError(navT('deleteErrorResolve'))
            return
          }
          showDeleteDialog(sessionId, captured.title)
        } catch (reason) {
          // Never fail silently: surface internal resolution errors instead of
          // leaving the tap with no visible result.
          console.error('[dsh-web-mobile] session delete failed:', reason)
          showError(navT('deleteErrorGeneric', {
            message: reason instanceof Error ? reason.message : String(reason),
          }))
        }
      })
      viewport.appendChild(clone)
      injected.add(clone)
    }

    /**
     * Inject into every open session menu. Blank (new-session) rows are
     * excluded: the host renders their title as the localized "New session"
     * label (`t("session.new")`) while the summary's `displayTitle` stays
     * empty, so the delete flow could never resolve them — the tap would
     * only end in a deleteErrorResolve card. A menu without the delete item
     * is the host's own look for those rows. Known ceiling: a normal session
     * manually titled exactly the host's "New session" label is mistaken for
     * a blank row and gets no delete item either (accepted trade-off; its
     * resolution itself would still work).
     */
    const injectAll = ()=> {
      // Drop references to clones the host already unmounted with its menu.
      for (const clone of injected) if (!clone.isConnected) injected.delete(clone)
      const blankLabel = wsT('session.new')
      for (const menu of document.querySelectorAll('[role="menu"]')) {
        if (!isSessionMenu(menu)) continue
        if (anchor !== null && anchor.title === blankLabel) continue
        injectInto(menu)
      }
    }
    const scheduleInject = ()=> {
      if (injectRaf !== 0) return
      injectRaf = requestAnimationFrame(() => {
        injectRaf = 0
        injectAll()
      })
    }

    /** Whether an id is a session this client knows (the fiber walk's filter). */
    const isKnownSessionId = (id)=> ctx.sessions.list.getSnapshot().byId[id] !== undefined

    /**
     * The row's ⋯ anchor button.
     *
     * 2026-10-07 (host 0.2.0-rc.2): a row now carries THREE buttons — the ⋯
     * (`aria-label="Session actions for …"`), `Archive session` and
     * `Pin session`. Reading `querySelector('button')` only worked because the ⋯
     * happened to come first; match it by its label and exclude the two row
     * actions instead of betting on document order.
     * @param row - the session row.
     * @returns the ⋯ button, or null when this row has none.
     */
    const menuButtonOf = (row)=> {
      const buttons = [...row.querySelectorAll('button')]
      const menuTrigger = buttons.find((candidate) =>
        candidate.getAttribute('aria-haspopup') === 'menu' || candidate.hasAttribute('aria-expanded'),
      )
      if (menuTrigger !== undefined) return menuTrigger
      const labelled = buttons.find((candidate) => {
        const label = candidate.getAttribute('aria-label') ?? ''
        return /session actions/i.test(label)
      })
      if (labelled !== undefined) return labelled
      const fallback = buttons.find((candidate) => {
        const label = candidate.getAttribute('aria-label') ?? ''
        return !/archive session|pin session/i.test(label)
      })
      return fallback ?? null
    }

    // Capture the ⋯ button click before React handles it, so the row/title/session
    // id are known when the portaled menu appears.
    //
    // The id comes off the row's React FIBER first (same proven path the
    // long-press navigation uses in drawer-close.ts:249). The old title/group
    // heuristic is kept only as a fallback: on 0.2.0-rc.2 the `_projectRow`
    // group header no longer sits inside `_groupSection`, so duplicate titles
    // (three rows all called 「你好」) could not be disambiguated and the delete
    // tap died with 「无法确定要删除的会话」.
    const onDocumentClick = (event)=> {
      const target = event.target 
      if (target === null) return
      const row = target.closest('[class*="_sessionRow"]')
      if (row === null) return
      const button = menuButtonOf(row)
      if (button === null) return
      const title = row.querySelector('[class*="_title"]')?.textContent?.trim() ?? ''
      const sessionId = rowSessionId(row)
      anchor = { button, title, sessionId }
      scheduleInject()
    }
    document.addEventListener('click', onDocumentClick, true)

    // Re-inject whenever a menu list mounts/updates (React recreates the list
    // on every open, so the injected node must follow).
    const observer = new MutationObserver((records) => {
      const inChatFlow = new Map()
      for (const record of records) {
        if (record.type !== 'childList') continue
        const target = record.target
        if (target === document.body) { scheduleInject(); break }
        if (!(target instanceof HTMLElement)) continue
        let insideChat = inChatFlow.get(target)
        if (insideChat === undefined) {
          insideChat = target.closest('[data-chat-flow]') !== null
          inChatFlow.set(target, insideChat)
        }
        if (insideChat) continue
        if (target.matches('[role="menu"]') || target.closest('[role="menu"]') !== null) {
          scheduleInject()
          break
        }
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })

    injectAll()
innerCleanup = () => {
      armAlive = false;
      document.removeEventListener('click', onDocumentClick, true)
      observer.disconnect()
      if (injectRaf !== 0) cancelAnimationFrame(injectRaf)
      closeDialog()
      // Remove the injected items (and with them their click listeners).
      for (const clone of injected) clone.remove()
      injected.clear()
      anchor = null
    };
    return () => {
      if (disposed) return;
      disposed = true;
      if (innerCleanup !== null) innerCleanup();
    }
  }, TOUCH_QUERY)
  return () => {
    stopGate();
    if (disposed) return;
    disposed = true;
    if (innerCleanup !== null) innerCleanup();
  };
}


// ---------------------------------------------------------------------------
// file-share.ts
// ---------------------------------------------------------------------------
/**
 * Mobile file sharing: a share entry on Files-tree file rows and in the
 * document preview header. Tapping it reads the file through the host's own
 * Remote (`remote.workspaceFiles.readBytes`, the call the preview itself
 * uses — authentication and workspace confinement stay host-owned) and hands
 * the File to `navigator.share`; platforms that cannot share files (Android
 * WebView among them) get a download instead. Decision logic lives in
 * components/file-share-core.ts (pure, unit-tested); the controls in
 * components/file-share-controls.tsx.
 *
 * Both entries ride OFFICIAL host 0.2.0 slots, no menu cloning:
 *   - `sidebar.right.tab.document.actions` (ui-sidebar-documentpreview):
 *     header toolbar contributions acting on the previewed file.
 *   - `sidebar.right.tab.files.actions` (ui-sidebar-files): the tree header;
 *     the entry there is invisible and only scopes the row decoration to its
 *     own tree (host rows carry no menu or per-row slot — see FilesRowShare).
 * On hosts that never declare these slots (≤0.1.x) `slots.inject` simply
 * keeps waiting, so the feature is inert there.
 *
 * Mobile-only: the registrations live inside installMobileEffect, so a
 * desktop / mouse-driven window never mounts either control, and a
 * wide→narrow transition registers them.
 */

/** The slice of the host Remote face this feature calls (dsh-api-workspace-files 0.2.0). */

/**
 * Install the mobile file-share entries.
 * @param ctx - client root context.
 */
function installFileShare(ctx){
  let innerCleanup = null;
  let disposed = false;
  // `remote.workspaceFiles` is not in the root inject list: a child fiber
  // waits for it, so hosts without the namespace stay a quiet no-op.
  ctx.inject(['slots', 'locale', 'remote', 'remote.workspaceFiles'], (scope) => {
    scope.effect(() => scope.locale.register(FILE_SHARE_NS, { en: FILE_SHARE_EN_LOCALE }), 'dsh-web-mobile: file-share dictionaries')

    const remote = scope.remote
    const englishT = compatMakeTranslator(FILE_SHARE_EN_LOCALE)
    const readFileRange = (sessionId, path, range, signal) =>
      remote.workspaceFiles.readBytes(sessionId, path, { range }, signal)
    const inject = () => ({
      readFileRange,
      t: englishT,
    })

    installMobileEffect(scope, 'dsh-web-mobile: file share', () => {
    disposed = false;
    innerCleanup = null;
      const stops = [
        scope.slots.inject('sidebar.right.tab.document.actions', () => scope.slots.register({
          name: 'sidebar.right.tab.document.actions',
          id: 'mobile-nav-file-share',
          order: 100,
          locale: FILE_SHARE_NS,
          inject,
        }, createFilePreviewShareButton({ readFileRange, t: englishT }))),
        scope.slots.inject('sidebar.right.tab.files.actions', () => scope.slots.register({
          name: 'sidebar.right.tab.files.actions',
          id: 'mobile-nav-file-share-rows',
          order: 100,
          locale: FILE_SHARE_NS,
          inject,
        }, createFilesRowShare({ readFileRange, t: englishT }))),
        scope.slots.inject('deliverables.file.actions', () => scope.slots.register({
          name: 'deliverables.file.actions',
          id: 'mobile-nav-file-deliverables',
          order: 100,
          locale: FILE_SHARE_NS,
          inject: () => ({}),
        }, createFileDeliveryActions())),
        scope.slots.inject('deliverables.review.file.actions', () => scope.slots.register({
          name: 'deliverables.review.file.actions',
          id: 'mobile-nav-file-deliverables-review',
          order: 100,
          locale: FILE_SHARE_NS,
          inject: () => ({}),
        }, createFileDeliveryActions())),
      ]
      // Native file actions (long-press image save etc.) when components.js
      // provides them; absent bridge = the installer's own no-op cleanup.
      if (typeof installNativeFileActions === 'function') {
        const stopNative = installNativeFileActions();
        if (typeof stopNative === 'function') stops.push(stopNative);
      }
      innerCleanup = () => {
        for (const stop of stops) stop()
      };
      return () => {
        if (disposed) return;
        disposed = true;
        if (innerCleanup !== null) innerCleanup();
      };
    })
  })
  return () => {
    if (disposed) return;
    disposed = true;
    if (innerCleanup !== null) innerCleanup();
  };
}


// ---------------------------------------------------------------------------
// file-viewer-compat.ts
// ---------------------------------------------------------------------------
/**
 * dsh-file-viewer open marker. The plugin renders a
 * <section class="dsfv-panel" data-conversation-composer-overlay> as a
 * conversation.view tab next to "对话"/"轨迹" (its own idempotent <style>
 * uses the stable `dsfv-` prefix — no CSS Modules). Detection keys on the
 * panel's own `.dsfv-panel` class, NOT on `data-conversation-composer-overlay`:
 * that attribute is the host conversation.view system's generic overlay flag
 * shared by every view tab (the built-in trajectory tab sets it too), so it
 * would false-positive the marker whenever any overlay is open. The marker
 * only reflects the file-viewer panel existing and serves the compat.css
 * mobile layout rules. Gesture takeover is a separate signal —
 * sidebar-swipe.ts reads the generic overlay attribute directly.
 * Idempotent like the other frame markers; dispose clears it when the tab
 * unmounts or on deactivation.
 * Scoped to the mobile branch because the reconciler only runs when the
 * mobile breakpoint is active (registerReconcileTasks installs it there).
 * (Port of community fork fix 2ff7976, re-scoped per design
 * 2026-09-06-conversation-overlay-takeover-design.md §4.1.)
 */
function createFileViewerMarkerTask(){
  return {
    name: 'file-viewer-open-marker',
    scopes: ['*'],
    ensure: () => {
      const frame = getFrame()
      if (frame === null) return
      const active = document.querySelector('.dsfv-panel') !== null
      if (active) {
        frame.setAttribute('data-file-viewer-open', '')
      } else if (frame.hasAttribute('data-file-viewer-open')) {
        frame.removeAttribute('data-file-viewer-open')
      }
    },
    dispose: () => {
      getFrame()?.removeAttribute('data-file-viewer-open')
    },
  }
}


// ---------------------------------------------------------------------------
// aionui-compat.ts
// ---------------------------------------------------------------------------
/** dsh-web-ui 兼容：explorer / preview 列的显隐标记与升起动画（同域同机制，合并一处）。 */
function installAionuiCompat(ctx){
  const cleanups = [];
  let disposed = false;
  const onceCleanup = (fn) => {
    let done = false;
    const wrapped = () => {
      if (done) return;
      done = true;
      fn();
      // Do not retain dead arm closures: every viewport re-arm pushes a new
      // cleanup, and the array must return to its baseline on each flip.
      const index = cleanups.indexOf(wrapped);
      if (index >= 0) cleanups.splice(index, 1);
    };
    return wrapped;
  };
  const stopExplorerGate = installMobileEffect(ctx, 'dsh-web-mobile: aionui explorer close marker', () => {
    const onChevronClick = (event) => {
      const target = event.target
      if (target === null || !target.closest('.aionui-collapse-chevron')) return
      getFrame()?.removeAttribute('data-aionui-explorer-open')
    }
    document.addEventListener('click', onChevronClick, true)
    const cleanup = onceCleanup(() => document.removeEventListener('click', onChevronClick, true));
    cleanups.push(cleanup);
    return cleanup;
  })

  const stopPreviewGate = installMobileEffect(ctx, 'dsh-web-mobile: preview sheet open marker', () => {
    const closePreview = ()=> {
      getFrame()?.removeAttribute('data-aionui-preview-open')
      getFrame()?.removeAttribute('data-mobile-preview-full')
    }

    // Temporarily spoof platform/userAgent/appVersion to Win32 desktop only
    // across the synchronous click tick, restoring immediately on the next
    // macrotask and preserving any foreign descriptors written in between.
    const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    const DESKTOP_APPVERSION = '5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    let restoreTimer= null
    const NAV_KEYS = ['platform', 'userAgent', 'appVersion']
    const savedNavigator = new Map()
    const restoreNavigator = ()=> {
      if (restoreTimer !== null) {
        window.clearTimeout(restoreTimer)
        restoreTimer = null
      }
      for (const [key, entry] of savedNavigator) {
        try {
          const current = Object.getOwnPropertyDescriptor(navigator, key)
          if (!current || current.value !== entry.spoofed) continue
          if (entry.previous === undefined) delete navigator[key]
          else Object.defineProperty(navigator, key, entry.previous)
        } catch { /* A locked property must not prevent restoring the others. */ }
      }
      savedNavigator.clear()
    }
    const spoofDesktop = ()=> {
      try {
        if (!savedNavigator.size) {
          const values = { platform: 'Win32', userAgent: DESKTOP_UA, appVersion: DESKTOP_APPVERSION }
          for (const key of NAV_KEYS) {
            const previous = Object.getOwnPropertyDescriptor(navigator, key)
            Object.defineProperty(navigator, key, { value: values[key], configurable: true })
            savedNavigator.set(key, { previous, spoofed: values[key] })
          }
        }
        if (restoreTimer !== null) window.clearTimeout(restoreTimer)
        restoreTimer = window.setTimeout(restoreNavigator, 0)
      } catch {
        restoreNavigator()
      }
    }

    const onTap = (event) => {
      const target = event.target 
      if (target === null) return
      const row = target.closest('[data-aionui-explorer-col] [class*="_treeRow"]')
      if (row === null) return
      if (row.querySelector('[class*="_treeArrow"]:not([class*="_treeArrowEmpty"])') !== null) return

      spoofDesktop()
      getFrame()?.setAttribute('data-aionui-preview-open', '')
    }
    const onCollapse = (event) => {
      const target = event.target 
      if (target === null) return
      if (target.closest('[data-aionui-preview-col] [class*="_panelCollapse"]') !== null) {
        closePreview()
      }
    }
    document.addEventListener('click', onTap, true)
    document.addEventListener('click', onCollapse, true)
    const cleanup = onceCleanup(() => {
      restoreNavigator()
      document.removeEventListener('click', onTap, true)
      document.removeEventListener('click', onCollapse, true)
    });
    cleanups.push(cleanup);
    return cleanup;
  })
  return () => {
    stopExplorerGate();
    stopPreviewGate();
    if (disposed) return;
    disposed = true;
    for (const cleanup of [...cleanups]) cleanup();
  };
}

function createPreviewCloseTask(){
  return {
    name: 'preview-close-sync',
    // Only acts when the suite hides the col via inline style. Deliberately
    // NOT scoped to data-aionui-preview-open: our own open marker is set
    // before the suite necessarily flips its inline visibility, so waking on
    // that marker would read the still-hidden style as a "suite close" and
    // immediately undo the file-row tap.
    scopes: ['style'],
    ensure: () => {
      const pv = document.querySelector('[data-aionui-preview-col]')
      if (pv === null) return
      if (pv.style.visibility === 'hidden') {
        getFrame()?.removeAttribute('data-aionui-preview-open')
        getFrame()?.removeAttribute('data-mobile-preview-full')
      }
    },
    dispose: () => {},
  }
}

function createSheetRiseTask(){
  const cols = ['[data-aionui-explorer-col]', '[data-aionui-preview-col]']
  const seen = new Map()
  // 每列**我们自己**启动的那一条 Animation。只记录自有的：宿主自己创建的动画
  // （第三方包/React 组件的 WAAPI）从不进这张表，因此也**永远不会被我们 cancel**。
  const own = new Map()
  // reduce 必须在**播放那一刻**读：用户中途改系统开关也要生效（CSS 的 animation:none
  // 管不到 WAAPI 造的动画，只能自己判）。
  const reduceMotion = ()=>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const cancelOwn = (sel)=> {
    const rec = own.get(sel)
    if (rec === undefined) return
    own.delete(sel)
    // cancel() 会让 finished 以一个 AbortError 拒绝，那条 promise 已经在 play 里吞掉。
    try { rec.anim.cancel() } catch { /* 已自然结束或已取消 */ }
  }
  /** 释放失效记录：元素已脱离文档，或该槽位已经换成别的节点。 */
  const sweep = ()=> {
    for (const sel of cols) {
      const rec = own.get(sel)
      if (rec === undefined) continue
      if (!rec.el.isConnected) { cancelOwn(sel); continue }
      const current = document.querySelector(sel)
      if (current !== null && current !== rec.el) cancelOwn(sel)
    }
  }
  const play = (sel, el)=> {
    // 同列重开：先取消上一条自有动画，避免两条 fill:backwards 叠在一起互相抢手态。
    cancelOwn(sel)
    if (reduceMotion()) return
    const anim = el.animate(
      [
        { opacity: 0, transform: 'translateY(28px)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 280, easing: 'cubic-bezier(.16, 1, .3, 1)', fill: 'backwards' },
    )
    own.set(sel, { el, anim })
    // 自然结束后把记录摘掉（避免表无限增长）；cancel 造成的拒绝在此静默。
    anim.finished.then(() => {
      if (own.get(sel)?.anim === anim) own.delete(sel)
    }).catch(() => {})
  }
  return {
    name: 'sheet-rise-replay',
    // 含树变更键 `*`：父容器被整体从祖父节点摘掉时，childList 的 target 是**祖父**，
    // 局部观察器收不到回调；改为复用 reconciler 的共享全树观察（frame-marker /
    // header-metrics / stats-line 已用同一通道）。代价由下面的便宜路径压住：没有自有动画、
    // 也没有目标列时，只做 2 次 querySelector 就返回，**不**读样式、**不**播放、**不**写 DOM。
    scopes: [
      '*',
      'style',
      'class',
      'data-aionui-explorer-open',
      'data-aionui-preview-open',
      'data-mobile-preview-full',
    ],
    ensure: () => {
      const els = cols.map((sel) => document.querySelector(sel))
      // 便宜路径：手上没有自有动画、两个槽位也都不在 ⇒ 立刻返回。
      if (own.size === 0 && els[0] === null && els[1] === null) return
      sweep()
      for (let i = 0; i < cols.length; i++) {
        const sel = cols[i]
        const el = els[i]
        // 槽位缺席：释放该列的所有权记录（旧实现直接 continue，记录会一直挂着）。
        // 刻意**不**动 seen ——「摘掉再挂回来是否重播」沿用既有语义，不做行为变更。
        if (el === null) { cancelOwn(sel); continue }
        const rec = own.get(sel)
        if (rec !== undefined && rec.el !== el) cancelOwn(sel)
        const visible = getComputedStyle(el).visibility === 'visible'
        const prev = seen.get(sel) ?? false
        if (visible && !prev) play(sel, el)
        seen.set(sel, visible)
      }
    },
    dispose: () => {
      // 停用/卸载：取消自己启动的动画（fill:backwards 的起手态否则会留在元素上）。
      for (const sel of cols) cancelOwn(sel)
      own.clear()
      seen.clear()
    },
  }
}


// ---------------------------------------------------------------------------
// preview-fullscreen.ts
// ---------------------------------------------------------------------------
function createPreviewFullscreenTask(t){
  let button= null
  const syncLabel = (target)=> {
    const full = getFrame()?.hasAttribute('data-mobile-preview-full') ?? false
    const label = t(full ? 'previewExitFullscreen' : 'previewFullscreen')
    if (target.getAttribute('aria-label') === label) return
    target.setAttribute('aria-label', label)
    target.title = label
  }
  const onClick = ()=> {
    getFrame()?.toggleAttribute('data-mobile-preview-full')
    if (button !== null) syncLabel(button)
  }
  return {
    name: 'preview-fullscreen-toggle',
    scopes: ['data-aionui-preview-open', 'data-mobile-preview-full'],
    ensure: () => {
      const col = document.querySelector('[data-aionui-preview-col]')
      if (col === null) return
      if (button === null) {
        button = document.createElement('button')
        button.type = 'button'
        button.dataset.mobileNav = 'preview-full-toggle'
        button.innerHTML = [
          '<svg class="dsh-web-mobile-full-in" viewBox="0 0 16 16" fill="none" aria-hidden="true">',
          '<path d="M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
          '</svg>',
          '<svg class="dsh-web-mobile-full-out" viewBox="0 0 16 16" fill="none" aria-hidden="true">',
          '<path d="M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
          '</svg>',
        ].join('')
        button.addEventListener('click', onClick)
      }
      syncLabel(button)
      if (button.parentElement !== col) col.appendChild(button)
    },
    dispose: () => {
      button?.remove()
      button = null
    },
  }
}


// ---------------------------------------------------------------------------
// stats-line.ts
// ---------------------------------------------------------------------------
// The official conversation status row (turns / steps / LLM time / TTFT /
// cache) has a hashed class, so the stylesheet cannot target it directly.
// Mark the exact row on narrow screens by text: a [class*=_root] that
// carries the metrics text and no composer input (textarea or the
// data-composer-input Lexical node; the composer card also ends in
// _root and can mention turns in its model line). The CSS then lays the
// marked row out as ONE horizontally scrolling line with every metric
// reachable.
// Hidden model options concatenate into strings like "LongCat-2.5Step 5".
// Neither the seat, its contents nor a wrapping slot is a metrics strip.
function overlapsModelSeat(el) {
  return el.closest('[data-seat-root]') !== null || el.querySelector('[data-seat-root]') !== null
}

// Recheck the cached strip too: a reused slot may now contain the picker.
function statsAnchorAlive(el){
  if (el === null || !el.isConnected || overlapsModelSeat(el)) return false
  if (el.closest('[data-phase]') === null) return false
  // The strip must stay inside the composer stack, but it need not be a
  // DIRECT child of it: 0.1.5 nests the status row (bOPqQW_root) under the
  // composer card wrapper (uV2eYG_root), so the marked element sits one level
  // deeper than on rc.2 hosts. Ancestry is still the right test — only the
  // marker's own subtree position changed, not its container relationship.
  return el.closest('[class*="_composerStack"]') !== null
}

// Which row in the composer stack is the TPS readout ("TPS 89.4 tok/s"), and
// whether it still needs our marker. Kept pure so the decision is testable
// without a DOM (the effect maps the real nodes onto this shape).
//
// It must NOT treat an already-marked row as "done". The marker is written on
// the very first fold, so skipping marked rows makes every later pass report
// "no readout" — which both drops the reading out of the pass key and stops the
// TPS side from re-folding at all: `maxWidth` then keeps the width measured
// before the reading (or the slot) changed. Found by the #194 review (three
// measured leaks: in-place text change, anchor resize, removed placeholder).
/** 读数文本的形状，**只此一份**：候选按 trim 后的起点锚定（pickTpsReadout），
 *  预筛只问「栈内有没有这种形状」（无需锚定，见 resolveTpsForKey）。 */
const STATS_LINE_TPS_TEXT_AT_START = /^TPS\s+\d/
const STATS_LINE_TPS_TEXT_ANYWHERE = /TPS\s+\d/
const pickTpsReadout = (candidates)=> {
  for (const [index, el] of candidates.entries()) {
    if (!STATS_LINE_TPS_TEXT_AT_START.test((el.textContent ?? '').trim())) continue
    // The readout is a bare text node holder; a row with children is a wrapper.
    if (el.children.length > 0) continue
    // No parent means the row is mid-teardown — a later candidate may be the
    // live one (the scan this replaced used to `continue` here too).
    if (el.parentElement === null) continue
    return { index, mark: el.getAttribute('data-mobile-nav') !== 'stats-tps' }
  }
  return { index: -1, mark: false }
}

/** TPS 折叠的定位结果（原在 createStatsLineTask 内部；2026-10-13 提到模块级，
 *  因为快路径的纯核 resolveTpsForKey 也要用这个形状）。 */

/**
 * 快路径上解析 TPS 那一段（2026-10-13，纯函数 + 注入 ⇒ 可数）。三级，能短路就短路：
 *
 *   ① 记得住的读数节点（上一趟折过的那个）仍活着 ⇒ **零查询**：直接拿它和它的实时文本。
 *      旧版每趟都在 key 比较**之前**跑 locateTps，而 locateTps 的第 134 行是
 *      `stack.querySelectorAll('div')` —— 把整个 composer 栈的 div 全materialize 出来，
 *      再对每个候选读一次 textContent（各自还要走整棵子树）。那是本效果仅存的每帧查询。
 *   ② 否则先用栈内文本做一次**零查询预筛**：文本里没有「TPS <数字>」⇒ 栈内不可能有读数
 *      （pickTpsReadout 只认这种形状、且要求节点是裸文本持有者）⇒ 判定缺席。
 *   ③ 预筛命中才做那条全栈查询（locate），把读数真正找出来。
 *
 * 返回 null = 本趟缺席（key 里写 'none'，并且「上一趟也缺席」成为一个**可跳过**的稳定态 ——
 * 旧版缺席时四个 stillFolded 恒 false，于是永不 skip、每帧白折一遍）。
 * @param remembered - 上一趟折过的读数（节点都还活着时），否则 null。
 * @param rememberedText - 那个节点的实时文本（只在 remembered 非 null 时被读）。
 * @param stackText - 栈内文本的读取器（只在需要预筛时才调用，零查询）。
 * @param locate - 唯一的查询步骤（全栈 div 查询）。
 * @returns 该用的读数，或 null 表示缺席。
 */
function resolveTpsForKey(
  remembered,
  rememberedText,
  stackText,
  locate,
){
  if (remembered !== null) return { el: remembered.el, reserve: remembered.reserve, live: rememberedText }
  if (!STATS_LINE_TPS_TEXT_ANYWHERE.test(stackText())) return null
  return locate()
}

/**
 * TPS 两个槽（读数 + 它的占位）是否已经在「本趟不需要再折」的定态（2026-10-13 抽出为纯函数，
 * 因为它正是「缺席即永不 skip」的修复点）。
 *
 * 关键：key 本趟已经**现读**了「在不在 + 读数文本」（见 resolveTpsForKey），所以
 *   · 本趟缺席时该问的是「上一趟也缺席吗」—— 是，则定态成立、这一趟可以跳；
 *   · 不能问「折过的读数节点还活着吗」：缺席时它必然是 null，旧版因此恒 false ⇒ 永不 skip ⇒
 *     每帧白折一遍（含 measure/write 那串强制同步布局）。
 * 本趟在、或上一趟在而这一趟不在（读数刚消失）都要真折，所以那两种情形仍按 liveness 判。
 * 环形那两个槽没有 presence 位（环缺席时 key 里没有它的盒子），不适用这条规则，保持原判据。
 * @param absentNow - 本趟是否缺席（key 里那一段是 'none'）。
 * @param absentBefore - 上一趟是否缺席（两个槽都是 null）。
 * @param tpsAlive - 上一趟折过的读数节点是否仍活着且带标记。
 * @param reserveAlive - 上一趟折过的占位 span 是否仍活着且带标记。
 * @returns 定态成立 ⇒ 允许这一趟跳过。
 */
function tpsSlotsSettled(
  absentNow,
  absentBefore,
  tpsAlive,
  reserveAlive,
){
  return absentNow ? absentBefore : tpsAlive && reserveAlive
}

function createStatsLineTask(coordinator){
  // React-owned nodes must never be relocated (issue #104): on unmount React
  // calls parent.removeChild(child) against the parent it rendered the node
  // into, so a node this task moved makes that throw NotFoundError and the
  // SlotErrorBoundary blanks the whole composer slot until a reload. The
  // offline-reconnect rebuild hits exactly this path. Both folded readouts
  // (context ring, TPS text) therefore STAY where React rendered them; the
  // visible slot is held by a plugin-owned placeholder element React does not
  // track, and the host node is absolutely positioned on top of it.
  // Coordinates refresh on every flush and on viewport resizes — the keyboard
  // changes layout without any DOM mutation to wake the reconciler.

  // The overlay must resolve against a positioned ancestor. The host rarely
  // positions these containers, so mark the expected one (CSS sets
  // position: relative for the marker, without !important so host styles stay
  // in charge) and let measureOverlay walk to whichever ancestor actually ends
  // up positioned — the math is self-consistent with any container.
  const ensurePositioned = (el, marker)=> {
    if (getComputedStyle(el).position === 'static') el.setAttribute('data-mobile-nav', marker)
  }
  const positionedAncestor = (el)=> {
    for (let node = el.parentElement; node !== null; node = node.parentElement) {
      if (getComputedStyle(node).position !== 'static') return node
    }
    return null
  }
  // An overlay whose geometry has been measured but not yet written. The split
  // is what lets a pass read every rectangle it needs before it writes any
  // style: interleaving reads and writes is what forced a synchronous layout
  // after each write (measured 3 per pass, issue #194).
    // The TPS fold after its read phase: the readout element, its measured
  // overlay (null when no positioned ancestor exists), and the placeholder
  // width the readout's max-width has to mirror.
    // The TPS fold after its locate phase: the readout, its placeholder, and the
  // reading text as it stands right now (the text is part of the pass key, so a
  // changed number always forces a re-fold). The shape itself is lifted to
  // module scope (`TpsLocated`) because the fast path's pure core needs it too.
  // The ring fold: its readout, the placeholder that reserves its slot, and the
  // measured overlay (null when no positioned ancestor exists).
    const measureOverlay = (host, reserve)=> {
    const container = positionedAncestor(host)
    if (container === null) return null
    const box = reserve.getBoundingClientRect()
    const base = container.getBoundingClientRect()
    // Center the host on its slot vertically, not top-align it. Measured
    // 2026-09-29 (issue #140 acceptance): the 20px ring top-aligned on its
    // 16px reserve hung its center at y=793 while the neighbouring keys sit
    // at 789-791 — reported as「不与其他小UI对齐」. Centering is a no-op for
    // same-height overlays (the 0.1.5/0.1.6 TPS text) and aligns the ring
    // with the cluster. hostRect is read BEFORE the style write below; its
    // height does not depend on top/left, so the math is stable across flushes.
    const hostRect = host.getBoundingClientRect()
    return {
      host,
      left: box.left - base.left - container.clientLeft,
      top: box.top - base.top - container.clientTop - (hostRect.height - box.height) / 2,
    }
  }
  const writeOverlay = (measured)=> {
    const styled = measured.host 
    if (styled.style.left !== `${measured.left}px`) styled.style.left = `${measured.left}px`
    if (styled.style.top !== `${measured.top}px`) styled.style.top = `${measured.top}px`
  }

  // The composer root renders the TPS readout ("TPS 89.4 tok/s") as its own
  // row BELOW the status strip; fold it into the strip so every metric sits
  // on one line. Idempotent: the placeholder's text mirrors the readout and
  // the readout itself is overlaid on the placeholder's box.
  //
  // Locate half — queries and text only, NO geometry. It runs only when the pass
  // has already decided there may be something to write: the pass key's cheap
  // parts (anchor box + ring reserve box) are computed first, and the TPS part
  // goes through the three-tier short circuit in resolveTpsForKey (remembered
  // readout / zero-query pre-filter / real query). So a pass whose key did not
  // change reads no rectangle here and, in the common case, runs no query either.
  const locateTps = (stats)=> {
    const stack = stats.closest('[class*="_composerStack"]')
    if (stack === null) return null
    let reserve = stats.querySelector(':scope > [data-mobile-nav="stats-tps-reserve"]')
    const candidates = [...stack.querySelectorAll('div')]
    const picked = pickTpsReadout(candidates)
    if (picked.index < 0) return null
    const el = candidates[picked.index]
    if (el === undefined) return null
    if (reserve === null) {
      reserve = document.createElement('span')
      reserve.setAttribute('data-mobile-nav', 'stats-tps-reserve')
      reserve.setAttribute('aria-hidden', 'true')
      stats.appendChild(reserve)
    }
    const live = el.textContent ?? ''
    if (reserve.textContent !== live) reserve.textContent = live
    if (picked.mark) el.setAttribute('data-mobile-nav', 'stats-tps')
    const tpsRow = el.parentElement
    if (tpsRow === null) return null
    ensurePositioned(tpsRow, 'stats-tps-row')
    return { el, reserve, live }
  }
  // Measure half — geometry reads only, no style writes, and no queries either:
  // it works on whatever locateTps already resolved.
  const measureTps = (located)=> {
    const { el, reserve } = located
    const measured = measureOverlay(el, reserve)
    // The strip's last child is the flex shrink group: mirror whatever width
    // the placeholder settled on so the overlay clips with the same ellipsis
    // instead of overlapping the neighbouring group. Measured inside the SAME
    // read phase as the overlay boxes above — this read used to run after the
    // left/top write and forced a second synchronous layout.
    return { el, measured, width: reserve.getBoundingClientRect().width }
  }
  // Write half — touches styles only.
  const writeTps = (fold)=> {
    if (fold.measured !== null) writeOverlay(fold.measured)
    const styled = fold.el 
    const maxWidth = `${fold.width}px`
    if (styled.style.maxWidth !== maxWidth) styled.style.maxWidth = maxWidth
  }
  // 2026-09-23（店主最终确认）：**环要、百分比数字不要** —— 环显示在输入框行
  // 的右簇（模型/麦克风旁），CSS 用 font-size:0 只留环、隐掉 "45%" 文本；统计条
  // 拿满整宽。与 moveTps 同款 overlay：环留在 React 渲染的 dock 原位，插件自建
  // 占位 span 顶住右簇槽位（16px 环 + 2px 边距，行 gap 补足余量）。
  // 环读数的选取判据：dock 里第一个「不含统计条 + 文本带百分比」的子节点。
  // 单独提出来是要让快路径的身份校验与 measureRing 用**同一条**判据 —— 两处漂移就会漏掉
  // 被 React 换掉的那个环（见 ringIdentitySettled）。
  const measureRing = (stats)=> {
    const located = locateRing(stats)
    if (located === null) return null
    const { dock, ring } = located
    const stack = stats.closest('[class*="_composerStack"]')
    const row = stack?.querySelector('[data-composer-card] [class*="_row"] [class*="_trailing"]')
      ?? document.querySelector('[data-composer-card] [class*="_row"] [class*="_trailing"]')
    if (row === null) return null
    let reserve = row.querySelector(':scope > [data-mobile-nav="stats-ring-reserve"]')
    const primary = row.querySelector(':scope > [class*="_primary"]')
    if (reserve === null) {
      reserve = document.createElement('span')
      reserve.setAttribute('data-mobile-nav', 'stats-ring-reserve')
      row.insertBefore(reserve, primary)
    } else if (
      primary === null ? row.lastElementChild !== reserve : reserve.nextElementSibling !== primary
    ) {
      // React rebuilt the row and shuffled its children around our
      // placeholder: put the reserved slot back at the anchor position.
      row.insertBefore(reserve, primary)
    }
    if (ring.getAttribute('data-mobile-nav') !== 'stats-ring') {
      ring.setAttribute('data-mobile-nav', 'stats-ring')
    }
    ensurePositioned(dock, 'stats-ring-dock')
    return { ring, reserve, measured: measureOverlay(ring, reserve) }
  }
  // Slow path only (re-anchoring after React rebuilt the marker): measure and
  // write each fold on its own. The hot fast path in mark() below does not use
  // these; its own per-pass bound is documented there.
  //
  // Do not carry that bound over to the slow path — it does not hold here, and
  // this used to claim it did. Each wrapper keeps a write→read boundary of its
  // own: moveTps mirrors the reading into the placeholder before measuring it
  // (inherent — the slot width cannot be measured until the text is in it), and
  // measureRing re-inserts the placeholder before measuring when React shuffled
  // it. relayoutNow() runs both, so it can force two layouts in one pass. Each
  // wrapper alone forces at most one.
  const moveTps = (stats)=> {
    const located = locateTps(stats)
    if (located !== null) writeTps(measureTps(located))
  }
  const moveRing = (stats)=> {
    const fold = measureRing(stats)
    if (fold !== null && fold.measured !== null) writeOverlay(fold.measured)
  }
  let viewportHandler= null
  // The keyboard animation drives visualViewport.resize once per frame, and the
  // two folds below read rects and write styles (forced synchronous layout), so
  // one event per frame meant one overlay pass per frame. Coalesce every event
  // in a frame into a single pass, and skip the pass entirely when the anchor
  // box did not move. Measured 2026-10-09 on Android 16 WebView: opening the
  // drawer went from a 58ms long task to none. A React rebuild that re-creates
  // the TPS readout at the same box is still re-folded by mark()'s own fast
  // path, which runs on every tree mutation (scopes: the tree key).
  let relayoutRaf = 0
  let relayoutKey = ''
  // The ring overlay's visual anchor is its reserve span, and that span lives in
  // the composer card's trailing lane — NOT in the dock the stats strip sits in.
  // The lane re-lays out on its own: measured 2026-10-11 on a live host session
  // (393×844, a running turn), turning the send button into 「Stop generating +
  // Steer message」 moved the reserve 310px -> 265px while the strip's own box did
  // not move at all. A skip key built only from the strip box therefore skipped
  // the pass, the ring kept its stale left/top and painted 45px off its slot —
  // right on top of the Stop button (report: 「发送键旁边两个蓝色控件叠在一起」).
  // So the reserve's box is part of both skip keys. The task's own rule is that a
  // SKIPPED pass runs no query, so the fast path keys off the CACHED reserve
  // element it folded last time instead of re-querying it: one extra rect read,
  // still before any write and in the same read phase as the strip's own read, so
  // it forces no additional layout. A rebuilt or detached reserve reads as a
  // different box (or 0×0) and therefore forces the re-fold, which is intended.
  const ringReserveBoxKey = (reserve)=> {
    if (reserve === null) return 'none'
    const box = reserve.getBoundingClientRect()
    return `${Math.round(box.left)}:${Math.round(box.top)}:${Math.round(box.width)}`
  }
  let stopViewportCoordinator = null
  let visibleBandHandler = null
  const readRelayout = ()=> {
    const anchor = document.querySelector('[data-mobile-nav="stats"]')
    if (anchor === null) return null
    const rect = anchor.getBoundingClientRect()
    // The resize path may run before any mark() fold, so it resolves the ring
    // reserve by query here; only the fast path is bound by the no-query rule.
    const ringReserve = stillFolded(foldedRingReserve, 'stats-ring-reserve')
      ? foldedRingReserve
      : document.querySelector('[data-mobile-nav="stats-ring-reserve"]')
    const key = `${Math.round(rect.left)}:${Math.round(rect.top)}:${Math.round(rect.width)}:${Math.round(rect.height)}|${ringReserveBoxKey(ringReserve)}`
    if (key === relayoutKey) return null
    // Pure read fast-path when overlays are already folded and positioned,
    // avoiding DOM writes during the coordinator's READ phase.
    let tps = null
    const tpsAlive = stillFolded(foldedTps, 'stats-tps') && stillFolded(foldedTpsReserve, 'stats-tps-reserve')
    if (tpsAlive && foldedTps !== null && foldedTpsReserve !== null && foldedTpsReserve.textContent === (foldedTps.textContent ?? '')) {
      tps = measureTps({ el: foldedTps, reserve: foldedTpsReserve, live: foldedTps.textContent ?? '' })
    } else {
      const tpsStack = anchor.closest('[class*="_composerStack"]')
      const located = resolveTpsForKey(null, '', () => tpsStack?.textContent ?? '', () => locateTps(anchor))
      if (located !== null) tps = measureTps(located)
    }
    let ring = null
    if (stillFolded(foldedRing, 'stats-ring') && ringReserve !== null && ringReserve.isConnected) {
      ring = { ring: foldedRing, reserve: ringReserve, measured: measureOverlay(foldedRing, ringReserve) }
    } else {
      ring = measureRing(anchor)
    }
    return { key, tps, ring }
  }
  const writeRelayout = (plan)=> {
    if (!plan) return
    relayoutKey = plan.key
    if (plan.tps !== null) writeTps(plan.tps)
    if (plan.ring !== null && plan.ring.measured !== null) writeOverlay(plan.ring.measured)
  }
  const relayoutNow = ()=> {
    writeRelayout(readRelayout())
  }
  const relayout = ()=> {
    if (relayoutRaf !== 0) return
    relayoutRaf = requestAnimationFrame(() => {
      relayoutRaf = 0
      relayoutNow()
    })
  }
  // Candidate C state: the key the last completed fold was keyed on, and the
  // elements it folded. See the fast path in mark() below.
  let fastKey = ''
  let foldedTps= null
  let foldedTpsReserve= null
  let foldedRing= null
  let foldedRingReserve= null
  const stillFolded = (el, marker)=>
    el !== null && el.isConnected && el.getAttribute('data-mobile-nav') === marker
  /**
   * 环形读数是否还是上一趟折过的**同一个节点**（零查询：只扫 dock 的 children，与
   * measureRing 共用 isRingCandidate）。
   *
   * 为什么 liveness 不够（#194 的坑）：React 换掉环时旧节点**可能仍然连着**、marker 也还在，
   * stillFolded 完全看不出来 —— 而新节点没有我们的 inline left/top，不重折就会停在错位置。
   * 旧版是靠「TPS 缺席 ⇒ 永不 skip」这条副作用顺带兜住的（那份每帧空转正是 2026-10-13 要
   * 修掉的东西），所以「缺席也能 skip」之后必须自己验一次身份；顺带把 TPS 在场时的同一个
   * 漏洞也堵上（那时旧版同样看不出来，只是没人碰过）。
   */
  const ringIdentitySettled = (stats)=> {
    const located = locateRing(stats)
    // 认不出 dock（宿主结构变了）：宁可不 skip。
    if (located === null) return false
    return located.ring === foldedRing
  }
  const mark = ()=> {
    // Keyboard open/close and viewport rotations relayout the composer without
    // any DOM mutation, so the overlays need their own re-layout channel.
    if (viewportHandler === null && stopViewportCoordinator === null) {
      if (coordinator && typeof coordinator.register === 'function') {
        const participant = {
          events: ['resize', 'vv-resize'],
          read: readRelayout,
          write: writeRelayout,
        }
        stopViewportCoordinator = coordinator.register(participant)
        if (typeof VISIBLE_BAND_EVENT === 'string') {
          visibleBandHandler = () => { coordinator.schedule(participant) }
          document.addEventListener(VISIBLE_BAND_EVENT, visibleBandHandler)
        }
      } else {
        viewportHandler = relayout
        window.addEventListener('resize', relayout)
        window.visualViewport?.addEventListener('resize', relayout)
        if (typeof VISIBLE_BAND_EVENT === 'string') {
          visibleBandHandler = relayout
          document.addEventListener(VISIBLE_BAND_EVENT, visibleBandHandler)
        }
      }
    }
    // Fast path: the marked strip usually survives React rebuilds between
    // tokens; re-verifying the anchor is O(1) while the full-tree hunt below
    // grows with the conversation. moveTps still re-runs so a rebuilt TPS
    // readout is re-folded.
    const anchor = document.querySelector('[data-mobile-nav="stats"]')
    if (anchor !== null && statsAnchorAlive(anchor)) {
      // Read—write separation (candidate B): every rectangle both folds need is
      // measured BEFORE either fold writes a style. Interleaving them (write
      // left/top, then read the placeholder width, then read the ring's boxes)
      // forced a synchronous layout after each write — three per pass. After the
      // split the only write still followed by a geometry read is locateTps'
      // placeholder-text mirror, and that one is inherent: the slot width can
      // only be measured once the reading is in it (true before #194 too). So a
      // pass with an unchanged reading forces one layout, a changed reading
      // forces two — down from three, not to zero.
      //
      // Skip-when-unchanged (candidate C): when the anchor box AND the TPS
      // reading are both unchanged there is nothing to write, so the pass skips
      // the ring query, every geometry read and every style write. The key is
      // read before anything is written, so it costs no extra layout. The
      // remembered fold targets are then re-checked for liveness, because React
      // replaces these readouts on rebuild: a marker left on a disconnected node
      // must force a fresh fold, which the unconditional fast path used to
      // provide for free — dropping that check would leave a rebuilt readout
      // unfolded on screen.
      //
      // 2026-10-13 两处修正（都在下面就地注明）：
      //   ① TPS 那一段的解析改成三级短路 —— 旧版在 key 比较**之前**无条件跑 locateTps，
      //      而它是本效果仅存的每帧全栈查询；
      //   ② TPS 缺席不再让跳过判定恒 false（旧版缺席时每帧白折一遍）。
      // 环形的两个 liveness 门一个字没动（#194 的三条实测泄漏靠它们兜）。
      const rect = anchor.getBoundingClientRect()
      const box = `${Math.round(rect.left)}:${Math.round(rect.top)}:${Math.round(rect.width)}:${Math.round(rect.height)}`
      // 2026-10-13（本效果仅存的每帧查询）：TPS 那一段改成三级短路解析 —— 记得住的读数
      // 节点还活着就零查询读它的文本；否则先用栈内文本做零查询预筛；只有预筛命中才做
      // locateTps 里那条 `stack.querySelectorAll('div')`（详见 resolveTpsForKey）。
      const tpsAlive = stillFolded(foldedTps, 'stats-tps')
      const tpsReserveAlive = stillFolded(foldedTpsReserve, 'stats-tps-reserve')
      const rememberedTps = tpsAlive && tpsReserveAlive && foldedTps !== null && foldedTpsReserve !== null
        ? { el: foldedTps, reserve: foldedTpsReserve, live: '' }
        : null
      const tpsStack = anchor.closest('[class*="_composerStack"]')
      const located = resolveTpsForKey(
        rememberedTps,
        foldedTps?.textContent ?? '',
        () => tpsStack?.textContent ?? '',
        () => locateTps(anchor),
      )
      const key = `${box}|${located === null ? 'none' : located.live}|${ringReserveBoxKey(foldedRingReserve)}`
      // 2026-10-13：TPS 两个槽的 liveness 门改成「与 key 里那一段一致」—— key 本趟已经
      // **现读**了「在不在 + 读数文本」，所以「本趟缺席且上一趟也缺席」是一个稳定态、
      // 不该再 veto（旧版这两个 stillFolded 在缺席时恒 false ⇒ 永不 skip、每帧白折一遍）。
      // 判据本身抽成纯函数 tpsSlotsSettled，好让这条修复被测试直接钉住。
      // 环形那两个槽没有 presence 位（环缺席时 key 里没有它的盒子），保持原样：缺席时
      // 宁可不 skip，也不能漏掉「环新出现」的那一趟。
      const tpsSettled = tpsSlotsSettled(
        located === null,
        foldedTps === null && foldedTpsReserve === null,
        stillFolded(foldedTps, 'stats-tps'),
        stillFolded(foldedTpsReserve, 'stats-tps-reserve'),
      )
      if (
        key === fastKey &&
        tpsSettled &&
        stillFolded(foldedRing, 'stats-ring') &&
        // 身份校验放在最后：它只在前四条都过（= 真要跳过了）时才需要跑，而它要扫一遍 dock
        // 的 children。零查询，但不该在流式那种「key 每趟都变」的路上白跑。
        ringIdentitySettled(anchor) &&
        stillFolded(foldedRingReserve, 'stats-ring-reserve')
      ) {
        return
      }
      fastKey = key
      // 真折这一趟：合成路径（el 就是上一趟折过的那个节点）按老路径再解析一次，把镜像文本 /
      // 标记 / 占位定位这些副作用做到位 —— 这一趟的开销与旧版完全相同（旧版每趟都解析）；
      // 预筛真查到的那种直接复用，不重复查询。
      const foldTps = located !== null && located.el === foldedTps ? locateTps(anchor) : located
      const tps = foldTps === null ? null : measureTps(foldTps)
      const ring = measureRing(anchor)
      if (tps !== null) writeTps(tps)
      if (ring !== null && ring.measured !== null) writeOverlay(ring.measured)
      foldedTps = foldTps === null ? null : foldTps.el
      foldedTpsReserve = foldTps === null ? null : foldTps.reserve
      foldedRing = ring === null ? null : ring.ring
      foldedRingReserve = ring === null ? null : ring.reserve
      // Re-key with the reserve we just folded: the key above was built before the
      // fold existed, so it could only say 'none' on the first pass — leaving the
      // next (unchanged) pass to re-fold once for nothing. Re-keying here keeps the
      // 「unchanged ⇒ skip」 invariant from the very first pass on.
      fastKey = `${box}|${located === null ? 'none' : located.live}|${ringReserveBoxKey(foldedRingReserve)}`
      return
    }
    // Stale marker on a node that left the composer stack/phase context:
    // drop it so the slow path can re-anchor cleanly.
    anchor?.removeAttribute('data-mobile-nav')
    // Scope decision: the status row is a DESCENDANT of the composer stack,
    // not necessarily its child. On rc.2 hosts it is a direct child (its own
    // `_root`); on 0.1.5 the composer card wrapper (uV2eYG_root) sits between
    // the stack and the row (bOPqQW_root), so requiring a direct child made
    // the hunt permanently miss and the strip was never marked (measured: row
    // present at 16,814 carrying "8 turns 582 steps · 103 tok/s" while
    // [data-mobile-nav="stats"] was absent). Body blocks outside the stack are
    // still skipped by the containment test below.
    const stack = document.querySelector('[class*="_composerStack"]')
    if (stack === null) return
    // Prefer the official host stats container marker first so third-party
    // dock widgets mentioning "steps" or "LLM" are never misclassified.
    const officialStats = stack.querySelector('[data-composer-stats]')
    if (officialStats !== null && !overlapsModelSeat(officialStats) && officialStats.querySelector('textarea, [data-composer-input]') === null) {
      officialStats.setAttribute('data-mobile-nav', 'stats')
      moveTps(officialStats)
      moveRing(officialStats)
      return
    }
    for (const selector of ['[class*="_root"]', '[data-slot]']) {
      for (const root of stack.querySelectorAll(selector)) {
        if (root.matches('[data-testid="todo-panel"], [data-queue-strip]') || overlapsModelSeat(root)) continue
        const buttons = root.querySelectorAll('button')
        if (buttons.length > 0 && ![...buttons].every((button) => button.getAttribute('aria-haspopup') !== null)) continue
        const text = root.textContent ?? ''
        if (!/\b\d+\s*(turns?|steps?)\b|\d+\s*[\u8f6e\u6b65]/i.test(text)) continue
        if (root.querySelector('textarea, [data-composer-input]') !== null) continue
        root.setAttribute('data-mobile-nav', 'stats')
        moveTps(root)
        moveRing(root)
        return
      }
    }
  }
  // Scope decision: TPS readout updates are text mutations in the composer
  // stack, in BOTH shapes -- React rebuilding the readout node (childList, the
  // tree key) and React rewriting the text in place (characterData, the text
  // key exported as TEXT_MUTATION_SCOPE). Both are declared: dropping either
  // stops the readout from being re-folded. A subtree observer would need one
  // per container, so the shared full-tree observer keeps its expensive scan.
  return {
    name: 'stats-line',
    scopes: ['*', 'characterData'], // TEXT_MUTATION_SCOPE
    ensure: mark,
    dispose: () => {
      // Hand the official layout back: drop every marker (the strip loses its
      // one-line layout, ring/TPS overlays return to static flow) and remove
      // the plugin-owned placeholders.
      if (relayoutRaf !== 0) {
        cancelAnimationFrame(relayoutRaf)
        relayoutRaf = 0
      }
      relayoutKey = ''
      if (stopViewportCoordinator !== null) {
        stopViewportCoordinator()
        stopViewportCoordinator = null
      }
      if (visibleBandHandler !== null) {
        if (typeof VISIBLE_BAND_EVENT === 'string') {
          document.removeEventListener(VISIBLE_BAND_EVENT, visibleBandHandler)
        }
        visibleBandHandler = null
      }
      if (viewportHandler !== null) {
        window.removeEventListener('resize', viewportHandler)
        window.visualViewport?.removeEventListener('resize', viewportHandler)
        viewportHandler = null
      }
      for (const el of document.querySelectorAll('[data-mobile-nav="stats-ring"], [data-mobile-nav="stats-tps"]')) {
        const styled = el 
        styled.style.left = ''
        styled.style.top = ''
        styled.style.maxWidth = ''
      }
      for (const key of ['stats', 'stats-ring', 'stats-ring-dock', 'stats-tps', 'stats-tps-row']) {
        for (const el of document.querySelectorAll(`[data-mobile-nav="${key}"]`)) {
          el.removeAttribute('data-mobile-nav')
        }
      }
      for (const el of document.querySelectorAll('[data-mobile-nav="stats-ring-reserve"], [data-mobile-nav="stats-tps-reserve"]')) {
        el.remove()
      }
    },
  }
}


// ---------------------------------------------------------------------------
// plugin-card-tap.ts
// ---------------------------------------------------------------------------
/**
 * 插件管理页：整卡 / 整行可点（2026-10-07 店主报障）。
 *
 * 症状：点卡片只有那行**加黑标题**能打开详情，描述/图标/留白点了没反应。
 *
 * 根因（读宿主 `dsh-client-ui-plugin-manager` 源码 + 真机截图取证）：宿主只把标题
 * 渲染成 `<button aria-label=打开…详情>`，且自己带了一层 stretched-link
 * （`.cardOpen:after{position:absolute;inset:0}` 配 `.cardLink{position:relative}`）；
 * 但卡片 DOM 顺序是 `icon → titleRow(button) → cardDesc`，描述是个 `-webkit-box`
 * 盒子，**绘制在覆盖层之后**，于是描述整块把点击吃掉。真机上给覆盖层补 `z-index`
 * 抬升仍不生效（本文件所在的同一批修复里试过），所以这里改走**行为级**：
 * 在捕获期把「卡片内、且不在任何交互控件上」的点击转发给那颗打开按钮。
 *
 * 与 CSS 的分工：layout.css.ts 里那组 `li[data-plugin-*] …::after` 规则保留
 * （负责悬停视觉与桌面浏览器上的 stretched-link 语义），点击的**确定性**由本效果保证。
 * 桌面档由 installMobileEffect 门控 ⇒ 鼠标环境零影响。
 *
 * 2026-10-08 补第三种根（店主截图：「官方」组里**从「终端」起**的四张点不动，之前四张正常）：
 * 宿主的「官方」组是两类卡拼起来的 —— `official.map(packageCard)` 出 `li[data-plugin-package]`，
 * `ledger.items.map(ItemCard)` 出 **`li[data-plugin-item]`**（`plugins.item` 槽的条目）。
 * 两类卡的标题按钮都由同一个 `CardHead` 渲染（class 同样含 `cardOpen`），只是 item 卡没有
 * 开关/徽标，所以症状看起来像「有开关的能点、没开关的不能点」。PLUGIN_CARD_SELECTOR 选择器当初漏了后者。
 */

/**
 * 插件管理页条目根节点（宿主三种稳定标记）：
 * `li[data-plugin-package]` 包卡片、`li[data-plugin-row]` 包详情里的行、
 * `li[data-plugin-item]` 官方 item 卡（`plugins.item` 槽）。
 */
const PLUGIN_CARD_SELECTOR = 'li[data-plugin-package], li[data-plugin-row], li[data-plugin-item]'

/** 条目里唯一能打开详情的按钮（卡片 `cardOpen` / 行式 `rowOpen`）。 */
const PLUGIN_CARD_OPEN_SELECTOR = 'button[class*="_cardOpen"], button[class*="_rowOpen"]'

/**
 * 条目内其它交互件：一律不抢。
 * `[role="switch"]` 是宿主 Switch 的既有半区；其余是防御（后代可能新增控件）。
 */
const PLUGIN_CARD_INTERACTIVE_SELECTOR = 'button, a, input, select, textarea, label, summary, [role="switch"], [role="button"], [role="tab"], [role="checkbox"], [role="menuitem"], [role="radio"], [contenteditable="true"]'

/**
 * Install the capture-phase click forwarder for plugin-manager entries.
 * @param ctx - client root context.
 */
function installPluginCardTap(ctx){
  let innerCleanup = null;
  let disposed = false;
  const stopGate = installMobileEffect(ctx, 'dsh-web-mobile: plugin card tap', () => {
    disposed = false;
    innerCleanup = null;
    const onClick = (event)=> {
      if (event.defaultPrevented) return
      const target = event.target
      if (!(target instanceof Element)) return
      const card = target.closest(PLUGIN_CARD_SELECTOR)
      if (card === null) return
      const open = card.querySelector(PLUGIN_CARD_OPEN_SELECTOR)
      if (!(open instanceof HTMLButtonElement)) return
      if (open.disabled || open.getAttribute('aria-disabled') === 'true') return
      const decision = decidePluginCardTap({
        insideOpen: open.contains(target),
        onInteractive: target.closest(PLUGIN_CARD_INTERACTIVE_SELECTOR) !== null,
      })
      if (decision === 'ignore') return
      event.preventDefault()
      event.stopPropagation()
      open.click()
    }
    document.addEventListener('click', onClick, true)
innerCleanup = () => document.removeEventListener('click', onClick, true);
    return () => {
      if (disposed) return;
      disposed = true;
      if (innerCleanup !== null) innerCleanup();
    }
  })
  return () => {
    stopGate();
    if (disposed) return;
    disposed = true;
    if (innerCleanup !== null) innerCleanup();
  };
}


// ---------------------------------------------------------------------------
// installed-list.ts
// ---------------------------------------------------------------------------
// Market「installed」列表行的内联样式效果——2026-10-12 由 src/client/index.tsx
// 逐字搬运（P3：组装根只留组装 + 调用）。搬运不改语义：写前比较、按所有权释放的
// 账本、rAF 合帧与「flush 时复查断点」全部原样保留。

// Hard-fix the installed-plugins list text layout: the host market UI
// injects its own CSS after this plugin's stylesheet, so CSS overrides can
// be beaten. Inline !important styles win over every external rule. Keep
// the selector on outer rows only; irowActions/irowTrailing are nested
// flex containers and must retain the market's own action geometry.
//
// 2026-10-11：apply() 原每次 flush 无条件重写 !important（值没变也让样式失效），clear() 原裸
// removeProperty 一批属性、连宿主的内联样式一起删；现在写前比较、释放只回收本效果写过的值。
// 2026-10-12：行内目标（行 / 首个子节点 / spec / nm）原先在 apply 与 clear 里各写一遍遍历，
// 现将「写哪个元素、写哪些属性」收敛成下面那张 rowTargets 表——apply 按它写、clear 按同一张表
// 释放，将来加目标元素只改表里的一条。
function installInstalledListRows(ctx){
  let innerCleanup = null;
  let disposed = false;
  ctx.effect(() => {
    const mq = window.matchMedia(MOBILE_QUERY)
    const rowSelector = '[class*="_irow"]:not([class*="_irowActions"]):not([class*="_irowTrailing"])'
    const TEXT= { 'white-space': 'nowrap', 'overflow': 'hidden', 'text-overflow': 'ellipsis', 'max-width': '100%' }
    const firstVisibleChild = (row) => {
      for (const child of row.children) {
        const tag = child.tagName
        if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'TEMPLATE') continue
        return child
      }
      return null
    }
    const rowTargets= [
      { pick: (row) => row, props: { 'flex-wrap': 'wrap', 'align-items': 'center', 'gap': '4px 10px' } },
      { pick: firstVisibleChild, props: { 'flex': '1 1 100%', 'max-width': '100%', 'min-width': '0' } },
      { pick: (row) => row.querySelector('[class*="_spec"]'), props: TEXT },
      { pick: (row) => row.querySelector('[class*="_nm"]'), props: TEXT },
    ]
    const owned = new WeakMap()
    const ownedEls = new Set()
    const write = (el, props)=> {
      let account = owned.get(el)
      if (account === undefined) {
        owned.set(el, account = new Map())
        ownedEls.add(el)
      }
      for (const [key, value] of Object.entries(props)) {
        const priority = 'important'
        const current = el.style.getPropertyValue(key)
        const currentPriority = el.style.getPropertyPriority(key)
        // 写前比较：值 + 优先级已经一致就跳过——重设同一个值同样会让样式失效并同步
        // 重算这一行，而这是 apply 的热路径（每帧可能重扫整份已安装列表）。
        if (current === value && currentPriority === priority) continue
        const held = account.get(key)
        // 只在首次写、或「我们上次写的值已被改掉」时更新 before：后一种情况当前值
        // 才是释放时该恢复的前置状态（旧 before 已不是这一格的原始值）。
        const stillOurs = held !== undefined && held.value === current && held.priority === currentPriority
        account.set(key, stillOurs ? { ...held, value, priority } : { value, priority, before: current, beforePriority: currentPriority })
        el.style.setProperty(key, value, priority)
      }
    }
    const release = (el)=> {
      const account = owned.get(el)
      if (account === undefined) return
      for (const [key, held] of account) {
        // 先摘账：无论回不回收，这一格都不再归本效果（值被人改过就永久弃权）。
        account.delete(key)
        if (el.style.getPropertyValue(key) !== held.value || el.style.getPropertyPriority(key) !== held.priority) continue
        if (held.before === '') el.style.removeProperty(key)
        else el.style.setProperty(key, held.before, held.beforePriority)
      }
      if (account.size === 0) {
        owned.delete(el)
        ownedEls.delete(el)
      }
    }
    const clear = ()=> {
      for (const el of [...ownedEls]) release(el)
    }
    let marketRoot= null
    const MARKET_GATE = '[data-dsh-market-root], [data-shortcut-modal="settings"]'
    const MARKET_ROOT = '[data-dsh-market-root]'
    const resolveRoot = ()=> {
      const cached = marketRoot
      if (cached !== null && cached.isConnected && cached.matches(MARKET_ROOT)) return cached
      const explicit = document.querySelector(MARKET_ROOT)
      if (explicit !== null) {
        marketRoot = explicit
        return explicit
      }
      marketRoot = null
      return document.querySelector(MARKET_GATE)
    }
    const apply = ()=> {
      const root = resolveRoot()
      if (root === null) return
      const rows = root.querySelectorAll(rowSelector)
      rows.forEach((row) => {
        for (const target of rowTargets) {
          const el = target.pick(row)
          if (el) write(el, target.props)
        }
      })
    }
    const arm = ()=> {
      clear()
      if (mq.matches) apply()
    }
    arm()
    // Streaming floods this observer with document-wide childList batches;
    // coalesce to one apply per frame and re-check the breakpoint at flush
    // time so a queued callback never writes mobile styles on desktop.
    const scheduler = createRafScheduler(
      (cb) => window.requestAnimationFrame(cb),
      (id) => window.cancelAnimationFrame(id),
    )
    // 2026-10-13 受控实测（流式帧成本 A/B）：正文内流式时共享协调器**明确丢弃**正文 mutation
    // （phone-chrome 的 `closest('[data-chat-flow]')` 过滤），但本观察器当时没有这层过滤 ——
    // 于是它成了流式期间**唯一**的每帧查询（实测 +8.09 次 document.querySelector/秒，
    // 全部是同一条 `[data-dsh-market-root], [role="dialog"]`）。
    // 这里补上同一套过滤：**整批记录都在正文内**时直接不排程（市场根不可能长在会话正文里，
    // 真正的开合 mutation 落在正文之外，仍会照常排程）。一行过滤换掉一次每帧全文档查询。
    /* @patch
           id: installed-list-chatflow-filter
           for: 共享协调器的「正文整批丢弃」语义（phone-chrome 侧既有过滤）
           why: 本观察器与协调器各自观察 DOM；正文内 mutation 不可能含市场根，不补这层过滤就会在流式期间每帧做一次全文档查询
           until: 宿主把市场根挂到稳定容器、且协调器把 childList 一并按容器路由（届时可改为按容器早期退出）
           test: tests/installed-list.test.ts
        */
    const mo = new MutationObserver((records = []) => {
      // 空批次（或测试夹具不传参数）一律按「需要跑」处理 —— 只有**明确整批都在正文内**
      // 时才跳过排程。生产环境里 MutationObserver 必然带 records，这里只为稳妥。
      let relevant = records.length === 0
      const inChatFlow = new Map()
      for (const record of records) {
        const target = record.target instanceof Element ? record.target : record.target.parentElement
        if (target == null) { relevant = true; break }
        let inside = inChatFlow.get(target)
        if (inside === undefined) {
          inside = target.closest('[data-chat-flow]') != null
          inChatFlow.set(target, inside)
        }
        if (!inside) { relevant = true; break }
      }
      if (relevant && mq.matches) scheduler.schedule(() => { if (mq.matches) apply() })
    })
    mo.observe(document.documentElement, { childList: true, subtree: true })
    mq.addEventListener('change', arm)
innerCleanup = () => {
      scheduler.cancel()
      mo.disconnect()
      mq.removeEventListener('change', arm)
      clear()
      marketRoot = null
    };
    return () => {
      if (disposed) return;
      disposed = true;
      if (innerCleanup !== null) innerCleanup();
    }
  }, 'dsh-web-mobile: installed-list-inline-styles')
  return () => {
    if (disposed) return;
    disposed = true;
    if (innerCleanup !== null) innerCleanup();
  };
}

// ---------------------------------------------------------------------------
// Reconciler task installers (wrappers over the create*Task factories above).
// Each registers its task on the caller-owned reconciler and returns a
// guarded once-disposer (the reconciler's own unregister).
// ---------------------------------------------------------------------------

/** Register the stats-line task ('*', 'characterData' scopes) on 'reconciler'. */
function installStatsLine(ctx, reconciler, coordinator) {
  if (!reconciler || typeof reconciler.register !== 'function') return function () {};
  const unregister = reconciler.register(createStatsLineTask(coordinator));
  let done = false;
  return function () {
    if (done) return;
    done = true;
    unregister();
  };
}

/** Register the preview-fullscreen toggle task on 'reconciler'. */
function installPreviewFullscreen(ctx, reconciler) {
  if (!reconciler || typeof reconciler.register !== 'function') return function () {};
  const unregister = reconciler.register(createPreviewFullscreenTask(compatMakeTranslator(MOBILE_EN_LOCALE)));
  let done = false;
  return function () {
    if (done) return;
    done = true;
    unregister();
  };
}

/** Register the file-viewer open-marker task on 'reconciler'. */
function installFileViewerMarker(ctx, reconciler) {
  if (!reconciler || typeof reconciler.register !== 'function') return function () {};
  const unregister = reconciler.register(createFileViewerMarkerTask());
  let done = false;
  return function () {
    if (done) return;
    done = true;
    unregister();
  };
}

/** Register the aionui preview-close + sheet-rise tasks on 'reconciler'. */
function installAionuiCompatTasks(ctx, reconciler) {
  if (!reconciler || typeof reconciler.register !== 'function') return function () {};
  const unregisterClose = reconciler.register(createPreviewCloseTask());
  const unregisterRise = reconciler.register(createSheetRiseTask());
  let done = false;
  return function () {
    if (done) return;
    done = true;
    unregisterClose();
    unregisterRise();
  };
}
