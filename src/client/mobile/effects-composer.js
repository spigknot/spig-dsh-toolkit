// effects-composer.js — plain-JS port of the Mobile composer effects.
// Upstream: dsh-web-mobile/src/client/effects/ (composer cluster), concatenated
// in this order inside the shared inlined scope (scripts/build.mjs):
//   composer-enter-newline.ts, composer-keyboard-guard.ts,
//   composer-keyboard-lift.ts, composer-clearance.ts, composer-paste-guard.ts,
//   composer-plus-toggle.ts, composer-file-picker.ts, attachment-mention.ts,
//   focus-gesture-guard.ts, model-menu-anchor.ts,
//   model-menu-keyboard-guard.ts, shortcut-modal-keyboard-guard.ts,
//   question-fullscreen.ts
// NO ESM import/export. In-scope names come from locales.js (MOBILE_NS,
// ATTACHMENT_NS, MOBILE_EN_LOCALE, ATTACHMENT_EN_LOCALE,
// makeEnglishTranslator), platform.js (installMobileEffect, detectIosWebKit,
// getFrame, TOUCH_QUERY, VISIBLE_BAND_EVENT) and core.js (shadowFocus,
// currentSessionIdOf, composerOccludedPx, nextComposerTight,
// SCROLL_CHANNEL_TOLERANCE_PX, the attachment-mention pure helpers, and the
// question-fullscreen pure helpers). Every install* returns a guarded
// once-disposer; effects that register a reconciler task take 'reconciler'
// as a parameter (no module-level singleton).

/** English-only translator for a locales.js dictionary (flat or { en: {...} }). */
function composerMakeTranslator(dict) {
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
// composer-enter-newline.ts
// ---------------------------------------------------------------------------
/**
 * 触屏：软键盘的回车键是「换行」，不是「发送」（2026-11-05 owner 真机要求）。
 *
 * 宿主行为（dsh-client-ui-conversation 0.2.2-rc.1，内置 Lexical）：输入框在
 * KEY_ENTER_COMMAND 上挂了 CRITICAL 优先级（4）的处理器——无修饰键的 Enter 直接
 * `handlers.submit()`，只有 Shift+Enter 放行给纯文本插件插入换行。手机软键盘没有
 * Shift，长按回车也不出换行，于是回车只能发送。回车到达 KEY_ENTER_COMMAND 有两条路：
 *   ① 真实 keydown（Gboard 等直接派 Enter 键）；
 *   ② 输入法组字结束时文本以 '\n' 收尾，Lexical 以 `null` 事件派发同一命令——此时
 *      没有事件对象可改，只能在命令层拦。
 * 所以本效果在命令层接管：给当前编辑器注册一个排在宿主前面的 KEY_ENTER_COMMAND
 * 处理器（Lexical 的 registerCommand 在「优先级带高位标记」时 addFront，同桶内先于
 * 宿主执行），对「普通回车」改派 INSERT_LINE_BREAK_COMMAND 并吞掉命令，宿主的发送
 * 分支不会再跑。发送改由发送按钮完成（宿主按钮不受影响）。
 *
 * 放行给宿主的情形（行为与桌面一致）：
 *   - Ctrl/Cmd/Alt + Enter：外接键盘的发送 / 加速发送快捷键；
 *   - Shift + Enter：宿主本来就放行给换行，不重复处理；
 *   - 输入法组字中的回车（`isComposing`）：确认候选词，宿主自己吞掉；
 *   - 斜杠 / @ 候选菜单打开时（`[data-trigger-menu]` 可见）：回车是「选中候选项」。
 *
 * 命令对象不由宿主导出：Lexical 的命令是 `{ type: 'KEY_ENTER_COMMAND' }` 形状的单例，
 * 编辑器把注册过的命令存在 `editor._commands`（Map，键即命令对象）。按 type 找回同一个
 * 对象即可注册；找不到（宿主换编辑器 / 未来改名）就什么都不做，回车保持宿主原样。
 * 编辑器实例取自 contenteditable 根上的 `__lexicalEditor`（Lexical 自己写的反向引用）。
 *
 * 作用域：MOBILE_QUERY（<1024 且粗指针）。平板 768–1023 同样生效（软键盘一样没有 Shift）。
 * 每次编辑器根获得焦点时幂等挂钩（会话切换 / 子代理视图会换新编辑器）。
 */

/** composer 的 Lexical contenteditable 根。 */
const COMPOSER_INPUT_SELECTOR = '[data-composer-input]'
/** 斜杠 / @ 候选菜单根（宿主 MenuView 自带标记）。 */
const ENTER_TRIGGER_MENU_SELECTOR = '[data-trigger-menu]'
/** Lexical COMMAND_PRIORITY_CRITICAL；带 8 位标记让 registerCommand 走 addFront。 */
const ENTER_FRONT_OF_CRITICAL = 4 | 8

/** 回车事件里与判定相关的最小形状（便于纯函数单测）。 */

/**
 * 这一次 KEY_ENTER_COMMAND 是否应改成换行。
 * @param event - 键盘事件；输入法组字结束派发的命令没有事件对象（null），按普通回车处理。
 * @param menuOpen - 候选菜单是否可见。
 * @returns 应插入换行时为 true；false 表示交回宿主（发送 / 选中候选 / 宿主自己的换行）。
 */
function shouldEnterInsertNewline(event, menuOpen){
  if (menuOpen) return false
  if (event === null) return true
  if (event.isComposing) return false
  if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false
  return true
}

/** Lexical 编辑器里本效果用到的最小面。 */

/**
 * 按 type 找回编辑器已注册的命令单例。
 * @param editor - Lexical 编辑器。
 * @param type - 命令 type 字符串。
 * @returns 命令对象；未注册时为 null。
 */
function findCommand(editor, type){
  const commands = editor._commands
  if (!(commands instanceof Map)) return null
  for (const command of commands.keys()) {
    if (command !== null && typeof command === 'object' && command.type === type) return command
  }
  return null
}

function enterNewlineEditorOf(root){
  const editor = (root ).__lexicalEditor
  if (editor === null || typeof editor !== 'object') return null
  const face = editor 
  return typeof face.registerCommand === 'function' && typeof face.dispatchCommand === 'function'
    ? editor 
    : null
}

/** 候选菜单是否真的看得见（收起后 React 可能还没摘节点）。 */
function enterNewlineTriggerMenuOpen(){
  for (const menu of document.querySelectorAll(ENTER_TRIGGER_MENU_SELECTOR)) {
    const box = menu.getBoundingClientRect()
    if (box.width > 0 && box.height > 0) return true
  }
  return false
}

function installComposerEnterNewline(ctx){
  let innerCleanup = null;
  let disposed = false;
  const stopGate = installMobileEffect(ctx, 'dsh-web-mobile: composer enter inserts newline', () => {
    disposed = false;
    innerCleanup = null;
    /** Hooked editor -> disposer. WeakMap avoids retaining dropped editors. */
    const hooked = new WeakMap()
    /** Active disposer entries; pruned on hook() when an editor detaches. */
    const disposers = new Set()

    const pruneDisconnected = ()=> {
      for (const entry of [...disposers]) {
        const ed = entry.ref.deref()
        if (ed === undefined || (typeof ed.getRootElement === 'function' && ed.getRootElement()?.isConnected === false)) {
          entry.dispose()
        }
      }
    }

    const hook = (root)=> {
      pruneDisconnected()
      const editor = enterNewlineEditorOf(root)
      if (editor === null || hooked.has(editor)) return
      const enter = findCommand(editor, 'KEY_ENTER_COMMAND')
      const lineBreak = findCommand(editor, 'INSERT_LINE_BREAK_COMMAND')
      if (enter === null || lineBreak === null) return
      const unregister = editor.registerCommand(enter, (payload) => {
        const event = payload instanceof KeyboardEvent ? payload : null
        if (payload !== null && event === null) return false
        if (!shouldEnterInsertNewline(event, enterNewlineTriggerMenuOpen())) return false
        event?.preventDefault()
        // Same path as host plain-text plugin: false keeps caret after newline.
        editor.dispatchCommand(lineBreak, false)
        return true
      }, ENTER_FRONT_OF_CRITICAL)
      const ref = typeof WeakRef === 'function' ? new WeakRef(editor) : { deref: () => editor }
      const entry = {
        ref,
        dispose() {
          unregister()
          disposers.delete(entry)
          const ed = ref.deref()
          if (ed !== undefined) hooked.delete(ed)
        },
      }
      hooked.set(editor, entry.dispose)
      disposers.add(entry)
    }

    /**
     * 按事件目标补挂（幂等）。只靠 focusin 不够：宿主在 hero → active 相位切换、
     * 会话切换、子代理视图这些时机换掉编辑器实例，换掉之后若不再触发 focusin
     * （键盘一直弹着、焦点没变），新编辑器上就没有我们的处理器，回车又变回发送
     * ——真机 2026-11-05「有概率发送」正是这个窗口。所有能引出 KEY_ENTER_COMMAND
     * 的事件都在捕获期先补挂：keydown 与 beforeinput 都早于 Lexical 自己的根监听，
     * 所以补挂能赶在同一拍生效。
     */
    const ensure = (event)=> {
      const target = event.target
      if (!(target instanceof Element)) return
      const root = target.closest(COMPOSER_INPUT_SELECTOR)
      if (root !== null) hook(root)
    }

    document.addEventListener('focusin', ensure, true)
    document.addEventListener('keydown', ensure, true)
    document.addEventListener('beforeinput', ensure, true)
    // 安装时键盘可能已经弹着：当前聚焦的编辑器也挂上。
    const active = document.activeElement?.closest(COMPOSER_INPUT_SELECTOR)
    if (active instanceof Element) hook(active)

innerCleanup = () => {
      document.removeEventListener('focusin', ensure, true)
      document.removeEventListener('keydown', ensure, true)
      document.removeEventListener('beforeinput', ensure, true)
      for (const entry of [...disposers]) entry.dispose()
    };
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
// composer-keyboard-guard.ts
// ---------------------------------------------------------------------------
/**
 * iOS keyboard guard for the composer's fixed control cluster.
 *
 * Upstream `dsh-client-ui-conversation` (0.1.2-rc.1) hangs the same
 * `keepFocus` handler on the composer row's three buttons (send, stop, the
 * `+` commands trigger):
 *
 *   const keepFocus = (e) => {
 *     e.preventDefault()
 *     editor?.getRootElement()?.focus({ preventScroll: true })
 *   }
 *
 * `onMouseDown` keeps the caret in the editor across button clicks on
 * desktop. On iOS WebKit the same handler runs inside the tap's synthesized
 * mousedown, and that programmatic `focus()` call re-raises the on-screen
 * keyboard whenever it had closed (scroll-to-dismiss, keyboard dismissal,
 * PWA relaunch) while logical focus never left the contenteditable. The
 * user taps Send on a collapsed keyboard and the keyboard springs back up
 * over the running conversation — the message still sends, but the screen
 * is now half keyboard.
 *
 * Fix strategy, scoped to iOS WebKit (the engine that re-raises keyboards
 * from a programmatic focus; Android/desktop behavior is untouched):
 *
 * In the capture phase of every mousedown whose target sits inside the
 * composer card but is NOT the editing surface itself, temporarily install
 * an own no-op `focus` property on the `[data-composer-input]` element.
 * React's `keepFocus` then calls the shadow instead of the prototype
 * method, the keyboard stays down, and the shadow is removed on the next
 * macrotask so nothing outlives the tap:
 *
 *   capture mousedown → shadow focus → (bubbling) keepFocus → click →
 *   macrotask restore
 *
 * Why shadowing instead of intercepting the event: `keepFocus`'s own
 * `preventDefault()` must keep running (it stops the tap from blurring
 * the editor), and the editor's own tap-to-type path must never be
 * touched — only the button-initiated programmatic focus is undesirable
 * on iOS. A capture-phase `stopPropagation` would break both.
 *
 * DOM contract (verified against 0.1.2-rc.1 dsh-client-ui-conversation):
 * - `[data-composer-card]` — the composer card root (InputBar).
 * - `[data-composer-input]` — the Lexical contenteditable surface.
 * - The buttons carry hashed `_primary`/`_add` classes and no stable
 *   data marker, so the card boundary (not the buttons) is the anchor.
 * Audit both markers when the conversation package upgrades.
 */

/** The composer card root that owns the fixed control cluster. */
const COMPOSER_CARD_SELECTOR = '[data-composer-card]'

/** The Lexical editing surface (the only element allowed to raise the keyboard). */

/** Interactive controls inside the card — the only presses whose handlers
 *  (keepFocus on send/stop/+, the + onClick's focusDraftEditor) refocus the
 *  editor programmatically. Blank card padding/gaps are not controls. */
const COMPOSER_GUARD_CONTROL_SELECTOR =
  'button, [role="button"], [role="option"], [role="menuitem"], [role="combobox"], [aria-haspopup], select, a[href], label, input'

/** Re-arm marker kept on the editor element while its focus is shadowed.
 *  Exported for its source-contract test. (Its former second user,
 *  session-focus-guard.ts, was removed 2026-11-05: host 0.2.2's InputBar skips
 *  the mount-time editor focus on mobile devices.) */
const SHADOW_MARKER = 'data-mobile-nav-focus-shadow'

/** 键盘至少吃掉这么多像素才算「弹着」（滚动条/地址栏抖动远小于此，最矮的输入法也远大于此）。 */
const COMPOSER_GUARD_KEYBOARD_MIN_PX = 120

/**
 * 软键盘此刻是否弹着：无键盘高度（viewport-meta 维护的 --dsh-web-mobile-vh，只增不减）与可见带高度之差。
 * 平板档不跑 viewport-meta，变量缺席时退回 innerHeight —— adjustResize 下会把「弹着」误判成「收着」，
 * 后果只是这一下按钮会把键盘收起，不会反过来把收着的键盘顶起来。
 */
function composerGuardKeyboardUp(){
  const stable = Number.parseFloat(document.documentElement.style.getPropertyValue('--dsh-web-mobile-vh'))
  const base = Number.isFinite(stable) && stable > 0 ? stable : window.innerHeight
  const visible = window.visualViewport?.height ?? window.innerHeight
  return base - visible > COMPOSER_GUARD_KEYBOARD_MIN_PX
}

function installComposerKeyboardGuard(ctx){
  let innerCleanup = null;
  let disposed = false;
  const stopGate = installMobileEffect(ctx, 'dsh-web-mobile: composer keyboard guard', () => {
    disposed = false;
    innerCleanup = null;
    // 2026-09-23 扩档（店主报"点加号会弹键盘、而且再点关不掉"）：
    // `+` 的 onClick 是宿主的 onToggleCommandMenu，它先 focusDraftEditor()
    // 再 toggleCommandMenu(caretSpan) —— 命令菜单需要光标，于是每次点 + 都
    // 把键盘顶起来。键盘一开，整行上移 ~283px（真机探针：composer y 687→404），
    // 店主第二次点的是"加号原来的位置"，自然关不掉，看起来像 toggle 坏了。
    // 同一段 focusDraftEditor 在 iOS 上就是本守卫要拦的调用，所以把启用条件
    // 从"仅 iOS WebKit"放宽到"触屏档（pointer: coarse）"：桌面（精细指针）保持
    // 原样，手机/平板上一律不让 composer 按钮去抢编辑器焦点。拦截的是**程序
    // 化** focus()，原生点输入框聚焦不受影响（点输入框的路径已被下面的 early
    // return 排除）。
    const ios = detectIosWebKit(navigator, typeof CSS !== 'undefined' && typeof CSS.supports === 'function' ? CSS.supports.bind(CSS) : null)
    const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
    if (!ios && !coarse) {
      return undefined
    }

    /** 影子撤除计时器（每次按钮点按重置；见 onPointerDown 里的时间轴注释）。 */
    let shadowTimer = 0

    /**
     * 撤影子 **并且关掉守卫窗口**。
     *
     * 2026-09-23 二次修订（店主报"点两下加号之后输入框动不了了"）：
     * 原来这里只删影子、不归零 `shadowTimer`，而下面 `onFocusIn` 的开关就是
     * `shadowTimer === 0` —— 于是**点过一次 composer 按钮之后守卫永久生效**：
     * 任何 focusin 都被当场 `blur()`，店主点输入框再也弹不出键盘。
     * 真机行为级取证（探针：先合成一次 composer 按钮 pointerdown，等过 700ms 窗口，
     * 再 blur + focus 编辑器）：
     *   修前 `shadowAttrLeft=false ownFocusLeft=false blurWorked=true focusHeld=false k=754`
     *   ⇒ 影子已撤、计时器却还挂着 ⇒ 守卫一直在，编辑器拿不回焦点。
     */
    let shadowedEditor = null
    let releaseShadow = null

    const restore = ()=> {
      window.clearTimeout(shadowTimer)
      shadowTimer = 0
      if (releaseShadow !== null) {
        const release = releaseShadow
        releaseShadow = null
        release()
      }
      if (shadowedEditor !== null) {
        shadowedEditor.removeAttribute(SHADOW_MARKER)
        shadowedEditor = null
      }
    }

    const onPointerDown = (event)=> {
      const target = event.target
      if (!(target instanceof Element)) return
      if (typeof target.closest !== 'function') return
      const card = target.closest(COMPOSER_CARD_SELECTOR)
      if (card === null) return
      const editor = card.querySelector(COMPOSER_INPUT_SELECTOR)
      if (editor === null) return
      // 店主自己点编辑面：这是"我要打字"的正路，立刻解除守卫窗口，
      // 绝不让兜底 blur 打到这一下（窗口内点输入框也必须能弹键盘）。
      if (target.closest(COMPOSER_INPUT_SELECTOR) !== null) {
        restore()
        return
      }
      // 2026-10-04（B2「长按粘贴被吞」）：只有按在**控件**上才开窗口。卡片里的
      // 空白（输入区滚动层的留白、输入区与按钮行之间 12px 的 gap 等）不是 keepFocus
      // 的来源，却曾经同样开出 700ms 的 blur 窗口：长按落在这些空白上时 pointerdown
      // 命中空白容器，而引擎的长按手势经触点校正（touch adjustment）把光标放进编辑面
      // 并聚焦它——约 500ms，正在窗口内——onFocusIn 当场 blur，系统菜单的「粘贴」
      // 随后派发到 body，内容不进草稿（headless 探针：修前长按 gap 处 paste 目标 BODY、
      // 草稿不变；修后 paste 进编辑面）。空白处按下按"要打字"处理，与按在编辑面上
      // 同路；控件判定限定在卡片内，卡片外的祖先不算。
      const control = target.closest(COMPOSER_GUARD_CONTROL_SELECTOR)
      if (control === null || !card.contains(control)) {
        restore()
        return
      }
      // A button-area tap: shadow focus for the remainder of this dispatch.
      restore()
      // 2026-11-04 店主报障「输完字收起输入法，点发送又弹出来」：返回键收起输入法不会让编辑面失焦，
      // keepFocus 又 preventDefault 掉了按钮的 mousedown 失焦 ⇒ 点完发送，引擎看到「焦点仍在可编辑元素上
      // 的一次真实点按」就把输入法顶回来——没有 focus() 调用、也没有 focusin，影子和兜底都拦不到。
      // 键盘收着时先把焦点从编辑面拿走：之后提交清空草稿时 Lexical 的 root.focus() 落在下面的影子上，
      // 兜底 focusin 也还在窗口内。键盘弹着时不动，连续发送照旧不收键盘。草稿与光标在宿主 keyboard 状态里。
      if (document.activeElement === editor && !composerGuardKeyboardUp()) editor.blur()
      editor.setAttribute(SHADOW_MARKER, '')
      shadowedEditor = editor
      if (typeof installFocusLayer === 'function') {
        releaseShadow = installFocusLayer(editor, function swallowedFocus() {
          /* keepFocus called; keep the dismissed keyboard dismissed */
        })
      }
      // 影子的存活窗口 = 700ms 固定窗口，**不能**"click 后立刻撤"。
      // 2026-09-23 真机探针的事件轨迹（点一次 `+`）：
      //   51.5 clicks:添加文件或调用指令 / shadow:ON
      //   51.6 shadow:off          ← 旧的"click 后 setTimeout(0) 撤"
      //   51.7 vv 754→471          ← 键盘此时才弹 ⇒ 宿主是在"菜单打开后的 effect"
      //                              里再 focus 一次，撤早了等于白装。
      // 影子只拦**程序化** focus()；窗口内用户点输入框由上面那个 early return
      // 当场解除窗口，所以放宽到 700ms 是安全的；窗口内新的按钮点按会重置计时。
      window.clearTimeout(shadowTimer)
      shadowTimer = window.setTimeout(restore, 700)
    }

    // 2026-09-23：只挂 mousedown 会空转。Android WebView 上按钮的点击经常吃不到
    // 兼容性 mousedown（touchstart 被 preventDefault 时更甚），于是影子从没装上，
    // 宿主 click 里的 focusDraftEditor 照样把键盘顶起来 —— 店主实测"两个问题都还在"。
    // 三个入口都挂上，处理体是幂等的（每次先 restore 再重装影子）。
    // 兜底：万一"按钮点按 → 编辑器被聚焦"仍然把键盘顶起来（真机可能走
    // 我们拦不到的路径），在同一个 700ms 窗口内立刻把焦点还回去 —— blur 会
    // 收起软键盘。宿主的光标/草稿来自它自己的 keyboard 状态，不依赖 DOM focus，
    // 所以这里 blur 不会丢草稿（用户随后点输入框照常输入）。
    const onFocusIn = (event)=> {
      if (shadowTimer === 0) return
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (target.closest(COMPOSER_INPUT_SELECTOR) === null) return
      // 同步 blur：放到宏任务里 IME 已经开始弹了（真机实测 setTimeout 版无效，
      // vv 仍然 754→471）。在 focusin 的捕获阶段当场 blur，键盘根本不会出现。
      target.blur()
    }

    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('touchstart', onPointerDown, true)
    document.addEventListener('mousedown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn, true)
innerCleanup = () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('touchstart', onPointerDown, true)
      document.removeEventListener('mousedown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      restore()
    };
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
// composer-keyboard-lift.ts — extra uncovered source; installComposerKeyboardLift exported but not wired by default (upstream voids it)
// ---------------------------------------------------------------------------
/**
 * Issue #149 mitigation: keep the iOS keyboard's composer above the system
 * form-assistant bar.
 *
 * Root cause (host side, unfixed through dsh-client-ui-conversation
 * 0.2.1-alpha.1): the bundled Lexical selection-scroll helper compares its
 * window-branch visible band `[visualViewport.offsetTop, offsetTop + height]`
 * — LAYOUT coordinates — with the caret's `getBoundingClientRect` — VISUAL
 * coordinates. The frames only agree at window scroll 0, which holds on
 * desktop and Android (adjustResize shrinks the layout viewport and keeps
 * scroll at 0). The iOS keyboard instead forces a nonzero window scroll (the
 * reporter's iPhone 13 Pro: 417 = 844 − 427), so every keystroke computes a
 * bogus negative `window.scrollBy(0, f)` (−158px) that drops the sticky
 * composer seat — and with it the text row, send button and stats row —
 * behind the keyboard. Upstream family: Lexical #8848/#6277, WebKit 46bfd8e.
 *
 * Mitigation contract (derivation in tests/composer-keyboard-lift.test.ts):
 * - iOS WebKit only, mobile branch only, and only while the composer editing
 *   surface holds focus.
 * - The lift comes from screen-space quantities only: the seat's
 *   `getBoundingClientRect().bottom` against `visualViewport.height`. No
 *   layout-viewport quantity (inner height, vh units, scroll-padding) may
 *   enter the math — that mixup is the incident itself.
 * - Fail open (lift 0, the known status quo) whenever the screen-space model
 *   is unverified: pinch `vv.scale !== 1`, or `scrollY` and `vv.offsetTop`
 *   disagreeing beyond tolerance (a visual-viewport pan, or an engine that
 *   changes its keyboard-scroll model, separates the channels).
 * - A rect already includes the transform we applied, so the adapter adds
 *   the applied lift back before comparing — without that the fixed point
 *   self-cancels and oscillates.
 * - Every listener, the rAF and the inline transform die on focusout or
 *   disposal.
 *
 * DOM contract (docs/debug/composer-tree-recon.md): the seat
 * `[class*="_composerSeat"]` is host-owned and hashed (the substring is
 * unique against `_composerStack`) and wraps the card AND the stats row, so
 * one transform lifts the whole block; scope it under the frame marker. The
 * focus anchor `[data-composer-input]` is the Lexical surface, the same
 * marker composer-keyboard-guard.ts audits.
 *
 * The active path cannot be verified headless (`detectIosWebKit` is false in
 * chromium, pitfalls §键盘 guard); acceptance is the reporter's device.
 */

/** Inputs of the pure lift decision, read fresh by the adapter per event. */

/** How far the two scroll channels may drift before the coordinate model
 *  counts as unverified: covers rounding and event-order jitter, still small
 *  enough to catch a real visual-viewport pan. */

/** CSS px to lift the composer seat by; 0 rests (fail-open for every
 *  unverified model, not just for "no overlap"). */
function computeComposerLift(state){
  const { seatBottom, viewportHeight, scale, scrollY, offsetTop } = state
  if (!Number.isFinite(seatBottom) || !Number.isFinite(viewportHeight)) return 0
  if (!Number.isFinite(scale) || Math.abs(scale - 1) > 0.01) return 0
  if (!Number.isFinite(scrollY) || !Number.isFinite(offsetTop)) return 0
  if (Math.abs(scrollY - offsetTop) > SCROLL_CHANNEL_TOLERANCE_PX) return 0
  const overlap = seatBottom - viewportHeight
  return overlap > 0 ? overlap : 0
}

/** Host composer seat, scoped under the plugin frame marker. */
const COMPOSER_LIFT_SEAT_SELECTOR = '[data-mobile-nav="frame"] [class*="_composerSeat"]'

/** The Lexical editing surface — the only focus that arms the lift. */

function installComposerKeyboardLift(ctx){
  let innerCleanup = null;
  let disposed = false;
  installMobileEffect(ctx, 'dsh-web-mobile: composer keyboard lift', () => {
    disposed = false;
    innerCleanup = null;
    if (
      !detectIosWebKit(
        navigator,
        typeof CSS !== 'undefined' && typeof CSS.supports === 'function' ? CSS.supports.bind(CSS) : null,
      )
    ) {
      return undefined
    }
    const viewport = window.visualViewport
    if (!viewport) return undefined

    let seat= null
    let appliedLift = 0
    let frame = 0

    const sync = ()=> {
      frame = 0
      if (seat === null || !seat.isConnected) return
      const lift = computeComposerLift({
        // The rect already carries our own transform: add the applied lift
        // back so `seatBottom` reads as the un-lifted screen bottom.
        seatBottom: seat.getBoundingClientRect().bottom + appliedLift,
        viewportHeight: viewport.height,
        scale: viewport.scale,
        scrollY: window.scrollY,
        offsetTop: viewport.offsetTop,
      })
      appliedLift = lift
      seat.style.transform = lift > 0 ? `translateY(${-lift}px)` : ''
    }
    const schedule = ()=> {
      if (frame === 0) frame = requestAnimationFrame(sync)
    }

    const release = ()=> {
      viewport.removeEventListener('resize', schedule)
      viewport.removeEventListener('scroll', schedule)
      window.removeEventListener('scroll', schedule)
      if (frame !== 0) {
        cancelAnimationFrame(frame)
        frame = 0
      }
      if (seat !== null) seat.style.transform = ''
      seat = null
      appliedLift = 0
    }

    const onFocusIn = (event)=> {
      const target = event.target
      if (!(target instanceof Element) || target.closest(COMPOSER_INPUT_SELECTOR) === null) return
      release()
      const found = document.querySelector(COMPOSER_LIFT_SEAT_SELECTOR)
      if (found === null) return
      seat = found
      viewport.addEventListener('resize', schedule)
      viewport.addEventListener('scroll', schedule)
      window.addEventListener('scroll', schedule, { passive: true })
      schedule()
    }
    const onFocusOut = (event)=> {
      const target = event.target
      if (!(target instanceof Element) || target.closest(COMPOSER_INPUT_SELECTOR) === null) return
      const next = event.relatedTarget
      // Focus moving inside the seat keeps the keyboard up: stay armed.
      if (next instanceof Element && next.closest(COMPOSER_LIFT_SEAT_SELECTOR) !== null) return
      release()
    }

    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('focusout', onFocusOut, true)
innerCleanup = () => {
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('focusout', onFocusOut, true)
      release()
    };
    return () => {
      if (disposed) return;
      disposed = true;
      if (innerCleanup !== null) innerCleanup();
    }
  })
  return () => {
    if (disposed) return;
    disposed = true;
    if (innerCleanup !== null) innerCleanup();
  };
}


// ---------------------------------------------------------------------------
// composer-clearance.ts
// ---------------------------------------------------------------------------
/**
 * Issue #245: rotating to landscape while the composer holds focus and the soft
 * keyboard is up leaves the input row misaligned or gone until the page is
 * reloaded.
 *
 * Mechanism (derivation, numbers and the host contract in
 * core/composer-clearance.ts):
 * - The host composer seat `[class*="_composerSeat"]` is `position: sticky;
 *   bottom: 0` inside the conversation scroll body — pure CSS, the host never
 *   measures it in JS (host 0.2.1-rc.3: `composerSeat` appears only in its
 *   stylesheet, class map and JSX; nowhere does the package read its rect or a
 *   `dvh`). So the seat's top edge is always `band bottom - seat height`.
 * - This plugin owns the header stacking: styles/layout.css.ts paints the
 *   conversation header opaque and above the flow (`z-index: 30`, the
 *   "Opaque AND above the flow" block) and lifts the scroll body's box under
 *   it, so the seat's box region includes the header band.
 * - Portrait leaves 700+px above the keyboard, so the seat never reaches the
 *   header. Landscape (792x360 here) with the IME still up leaves the layout
 *   viewport at ~110-160px while the header is ~67-77px tall and the seat
 *   ~70-102px: `67 + 70 > 110`, the editing row is laid out *inside the header
 *   band* and the opaque header paints over it. Sticky cannot be scrolled out
 *   of that state, and reloading closes the keyboard — hence "only a refresh
 *   helps".
 *
 * What this module does: measure the band/header/seat on every viewport event
 * and publish the decision as a DOM marker on the frame; the CSS block keyed on
 * `data-mobile-nav-composer-tight` then lets the seat outrank the header and
 * drops the seat's secondary rows so the editing row fits. No transform, no
 * inline styles on host nodes: a lift would be wrong here (the seat is already
 * bottom-pinned; the covered part is its top) — that is why
 * composer-keyboard-lift.ts stays iOS-only and is not touched.
 *
 * Why not a CSS media query: the trigger is `header height + seat height >
 * visible band`, and all three depend on the device, the IME and the draft
 * (a multi-line draft grows the seat). A px threshold would be a magic number
 * that misses the next phone and misfires on tablets in landscape. The
 * decision is measured, the pure half is unit-tested
 * (tests/composer-clearance.test.ts).
 *
 * Fail-open: `composerOccludedPx` returns 0 for garbage readings and whenever
 * the two scroll channels disagree (visual-viewport pan), and the marker is
 * dropped whenever the composer is not laid out (hero phase, panel takeover,
 * host unmount).
 *
 * DOM contract (audit on host upgrades): the seat is the host-owned hashed
 * `_composerSeat` (the same substring composer-keyboard-lift.ts anchors), the
 * header is the host header class `wSkVaW_header` (not a bare `header`: the
 * ask-question card renders its own header inside the seat, pitfalls §提问卡
 * 顶栏误伤), and the secondary row the CSS drops is `[data-composer-dock]`
 * (the InputBar dock row; the older `[data-composer-stats]` arm was removed
 * with the host floor >=0.2.2-rc.1).
 */

/** Marker written on the frame while the composer seat is occluded. */
const COMPOSER_CLEARANCE_TIGHT_MARKER = 'data-mobile-nav-composer-tight'

/** Host composer seat, scoped under the plugin frame marker. */
const COMPOSER_CLEARANCE_SEAT_SELECTOR = '[class*="_composerSeat"]'

/** The conversation header — the host header class, never a bare `header`.
 *  The anchor is the underscore suffix, not a hash prefix: the host renamed
 *  its CSS-module prefix (wSkVaW_ → tlcmdG_ in 0.2.1-rc.2) and every
 *  prefix-anchored rule silently stopped matching. */
const COMPOSER_CLEARANCE_HEADER_SELECTOR = 'header:has([class*="_headerLeading"])'

function installComposerClearance(ctx, coordinator){
  let innerCleanup = null;
  let disposed = false;
  const stopGate = installMobileEffect(ctx, 'dsh-web-mobile: composer clearance', () => {
    disposed = false;
    innerCleanup = null;
    /** Current state of the marker (the hysteresis input). */
    let tight = false
    /** Seat height with every row visible. Refreshed only while the marker is
     *  off: while it is on our own CSS has already dropped the dock row, and
     *  feeding that shrunk height back would turn the state machine off on the
     *  next resize tick and on again one tick later. */
    let fullHeight = 0
    let frame = 0

    const clear = ()=> {
      tight = false
      fullHeight = 0
      getFrame()?.removeAttribute(COMPOSER_CLEARANCE_TIGHT_MARKER)
    }

    // Phase 1 (READ only — zero DOM writes).
    const readClearance = (snap)=> {
      const host = getFrame()
      if (host === null) return { clear: true, host: null, nextTight: false }
      const seat = host.querySelector(COMPOSER_CLEARANCE_SEAT_SELECTOR)
      const header = host.querySelector(COMPOSER_CLEARANCE_HEADER_SELECTOR)
      const rect = seat?.getBoundingClientRect() ?? null
      // Not laid out: hero phase, panel takeover (the host hides the seat), or
      // a host that has not mounted the composer yet. Nothing to clear up.
      if (seat === null || header === null || rect === null || rect.width === 0 || rect.height === 0) {
        return { clear: true, host, nextTight: false }
      }
      if (!tight) fullHeight = rect.height
      const innerH = snap ? snap.innerHeight : window.innerHeight
      const vvH = snap ? snap.vvHeight : (window.visualViewport?.height ?? innerH)
      const offsetTop = snap ? snap.vvOffsetTop : (window.visualViewport?.offsetTop ?? 0)
      const scrollY = snap ? snap.scrollY : window.scrollY
      const occluded = composerOccludedPx({
        visibleHeight: Math.min(innerH, vvH),
        headerBottom: header.getBoundingClientRect().bottom,
        seatHeight: fullHeight > 0 ? fullHeight : rect.height,
        seatBottom: rect.bottom,
        scrollY,
        offsetTop,
      })
      return { clear: false, host, nextTight: nextComposerTight(tight, occluded) }
    }

    // Phase 2 (WRITE only — zero layout reads).
    const writeClearance = (plan)=> {
      if (!plan || plan.clear) {
        clear()
        return
      }
      tight = plan.nextTight
      if (tight) {
        if (!plan.host.hasAttribute(COMPOSER_CLEARANCE_TIGHT_MARKER)) plan.host.setAttribute(COMPOSER_CLEARANCE_TIGHT_MARKER, '')
      } else if (plan.host.hasAttribute(COMPOSER_CLEARANCE_TIGHT_MARKER)) {
        plan.host.removeAttribute(COMPOSER_CLEARANCE_TIGHT_MARKER)
      }
    }

    let stopCoordinator = null
    let schedule
    if (coordinator && typeof coordinator.register === 'function') {
      const participant = {
        events: ['resize', 'orientationchange', 'vv-resize', 'vv-scroll'],
        read: readClearance,
        write: writeClearance,
      }
      stopCoordinator = coordinator.register(participant)
      schedule = () => { coordinator.schedule(participant) }
    } else {
      schedule = () => {
        if (frame === 0) {
          frame = requestAnimationFrame(() => {
            frame = 0
            writeClearance(readClearance(null))
          })
        }
      }
      // The IME animation, the rotation and the keyboard-less restore all arrive
      // as resize storms; one measurement per frame is enough and keeps the
      // whole effect off the streaming path. `orientationchange` is kept for the
      // WebView sequences that fire it before the final resize.
      window.addEventListener('resize', schedule)
      window.addEventListener('orientationchange', schedule)
      window.visualViewport?.addEventListener('resize', schedule)
      window.visualViewport?.addEventListener('scroll', schedule)
      stopCoordinator = () => {
        window.removeEventListener('resize', schedule)
        window.removeEventListener('orientationchange', schedule)
        window.visualViewport?.removeEventListener('resize', schedule)
        window.visualViewport?.removeEventListener('scroll', schedule)
      }
    }
    // A composer that mounts under an already-shrunk band (session switch with
    // the keyboard up) sees no resize at all; its own autofocus is the signal.
    document.addEventListener('focusin', schedule, true)
    document.addEventListener('focusout', schedule, true)
    // syncStableViewportHeight publishes --dsha-mobile-visible-vh during the
    // coordinator's WRITE phase (after settling), so re-measure once the band
    // is published instead of keeping pre-publish geometry.
    if (typeof VISIBLE_BAND_EVENT === 'string') document.addEventListener(VISIBLE_BAND_EVENT, schedule)
    schedule()

innerCleanup = () => {
      if (stopCoordinator) stopCoordinator()
      stopCoordinator = null
      document.removeEventListener('focusin', schedule, true)
      document.removeEventListener('focusout', schedule, true)
      if (typeof VISIBLE_BAND_EVENT === 'string') document.removeEventListener(VISIBLE_BAND_EVENT, schedule)
      if (frame !== 0) {
        cancelAnimationFrame(frame)
        frame = 0
      }
      clear()
    };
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
// composer-paste-guard.ts
// ---------------------------------------------------------------------------
/**
 * 手机档：多行粘贴只剩首行（输入法上屏之后再粘贴）。
 *
 * 机制（宿主 dsh-client-ui-conversation 内置 Lexical，0.2.0-rc.2 / 0.2.1-alpha.1 同形）：
 * Android WebView 的长按「粘贴」菜单与输入法 commitText（含剪贴板候选）派发的是
 * `beforeinput` + `inputType: 'insertText'`，而不是 `paste` 事件。Lexical 的 beforeinput
 * 分发里，`data` 恰为 '\n' 才走换行命令；含换行的整段文本落进
 * CONTROLLED_TEXT_INSERTION_COMMAND。输入法上屏后节点处于 dirty 态，这条命令只写入
 * 第一段，其余段落被吞（同一会话内不会自愈）。真正的 `paste` 事件走 PASTE_COMMAND，
 * 不吞段 —— 这就是「直接粘贴正常、先打字再粘贴丢内容」的分叉点。
 * 上游报告：https://github.com/deepseek-ai/deepseek-harness/discussions/8823
 *
 * 修法（不改宿主）：document 捕获期拦下「可信的 insertText + 多行文本 + 落在 composer
 * 编辑面内」的 beforeinput，改派一个携带同一文本的合成 `paste` 事件到编辑面，让宿主走
 * 自己的 PASTE_COMMAND。先构造 DataTransfer/ClipboardEvent，构造失败就不拦，原路放行。
 *
 * DOM 契约（0.2.0-rc.2 核对）：`[data-composer-input]` 是 Lexical 的 contenteditable 根
 * （同元素带 `data-lexical-editor`）。宿主修复此 bug 后可整体删除本效果。
 */

/** composer 的 Lexical 编辑面。 */

/** beforeinput 中与本守卫相关的最小形状（便于纯函数单测）。 */

/**
 * 这一次 beforeinput 是否需要改投 paste 通道。
 * 单个 '\n' 是宿主自己的换行命令（Shift+Enter / IME 换行），绝不拦。
 * @param event - beforeinput 的相关字段。
 * @returns 需要改投时为 true。
 */
function shouldRerouteInsertText(event){
  if (!event.isTrusted || event.defaultPrevented) return false
  if (event.inputType !== 'insertText') return false
  const text = event.data
  if (typeof text !== 'string') return false
  // 单个换行符交回宿主：'\n'（宿主换行命令）与孤立 '\r'（老式 Mac 换行）同等对待。
  // 只认 '\n' 会把单个 '\r' 当成"多行"改投合成 paste，反而给草稿插入一个字面的 CR。
  // '\r\n' 是两个字符，不走这条；宿主那条命令只匹配 data === '\n'，所以它仍按既有
  // 意图改投 paste，断行不会丢。
  if (text === '\n' || text === '\r') return false
  return text.includes('\n') || text.includes('\r')
}

/**
 * 构造携带纯文本的合成 paste 事件；环境不支持时返回 null（调用方原路放行）。
 * @param text - 要粘贴的文本。
 * @returns 合成事件或 null。
 */
function composerPasteCreateEvent(text){
  if (typeof DataTransfer !== 'function' || typeof ClipboardEvent !== 'function') return null
  try {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', text)
    const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
    // 少数引擎会忽略构造参数里的 clipboardData，此时合成事件对宿主是空粘贴，不能用。
    if (event.clipboardData?.getData('text/plain') !== text) return null
    return event
  } catch {
    return null
  }
}

function installComposerPasteGuard(ctx){
  let innerCleanup = null;
  let disposed = false;
  const stopGate = installMobileEffect(ctx, 'dsh-web-mobile: composer paste guard', () => {
    disposed = false;
    innerCleanup = null;
    const onBeforeInput = (event)=> {
      if (!(event instanceof InputEvent)) return
      if (!shouldRerouteInsertText(event)) return
      const target = event.target
      if (!(target instanceof Element)) return
      const editor = target.closest(COMPOSER_INPUT_SELECTOR)
      if (editor === null) return
      const paste = composerPasteCreateEvent(event.data ?? '')
      if (paste === null) return
      event.preventDefault()
      event.stopPropagation()
      editor.dispatchEvent(paste)
    }
    document.addEventListener('beforeinput', onBeforeInput, true)
innerCleanup = () => {
      document.removeEventListener('beforeinput', onBeforeInput, true)
    };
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
// composer-plus-toggle.ts
// ---------------------------------------------------------------------------
/**
 * 加号「再点关闭」的接管（2026-09-23 二轮修订，推翻上一轮的根因判断）。
 *
 * 症状：加号点开候选菜单后，**再点加号关不掉**（菜单原地不动，等于又开一次）。
 *
 * 真根因（读 0.1.7 产物得出，另有 `aria-expanded` 旁证）：
 * `dsh-client-ui-input-trigger` 的 `toggleSource()` 本来就会关 ——
 *
 *   toggleSource(source, hit) {
 *     if (this.launcher.getSnapshot() === source && this.menu.getSnapshot().open) {
 *       this.dismiss()            // ← 第二击本应走这里
 *       return
 *     }
 *     …打开…
 *   }
 *
 * 但加号的 onClick 先跑 `focusDraftEditor(editor, revealSelection)`，编辑器一有
 * update 就回调 `onEditorUpdate()` → `inputTriggers.track(...)`；而 `track()` 开头是
 *
 *   const launched = this.launcher.getSnapshot() !== null
 *   this.clearLauncher()                              // ← launcher 被清成 null
 *   const raw = detectTrigger(draft, caret, guard)
 *   if (raw === null) { if (launched) return; … }     // ← 菜单留着，launcher 却没了
 *
 * ⇒ 轮到 toggleSource 时 `launcher` 已是 null，"已开就关"这一支永远不可达，
 *   于是每一击都等于"再开一次"。
 * 旁证：`+` 的 `aria-expanded` = `useMenuLauncher(s => s === 'command')`，
 *   菜单明明开着它却恒为 false —— 正是 launcher 被 track 清掉后的直接读数。
 *
 * 上一轮的两个误判，一并纠正在这里：
 *   · `shell.dismissPopup()` 关的是 `commandUi.popupFor()` 的 **popupSelect 壳**
 *     （选完指令后的选项面板，此刻根本没开），跟这个菜单无关，删它不解决问题；
 *   · 这个菜单是 `input-trigger` 的 MenuView：根节点带 **`data-trigger-menu`**，
 *     `role="listbox"` 只是它内部那一层 viewport；它挂在 `[data-composer-card]`
 *     里面，MenuView 的 outside-pointerdown 还专门豁免了这张卡片
 *     （`listRef.closest('[data-composer-card]')`），所以点卡片内的加号根本不会
 *     触发它的关闭。而 popupSelect 壳的卡片**没有任何 role**，上一轮按 role 找它
 *     必然找不到（`probe_esc` 全程 `menu=none` 就是这么来的）。
 *
 * 修法（只补这一个缺口，宿主行为原样保留）：
 *   click **捕获**阶段记下"点加号之前菜单是不是开着"；
 *   click **冒泡**阶段（React 挂在 root 容器上的监听器早已跑完）若菜单**仍然**开着，
 *   说明宿主的关闭分支又被 launcher 清空吃掉了 —— 这时才补一刀：朝 Lexical 根
 *   （`[data-composer-input]`）发一次 Escape。
 *   Escape 是宿主自己的关闭路径（编辑器的 escape 命令 → `arbitrate('escape')`
 *   → `reduce({ close })`），而且只认挂在编辑器根上的 keydown —— 必须 dispatch 在
 *   编辑器上，不能像上一轮那样发在菜单元素上（那边事件根本到不了 Lexical）。
 * 菜单本来就关着时（第一击的开启路径）完全不介入。
 */

/** 宿主加号按钮（dsh-client-ui-conversation 0.2.2 的 uV2eYG_add）；带包前缀，
 *  不再用裸 `_add` 子串——它会误中 `_addon`/`_address` 一类无关类名。 */
const PLUS_TOGGLE_ADD_SELECTOR = '[class*="uV2eYG_add"]'
/** slash/命令候选菜单的根：MenuView 自带这个标记，比样式哈希稳定。 */
const PLUS_TOGGLE_MENU_SELECTOR = '[data-trigger-menu]'
/** Lexical 的可编辑根：Escape 只在这里被宿主映射成命令。 */
const PLUS_TOGGLE_EDITOR_SELECTOR = '[data-composer-input]'

/** 收起后 React 会立刻摘掉节点，这里再兜一层"看得见才算开着"。 */
const plusToggleIsVisible = (el)=> {
  const box = el.getBoundingClientRect()
  return box.width > 0 && box.height > 0 && el.getClientRects().length > 0
}

const plusToggleOpenMenu = ()=> {
  for (const el of document.querySelectorAll(PLUS_TOGGLE_MENU_SELECTOR)) if (plusToggleIsVisible(el)) return el
  return null
}

const plusToggleEditorEl = ()=> {
  const el = document.querySelector(PLUS_TOGGLE_EDITOR_SELECTOR)
  return el instanceof HTMLElement ? el : null
}

/**
 * 命令菜单不需要软键盘。
 *
 * 真机机制（2026-09-23 三次取证）：点 `+` 之前编辑器往往**还"逻辑上"聚焦着**
 * （用户滚屏收起了键盘，DOM focus 没走），宿主的 `keepFocus` 又对按钮的 mousedown
 * 做了 `preventDefault()` ⇒ 这一下不会 blur，于是 Android 在真实手势里把刚收起的
 * IME 重新顶起来（探针：点前 `k754`，点后 ~170ms `k471`），整行上移 ~283 CSS px，
 * 店主第二下点的"加号原位"就落进软键盘了（页面收不到任何事件）。
 * 守卫那套影子只拦**程序化 focus()**，拦不到这条 IME 路径，所以必须主动收：
 * 按下加号的捕获阶段先把 DOM 焦点放掉，IME 就没有可依附的编辑面。
 */
const plusToggleDropEditorFocus = ()=> {
  const editor = plusToggleEditorEl()
  if (editor !== null && document.activeElement === editor) editor.blur()
}

/** 走宿主自己的关闭路径。菜单没开时它一路 no-op（`arbitrate` 回 'pass'），可以放心重发。 */
const plusToggleEscapeEditor = ()=> {
  const editor = plusToggleEditorEl()
  if (editor === null) return
  editor.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      keyCode: 27,
      which: 27,
      bubbles: true,
      cancelable: true,
    }),
  )
}

function installComposerPlusToggle(ctx){
  let innerCleanup = null;
  let disposed = false;
  const stopGate = installMobileEffect(ctx, 'dsh-web-mobile: composer plus toggle', () => {
    disposed = false;
    innerCleanup = null;
    /** 这一击落下之前菜单开着吗（捕获阶段读，早于宿主 onClick）。 */
    let openBeforeClick = false
    /** 菜单开着期间的兜底收键盘计时器；用户一点编辑面就全部取消。 */
    let collapseTimers= []

    const cancelCollapse = ()=> {
      for (const id of collapseTimers) window.clearTimeout(id)
      collapseTimers = []
    }

    const onClickCapture = (event)=> {
      const target = event.target
      openBeforeClick =
        target instanceof Element && target.closest(PLUS_TOGGLE_ADD_SELECTOR) !== null && plusToggleOpenMenu() !== null
    }

    const onPointerDown = (event)=> {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest(PLUS_TOGGLE_ADD_SELECTOR) === null) return
      // 断掉 IME 的依附面（见 plusToggleDropEditorFocus 的注释）。
      plusToggleDropEditorFocus()
    }

    const onClickBubble = (event)=> {
      const wasOpen = openBeforeClick
      openBeforeClick = false
      const target = event.target
      if (!(target instanceof Element) || target.closest(PLUS_TOGGLE_ADD_SELECTOR) === null) return
      // 宿主那套 focus → track(clearLauncher) → toggle 此刻已经跑完：
      // 菜单还开着 = 它的关闭分支又被吃了，由我们关；已经关掉就什么都不做。
      if (wasOpen && plusToggleOpenMenu() !== null) plusToggleEscapeEditor()
      // 兜底：宿主可能在"菜单打开后的 effect"里再聚焦一次，把键盘重新顶起来。
      // 只在菜单开着时按，用户一碰编辑面就全撤（见 onEditorPointerDown）。
      cancelCollapse()
      for (const delay of [120, 320, 640]) {
        collapseTimers.push(
          window.setTimeout(() => {
            if (plusToggleOpenMenu() !== null) plusToggleDropEditorFocus()
          }, delay),
        )
      }
    }

    /** 用户点了编辑面 = 要打字，任何兜底收键盘立刻作废（别和手指抢）。 */
    const onEditorPointerDown = (event)=> {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest(PLUS_TOGGLE_EDITOR_SELECTOR) === null) return
      cancelCollapse()
    }

    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerdown', onEditorPointerDown, true)
    document.addEventListener('click', onClickCapture, true)
    document.addEventListener('click', onClickBubble, false)
innerCleanup = () => {
      cancelCollapse()
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerdown', onEditorPointerDown, true)
      document.removeEventListener('click', onClickCapture, true)
      document.removeEventListener('click', onClickBubble, false)
    };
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
// composer-file-picker.ts
// ---------------------------------------------------------------------------
/**
 * 手机档：输入框回形针 → 「上传图片 / 上传附件」两选弹层。
 *
 * 背景（2026-10-06 报障：「点击输入框的回形针，会弹出上传图片，上传附件两个选项」）：
 * `ComposerFileButton` 直接点宿主的隐藏 `input[type=file]`，Android WebView 于是弹系统
 * 文件选择器 —— 形态由系统决定，插件控制不了，也没有「只挑图片」这条路。
 *
 * 修法：插件自绘一个小浮层给两个选项，选完把点击交回宿主那个 hidden input（`input.click()`），
 * 只给图片那一路临时写 image 通配 accept（click 返回后立刻还原；附件那路不动属性）—— 选择器在
 * click 的同一次调用里读走 accept，所以还原不影响它；校验/上传/可用性/草稿全归宿主 intake。
 *
 * 交接的身份契约（2026-10-11 缺陷）：桥是异步的（原生选择器可以停几十秒），期间用户可能切会话、
 * composer 也可能被 React 重建。所以打开选择器时捕获身份，resolve 后校验「同一元素 + 仍
 * isConnected + 同一会话」，对不上就丢弃这次结果（不交给后来那个输入区、不重放选择器）。
 *
 * 形态归属（2026-10-08，已提 DSH-APP/DSHA#101）：弹的是文件管理还是系统「打开方式」只由 App 侧
 * `onShowFileChooser` 决定（`createIntent()` 直接 launch，少包一层 `Intent.createChooser`）——
 * 插件只能影响 accept ⇒ 换不出 chooser。
 *
 * 三路并存（按可用性排序，都是宿主 intake，不另起一套）：
 *   1. App 侧给了 `window.DSHA.pickFile` 桥 → 走桥（原生弹「打开方式」），文件以 `File[]` 回来写进宿主 hidden input 再派发 `change`；
 *   2. 没有桥但 App 侧合入了 #101 的补丁 → 仍走 hidden input，系统这次会弹 chooser；
 *   3. 以上都没有 → 现状（系统文件管理），行为与今天一致。
 * 图片那一路不上桥：宿主 input + `accept="image/*"` 已经是「只挑图片」，桥反而可能带回通用选择器。
 *
 * DOM 契约（0.2.0-rc.2 核对）：入口 `[data-mobile-nav="file-upload"]` 由
 * components/ComposerFileButton.tsx 渲染（官方 `conversation.input.left` 槽）；宿主 input 在
 * `[data-composer-card]` 内，选择器 `input[type=file]`（0.1.6 起宿主删掉了自己的回形针按钮，
 * 只留这个隐藏 input，其「文件」菜单项也是这么点的）。弹层挂 `document.body`（与 session-menu.ts
 * 同一取舍：frame 里会被第三方 dismiss shim 的捕获期点击链吞掉）。宿主恢复自带两选项入口后可整体删掉本效果。
 */

/** 回形针入口按钮。 */
const FILE_PICKER_TRIGGER_SELECTOR = '[data-mobile-nav="file-upload"]'
/** composer 卡片：宿主 hidden input 在其中。 */
const FILE_PICKER_CARD_SELECTOR = '[data-composer-card]'
/** 宿主真正接收文件的 input —— 插件不另起 intake。 */
const FILE_PICKER_HOST_INPUT_SELECTOR = 'input[type=file]'

/**
 * 当前打开着的那张浮层的 close（一次只会有一张）。效果的 disposer 与「再点一次回形针」
 * 都必须走 close 才能把 keydown / resize / orientationchange / visualViewport(resize+scroll)
 * 这几条持久监听与 rAF 链一起摘掉；只 remove() 节点会把它们留在 document/window 上，
 * 每次档位切换或热重载叠一套，回调还在找已经不在的浮层。
 */
let filePickerActiveClose= null

/** 两个选项：图片走 image 通配，附件优先走桥（见文件头「三路并存」）。 */

/**
 * 选项对应的 accept（空串 = 不改宿主 input 的属性）。
 *
 * 2026-10-07 试过给附件那路显式写全通配 accept（想换出系统「打开方式」应用列表）：真机形态没变，
 * 已回退 —— 根因在 App 侧少包一层 `Intent.createChooser`（见文件头）。所以这里仍是「不改属性」。
 * @param kind - 用户选择的入口。
 * @returns 要临时写到宿主 input 上的 accept；空串表示不动该属性。
 */
function acceptForKind(kind){
  return kind === 'image' ? 'image/*' : ''
}

/** 本效果用到的两条文案（不把 locales 的类型拖进 effects 层）。 */

/**
 * App 侧文件选择桥（DSH-APP/DSHA#101 的备选方案）：命名空间同分享桥
 * （`window.DSHA.canShareFile` / `shareFile`），只声明本效果用得到的那一个方法 ——
 * 缺方法就当作没有桥（半实现的桥不能把附件路带进死胡同）。
 */

/** 桥的入参：accept 空数组 = 不限类型（与宿主 hidden input 不写 accept 等价）。 */

/** 桥的结果分类：拿到文件 / 用户取消 / 该回落宿主 input。 */

/**
 * 取出可用的 `pickFile`（绑定好 this）；没有桥或方法不是函数时返回 undefined。
 * @param bridge - `window.DSHA`。
 * @returns 可直接调用的桥方法。
 */
function bridgePickFile(
  bridge,
){
  return typeof bridge?.pickFile === 'function' ? bridge.pickFile.bind(bridge) : undefined
}

/**
 * 桥的返回值 → 可信的 `File` 列表（脏数据一律丢弃，不把非 File 塞进宿主 input）。
 * @param value - 桥的 resolve 值。
 */
function pickResultFiles(value){
  return Array.isArray(value)
    ? value.filter((item)=> typeof File !== 'undefined' && item instanceof File)
    : []
}

/**
 * 桥的结果该走哪条路：用户取消（`null` / `undefined` / 空数组）**不回落** —— 否则一次取消
 * 会紧接着弹出第二个选择器；桥抛错或返回脏数据才回落，宁可回落到现状也不能点了没反应。
 * @param value - 桥的 resolve 值。
 * @param failed - 桥是否抛错（Promise reject / 同步抛出）。
 * @returns 分类结果。
 */
function classifyBridgeResult(value, failed){
  if (failed) return 'fallback'
  if (value === null || value === undefined) return 'cancelled'
  if (!Array.isArray(value)) return 'fallback'
  // 空数组 = 用户没选（原生侧通常这么回）；元素全不是 File = 脏数据，回落到现状。
  if (value.length === 0) return 'cancelled'
  return pickResultFiles(value).length > 0 ? 'files' : 'fallback'
}

/** 宿主 hidden input（图片/附件两路唯一的 intake）。 */
function filePickerHostInput(){
  const card = document.querySelector(FILE_PICKER_CARD_SELECTOR)
  return card === null ? null : card.querySelector(FILE_PICKER_HOST_INPUT_SELECTOR)
}

/**
 * 把桥挑好的文件交给宿主 intake：写进 hidden input 再派发 `change`。与 `input.click()` 那条路
 * 是同一个入口 —— 校验、大小/数量策略、上传、草稿全部仍归宿主。目标元素**由调用方传入**
 * （发起时捕获的那一个），这里不再全局查询：桥是异步的，resolve 时命中的 input 可能已经
 * 属于另一个会话。
 * @param files - 桥返回的文件。
 * @param input - 发起时捕获的宿主 input；null（当时就没有）时不交接。
 * @returns 是否成功交给宿主（false 时调用方回落 `filePickerOpenHostPicker`）。
 */
function handFilesToHost(files, input){
  if (input === null) return false
  try {
    const transfer = new DataTransfer()
    for (const file of files) transfer.items.add(file)
    input.files = transfer.files
  } catch {
    return false
  }
  input.dispatchEvent(new Event('change', { bubbles: true }))
  return true
}

/** 两个选项的行图标（内联静态 SVG，无用户数据）。 */
const FILE_PICKER_IMAGE_ICON =
  '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true" width="20" height="20">' +
  '<rect x="2.5" y="3.5" width="15" height="13" rx="2.5" stroke="currentColor" stroke-width="1.5"/>' +
  '<circle cx="7.2" cy="8" r="1.4" fill="currentColor"/>' +
  '<path d="M4.2 14.6l3.6-3.4 2.6 2.4 2.3-2.3 3.1 3.3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>'

const FILE_PICKER_HOST_ICON =
  '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true" width="20" height="20" stroke="currentColor" stroke-width="1.5">' +
  '<rect x="2" y="3" width="16" height="11" rx="2"/><path d="M10 14v3M6 17h8" stroke-linecap="round"/></svg>'

const FILE_PICKER_FILE_ICON =
  '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true" width="20" height="20">' +
  '<path d="M12.6 3.2H6.4A1.9 1.9 0 0 0 4.5 5.1v9.8a1.9 1.9 0 0 0 1.9 1.9h7.2a1.9 1.9 0 0 0 1.9-1.9V6.6l-2.9-3.4z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>' +
  '<path d="M12.4 3.4v3.3h3.1" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>' +
  '</svg>'

/**
 * 把点击交回宿主的 hidden input，按选项临时改 accept（两路都会写，click 返回后还原）。
 * @param kind - 用户选择的入口。
 * @param input - 要点的 input；缺省取「当前那一个」（图片路与无桥回落都是同步的，没有身份风险）。
 */
function filePickerOpenHostPicker(kind, input= filePickerHostInput()){
  if (input === null) return
  const accept = acceptForKind(kind)
  const hadAccept = input.hasAttribute('accept')
  const priorAccept = input.getAttribute('accept')
  if (accept !== '') input.setAttribute('accept', accept)
  try {
    input.click()
  } finally {
    if (accept !== '') {
      if (hadAccept) input.setAttribute('accept', priorAccept ?? '')
      else input.removeAttribute('accept')
    }
  }
}

/**
 * 附件那一路：App 侧有 `pickFile` 桥就先走桥（原生自己弹「打开方式」），没有就回落宿主 input。
 *
 * 回落链：桥不存在 → 直接 `filePickerOpenHostPicker('file')`；桥抛错 / 脏数据 / 注入失败 → 也回落（那时
 * 若 App 侧已合入 #101，宿主 input 自己就会弹 chooser）。
 * @param t - 插件 `NS` 命名空间文案。
 * @param readSessionId - 取当前会话 id；宿主缺 sessions 服务时传 undefined（只校验元素身份）。
 */
async function openAttachmentPicker(
  t,
  readSessionId,
){
  const bridge = (window  ).DSHA
  const pick = bridgePickFile(bridge)
  if (pick === undefined) {
    filePickerOpenHostPicker('file')
    return
  }
  // 打开选择器时捕获身份：桥是异步的，这期间用户可能切会话，composer 也可能被 React 重建。
  const target = filePickerHostInput()
  const sessionId = readSessionId?.() ?? null
  let value= null
  let failed = false
  try {
    value = await pick({ accept: [], multiple: true, title: t('fileUploadAttachment') })
  } catch {
    failed = true
  }
  // 交接前校验：同一个元素、仍在文档里、仍是同一个会话。`filePickerHostInput()` 只可能命中已挂载的节点，
  // 「重查仍是同一个元素」即同时证明同一性与 `isConnected`；会话那一路防宿主复用同一棵 composer
  // DOM 换会话。对不上就**丢弃这次结果**：不二手交接、不重放选择器、也不回落去点新 input。
  if (target === null || filePickerHostInput() !== target) return
  if (sessionId !== null && (readSessionId?.() ?? null) !== sessionId) return
  const outcome = classifyBridgeResult(value, failed)
  if (outcome === 'cancelled') return
  if (outcome === 'files' && handFilesToHost(pickResultFiles(value), target)) return
  filePickerOpenHostPicker('file', target)
}

/** 浮层与锚点的间距。 */
const FILE_PICKER_GAP = 8
/** 夹进视口时留的边距。 */
const FILE_PICKER_EDGE = 8

/** 锚点盒（`getBoundingClientRect()` 的子集，纯核不依赖 DOMRect）。 */

/** 浮层自身尺寸。 */

/** 可见几何带 —— layout 视口坐标下「真正看得见」的那一段横带 / 竖带。 */

/**
 * 浮层落位纯核（无 DOM，2026-10-13 抽出并导出，好让数值被测试钉住）：
 * 锚点上方优先 8px，放不下就翻到下方，最后夹进可见带、四舍五入到整像素。
 *
 * 为什么是「带」而不是「视口高」：`getBoundingClientRect()` 与 `position: fixed` 的
 * top/left 都是 layout 视口坐标，与视觉视口可能只差一个平移（iOS 键盘滚动模型，Safari
 * 不认 `interactive-widget`（本仓 2026-10-30 起也不再声明它）；键盘模型统一按 visualViewport 处理，两条通道重合）
 * —— 锚点盒与返回值都**不需要**换算，只有「夹进哪一段」得用视觉视口那一段（`filePickerVisibleBand()`）。
 * @param anchor - 锚点（回形针）盒，layout 视口坐标。
 * @param own - 浮层自身尺寸。
 * @param band - 可见带，layout 视口坐标。
 * @returns 写进 `style.top` / `style.left` 的整像素值。
 */
function computePickerPlacement(
  anchor,
  own,
  band,
){
  let top = anchor.top - FILE_PICKER_GAP - own.height
  if (top < band.top + FILE_PICKER_EDGE) top = Math.min(anchor.bottom + FILE_PICKER_GAP, band.bottom - own.height - FILE_PICKER_EDGE)
  const left = Math.max(band.left + FILE_PICKER_EDGE, Math.min(anchor.left, band.right - own.width - FILE_PICKER_EDGE))
  return { top: Math.round(Math.max(band.top + FILE_PICKER_EDGE, top)), left: Math.round(left) }
}

/**
 * 可见几何带，layout 视口坐标。优先 `visualViewport`：键盘弹起时它只缩视觉视口，
 * `window.innerHeight` 仍是整块布局视口高，按它夹会把浮层夹到键盘底下（那正是
 * 2026-10-07 真机报障「浮层停在会话中部」的同一族问题）。拿不到 visualViewport
 * （旧宿主 / 测试桩）才回退 `innerWidth` / `innerHeight` —— 回退档与旧版逐字等价。
 *
 * `offsetTop` / `offsetLeft` 是视觉视口相对 layout 视口的位移：捏合缩放或键盘引起
 * 页面滚动时非 0，所以带的两端都要带上它，否则锚点在带内的判定会整体偏掉。
 * @returns 可见带（layout 视口坐标）。
 */
function filePickerVisibleBand(){
  const vv = window.visualViewport
  if (vv !== undefined && vv !== null) {
    return { top: vv.offsetTop, bottom: vv.offsetTop + vv.height, left: vv.offsetLeft, right: vv.offsetLeft + vv.width }
  }
  return { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth }
}

/**
 * 弹出文件选项浮层；已打开时先关掉旧的（幂等）。
 *
 * 形态（2026-10-06 店主反馈：「这个 UI 太丑了，缩小点，不要从底部弹出」）：不是整宽底部弹层，
 * 而是贴着回形针的小浮层 —— 宽度贴内容（`max-content`，上限 min(78vw,240px)），行高 34px、
 * 间距 0、字号 14px；位置由触发按钮的 rect 算：上方优先 8px，放不下才翻到下方，夹进视口。
 * 位置每次视口变化都重算（2026-10-07 真机报障：只算一次会停在会话中部）。
 * 无「取消」行：点浮层外或按返回键关闭（浮层外的透明遮罩只负责收点击）。
 * @param t - 插件 `NS` 命名空间文案。
 * @param trigger - 被点的回形针入口（定位锚点）。
 * @param readSessionId - 附件那一路的会话身份来源（见 `openAttachmentPicker`）。
 */
function filePickerOpenSheet(
  t,
  trigger,
  readSessionId,
){
  // 关掉上一张浮层 —— 必须走它自己的 close（摘监听/rAF/计时器），只 remove() 节点会把监听留在
  // document/window 上（见下方的 disposer 注释）。
  filePickerActiveClose?.()
  filePickerActiveClose = null
  const backdrop = document.createElement('div')
  backdrop.dataset.mobileNav = 'file-picker-backdrop'
  const sheet = document.createElement('div')
  sheet.dataset.mobileNav = 'file-picker'
  sheet.setAttribute('role', 'dialog')
  sheet.setAttribute('aria-modal', 'true')
  sheet.setAttribute('aria-label', t('fileUpload'))

  const rows= [
    { kind: 'image', icon: FILE_PICKER_IMAGE_ICON, label: t('fileUploadImage') },
    { kind: 'file', icon: FILE_PICKER_FILE_ICON, label: t('fileUploadAttachment') },
    { kind: 'host', icon: FILE_PICKER_HOST_ICON, label: t('fileHost') },
  ]
  /** 打开期间挂上的监听/rAF，关闭时逐个摘掉。 */
  const teardown= []
  const close = ()=> {
    if (filePickerActiveClose === close) filePickerActiveClose = null
    for (const off of teardown.splice(0)) off()
    backdrop.remove()
  }
  filePickerActiveClose = close
  const onKey = (event)=> {
    if (event.key === 'Escape') close()
  }
  for (const row of rows) {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.mobileNav = 'file-picker-option'
    button.dataset.kind = row.kind
    const icon = document.createElement('span')
    icon.dataset.mobileNav = 'file-picker-icon'
    icon.innerHTML = row.icon
    const label = document.createElement('span')
    label.textContent = row.label
    button.append(icon, label)
    button.addEventListener('click', () => {
      close()
      // 附件优先走桥（App 侧有的话），图片仍走宿主的 accept="image/*"。
      if (row.kind === 'host') {
        if (trigger.isConnected && !trigger.disabled) hostPickerByTrigger.get(trigger)?.(true)
      } else if (row.kind === 'file') void openAttachmentPicker(t, readSessionId)
      else filePickerOpenHostPicker(row.kind)
    })
    sheet.append(button)
  }
  // 只认浮层外的点按（浮层内的单击不关，避免选完立刻又被关闭）。
  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop) close()
  })
  document.addEventListener('keydown', onKey, true)
  teardown.push(() => document.removeEventListener('keydown', onKey, true))
  backdrop.append(sheet)
  document.body.append(backdrop)

  // 定位：锚点 rect → 上方优先，夹进视口。挂载后再量，所以这里量得到自身尺寸。
  // 先定好位再显形（2026-10-07 店主：「点击回形针弹出来的两个选项，会弹一下」）：点回形针会让
  // 软键盘收起，视口在随后约 200ms 里持续变化，按旧坐标立刻画出来就是「先出现在键盘上方、再跳
  // 一下」。所以隐藏挂载（`visibility` 不参与布局、仍能量尺寸），等连续两帧位置相同再显形；
  // follow 跑完或 400ms 兜底也必须显形，免得 rAF 停摆（后台标签页）把浮层永久留在隐藏态。
  sheet.style.visibility = 'hidden'
  let revealed = false
  const reveal = ()=> {
    if (revealed) return
    revealed = true
    sheet.style.visibility = ''
  }
  let stableKey = ''
  let stableFrames = 0
  const revealTimer = window.setTimeout(reveal, 400)
  teardown.push(() => window.clearTimeout(revealTimer))
  const place = ()=> {
    if (!trigger.isConnected) {
      close()
      return
    }
    // 每一次都重取锚点 rect —— 键盘动画期间锚点自己在动，缓存它等于不跟随
    // （「键盘抬起时浮层仍跟着锚点走」就是这个效果的原始目的）。
    const anchor = trigger.getBoundingClientRect()
    const own = sheet.getBoundingClientRect()
    const settled = computePickerPlacement(anchor, own, filePickerVisibleBand())
    const nextTop = `${settled.top}px`
    const nextLeft = `${settled.left}px`
    // 写前比较：follow 链每帧都调一次 place，值没变时重写 inline 样式会让样式失效并同步
    // 重算这一层（本仓同型修复见 installed-list 的 write()）。
    if (sheet.style.top !== nextTop) sheet.style.top = nextTop
    if (sheet.style.left !== nextLeft) sheet.style.left = nextLeft
    const key = `${settled.top}:${settled.left}`
    if (key === stableKey) stableFrames += 1
    else {
      stableKey = key
      stableFrames = 0
    }
    if (stableFrames >= 2) reveal()
  }
  place()
  // 重锚定（2026-10-07 真机报障）：浮层是 fixed，坐标只在打开时算一次的话，点回形针导致软键盘
  // 收起时布局整体下移约一个键盘高，浮层却留在旧视口坐标 —— 真机上停在会话中部（离回形针
  // ≈350px）。视口一变就重算，键盘动画是渐进的所以再跟 12 帧 rAF；锚点脱离文档时直接收起。
  //
  // 「键盘跟随」为什么没被这次去重削弱（本效果的原始目的，2026-10-13 复核）：跟随靠的是
  // ①`place()` 每次都重取锚点 rect、②每次都重算可见带（`filePickerVisibleBand()` 现读 visualViewport，
  // 键盘动画的每一帧高度都不一样）、③四类视口监听与 12 帧 follow 都仍然接在 `place()` 上。
  // 变的只有**排程去重**：一次键盘动画会在同一帧里连发 resize + visualViewport.resize +
  // visualViewport.scroll（有时再叠 orientationchange），原来每一个都同步 place 一遍，
  // 同一帧做三四遍同样的测量；follow 链本来就每帧 place，所以链在跑时把这些事件吸收掉。
  // 链一结束（12 帧 ≈ 键盘动画跑完）立刻恢复「视口一变就 place」的旧行为。
  let following = true
  const onViewport = ()=> {
    if (following) return
    place()
  }
  window.addEventListener('resize', onViewport)
  window.addEventListener('orientationchange', onViewport)
  window.visualViewport?.addEventListener('resize', onViewport)
  window.visualViewport?.addEventListener('scroll', onViewport)
  teardown.push(() => window.removeEventListener('resize', onViewport))
  teardown.push(() => window.removeEventListener('orientationchange', onViewport))
  teardown.push(() => window.visualViewport?.removeEventListener('resize', onViewport))
  teardown.push(() => window.visualViewport?.removeEventListener('scroll', onViewport))
  let frames = 0
  let raf = requestAnimationFrame(function follow() {
    // The keyboard animation is progressive, so the anchored position only
    // stops changing after ~10 frames; reveal on the last one at the latest.
    place()
    // 浮层可能刚在 place() 里被收起（锚点脱离文档 → close()）：close 的 teardown 已经取消了
    // 本链，这里只需把标志复位、不再排帧、也不再显形。
    if (!sheet.isConnected) {
      following = false
      return
    }
    if (++frames < 12) raf = requestAnimationFrame(follow)
    else {
      following = false
      reveal()
    }
  })
  teardown.push(() => cancelAnimationFrame(raf))
}

/**
 * 安装输入框文件入口弹层。按 TOUCH_QUERY 武装（#259 ②：平板 ≥1024 原生布局同样没有拖放/hover；落位不依赖手机壳）。
 * @param ctx - client 上下文。
 */
function installComposerFilePicker(ctx){
  let innerCleanup = null;
  let disposed = false;
  const stopGate = installMobileEffect(ctx, 'dsh-web-mobile: composer file picker', () => {
    disposed = false;
    innerCleanup = null;
    const t = composerMakeTranslator(MOBILE_EN_LOCALE) 
    // 会话身份来源：切了会话就不能再往原 input 交接 —— 宿主切会话时可能复用同一棵
    // composer DOM（元素还连着，只比元素会认错），所以会话 id 也要一起对账。
    const sessionIdOf = ()=>
      currentSessionIdOf(ctx.sessions.list.getSnapshot()) ?? null
    const onClick = (event)=> {
      const target = event.target
      if (!(target instanceof Element)) return
      const trigger = target.closest(FILE_PICKER_TRIGGER_SELECTOR)
      if (trigger === null || trigger.hasAttribute('disabled')) return
      // 入口自己不再直点宿主 input（ComposerFileButton 2026-10-06 起只渲染按钮），
      // 这里吞掉这一击，唯一的后续是弹层。
      event.preventDefault()
      event.stopPropagation()
      filePickerOpenSheet(t, trigger, sessionIdOf)
    }
    document.addEventListener('click', onClick, true)
innerCleanup = () => {
      document.removeEventListener('click', onClick, true)
      // 浮层还开着就按它自己的路径关掉（先摘监听/rAF，再删节点）——只 remove() 节点会把 5 个
      // 持久监听留在 document/window 上，切换档位/热重载就叠一套。
      filePickerActiveClose?.()
      filePickerActiveClose = null
      document.querySelector('[data-mobile-nav="file-picker-backdrop"]')?.remove()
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
// attachment-mention.ts — ATTACHMENT_NS / ATTACHMENT_EN_LOCALE from locales.js (100% English)
// ---------------------------------------------------------------------------
/**
 * 「本次附件」 @ source: while the composer rail above the input holds draft
 * attachments (uploaded files and images), typing `@` lists them in their own
 * menu section; a pick inserts one non-editable chip whose model form names
 * that attachment (format + rationale: `serializeRef` in the core file).
 * The `/` command menu is untouched — this source binds `@` only.
 *
 * Mobile-only by the plugin's desktop no-op promise: the source is registered
 * under MOBILE_QUERY via installMobileEffect and unregistered when it stops
 * matching.
 *
 * HOW THE RAIL IS READ (public services only — no DOM, no fiber):
 *   sessions.scope(sessionId)                 → the session-scope ctx
 *   conversation.input.for(actx).state        → SnapshotStore<InputState>
 *       (frozen contract `SessionInput.state`, ui-conversation input/contract.d.ts)
 *   InputState.attachmentIds                  → ordered draft ids
 *   conversation.resolveDraftAttachments(ids) → `{ kind, id, file }` descriptors
 *       (the rc.6 `imageIds` / `draftImages(ids)` predecessors were removed with
 *       the host floor: 0 hits in the 0.2.2-rc.1 ui-conversation bundle)
 *   conversation.fileUploads.getSnapshot()    → `{ [id]: { status } }` (optional)
 * This is exactly what the host's own composer renders the rail from
 * (ui-conversation lib/client.js: InputBar `resolveDraftAttachments(input.attachmentIds)`).
 *
 * RE-AUDIT ON EVERY HOST UPGRADE (ui-conversation / ui-input-trigger):
 * - `attachmentIds` / `resolveDraftAttachments` / `fileUploads` names (the
 *   two latter are NOT in the frozen IConversation face — public class
 *   members only). A rename degrades to "section never appears", not to an error.
 * - `sinkSerialized` clears attachmentIds BEFORE codec.serialize runs, which is
 *   why the chip ref is a self-contained pick-time snapshot.
 * - rc.2 candidate fields `section`/`value`, `showGroupTitle`, `drilled`, and
 *   the insert `appearance` (chip glyphs: 'session' | 'file' | 'folder' only —
 *   there is no image glyph, so images use 'file').
 */

/** Own locale namespace, package-prefixed (locales.ts stays untouched; same NS/zh/en shape as ui-reference). */





// ── Structural views of host services (rc.2 runtime shapes; never imported,
//    so this compiles against the rc.6 typings the repo pins). ──








/**
 * The current draft rail of one session, or [] when this host generation
 * does not expose it (missing members = capability absent, not an error).
 */
function readDraftAttachments(ctx, sessionId){
  const sessions = ctx.get('sessions')  
  const conversation = ctx.get('conversation')  
  const actx = sessions?.scope?.(sessionId)
  if (actx === undefined || conversation?.input?.for === undefined) return []
  const ids = draftAttachmentIdsOf(conversation.input.for(actx)?.state?.getSnapshot())
  if (ids.length === 0) return []
  const descriptors = typeof conversation.resolveDraftAttachments === 'function'
    ? conversation.resolveDraftAttachments(ids)
    : undefined
  return normalizeDraftAttachments(descriptors, conversation.fileUploads?.getSnapshot())
}

function attachmentCopyOf(ctx){
  const t = composerMakeTranslator(ATTACHMENT_EN_LOCALE)
  return {
    section: t('section'),
    kindFile: t('kind.file'),
    kindImage: t('kind.image'),
    uploading: t('status.uploading'),
    failed: t('status.failed'),
    unnamed: (n) => t('unnamed', { n }),
    mention: t('mention'),
  }
}

/** The source object; `ctx` must be a scope where inputTriggers/sessions/conversation resolve. */
function createAttachmentSource(ctx){
  return {
    trigger: '@',
    name: ATTACHMENT_SOURCE,
    order: ATTACHMENT_SOURCE_ORDER,
    // Section title comes from the candidates' own `section`; the group title
    // would otherwise look up `slash.menu` with our raw source name.
    showGroupTitle: false,
    candidates(session, req) {
      if (req.signal.aborted) return Promise.resolve([])
      // MUST NOT THROW. The host calls `source.candidates(...)` synchronously and
      // only attaches `.then(onFulfilled, onRejected)` AFTER the call returns
      // (ui-input-trigger `fetchCandidates`: 「for (const source of roster)
      // source.candidates(projection, …).then(…)」), so a synchronous throw here
      // is nobody's rejection and takes down that whole `@` / `/` menu beat.
      // The read below is deliberately synchronous, and its dependencies are
      // host-side getters that can throw on a released scope
      // (`conversation.input.for()` → "requires a retained Session scope"), so a
      // capability gap must stay a capability gap: an empty list, the same
      // result as a host generation without these members.
      try {
        // Synchronous read: resolves in the same microtask turn as the reference
        // source's skeleton, so no pending row flashes for this group.
        return Promise.resolve(buildCandidates(readDraftAttachments(ctx, session.sessionId), req.query, req.drilled === true, attachmentCopyOf(ctx)))
      } catch {
        return Promise.resolve([])
      }
    },
    onPick({ candidate }) {
      const insert = insertForPick(candidate.value, attachmentCopyOf(ctx))
      return insert === undefined ? undefined : { insert }
    },
    codec: {
      // The chip's own clipboard projection is cached on the occurrence at
      // insert time; this path only serves owner-side re-projection.
      clipboardText: (ref) => insertForPick(ref, attachmentCopyOf(ctx))?.clipboardText ?? '',
      serialize: (ref) => {
        try {
          return Promise.resolve(serializeRef(ref))
        } catch (error) {
          return Promise.reject(error)
        }
      },
    },
  }
}

/**
 * Register the 「本次附件」 @ source while the mobile breakpoint matches.
 * `inputTriggers` is optional at the fiber level (ctx.inject): a host
 * without ui-input-trigger simply never arms the feature.
 * @param ctx - client root context.
 */
function installAttachmentMention(ctx){
  let innerCleanup = null;
  let disposed = false;
  const stopLocales = ctx.effect(() => ctx.locale.register(ATTACHMENT_NS, { en: ATTACHMENT_EN_LOCALE }), 'dsh-web-mobile: attachment mention dictionaries')
  ctx.inject(['inputTriggers'], (scope) => {
    installMobileEffect(scope, 'dsh-web-mobile: attachment mention source', () => {
      const registry = scope.get('inputTriggers')
      if (typeof registry?.registerSource !== 'function') return undefined
      innerCleanup = registry.registerSource(createAttachmentSource(scope))
      return () => {
        if (innerCleanup !== null) {
          const cleanup = innerCleanup;
          innerCleanup = null;
          cleanup();
        }
      }
    })
  })
  return () => {
    if (disposed) return;
    disposed = true;
    if (innerCleanup !== null) {
      const cleanup = innerCleanup;
      innerCleanup = null;
      cleanup();
    }
    if (typeof stopLocales === 'function') stopLocales();
  };
}

// ---------------------------------------------------------------------------
// focus-gesture-guard.ts
// ---------------------------------------------------------------------------
/**
 * 触屏：只有「手指点在输入框上」才允许唤起软键盘（owner 2026-11-05）。
 *
 * 报障：「随便一个返回就会唤起输入法，真的好烦」——宿主大量流程会在挂载、
 * 返回、切换页签时代码里 `el.focus()`（或给输入框挂 `autoFocus`），桌面上这是
 * 体贴，手机上每一次都等于把键盘顶到屏幕下半张。
 *
 * 做法：在移动档内包一层 `focus`，对**文本输入面**（input 的文本类 type、
 * textarea、contenteditable）加一个手势门：
 *   - 最近 FOCUS_GESTURE_WINDOW_MS 内，用户真的在该元素（或它的祖先/后代）上按下过 →
 *     放行，走原生 focus（键盘正常弹出）；
 *   - 否则吞掉这次 focus（元素不获得焦点，键盘不弹）。
 * 非文本目标（按钮、菜单容器、对话框、`tabindex=-1` 的壳）一律不受影响 ——
 * 宿主靠它们做焦点管理，压掉会破坏键盘/读屏导航。
 *
 * 为什么改原型而不是逐个改调用方：宿主自己有几十处 `ref.current?.focus()` /
 * `autoFocus`（见 docs 里的清点），插件不可能逐一改写；原型层是唯一能把
 * 「有没有真实手势」统一判定的位置。
 *
 * 作用域：MOBILE_QUERY（<1024 且粗指针）。桌面保留宿主原有的自动聚焦。
 * 与 composer-keyboard-guard（iOS 的 keepFocus 影子）互不影响：两者都只是
 * 「让某次 focus 不生效」，叠加时先命中者返回即可。
 */

/** 输入卡根：卡内的按下不在这里收键盘（见 blurUnfocusedTap）。 */

/** 用户手指在输入面上的记录有效时长：轻点后 React 的回调链通常 <100ms。 */
const FOCUS_GESTURE_WINDOW_MS = 1200

/** 会唤起软键盘的 input type（file/checkbox/button 等不算）。 */
const FOCUS_TEXT_INPUT_TYPES = new Set([
  '', 'text', 'search', 'email', 'url', 'tel', 'password', 'number',
  'date', 'time', 'datetime-local', 'month', 'week',
])

/**
 * 这个元素是不是「文本输入面」——即聚焦它就会弹出软键盘。
 * @param element - 待判定元素。
 * @returns 是文本输入面时为 true。
 */
function isTextEntry(element){
  if (element === null) return false
  const tag = element.tagName
  if (tag === 'TEXTAREA' || tag === 'INPUT') {
    if (element.readOnly === true || element.disabled === true) return false
    if (typeof element.hasAttribute === 'function' && (element.hasAttribute('readonly') || element.hasAttribute('disabled'))) return false
    if (tag === 'TEXTAREA') return true
    const type = (element ).type ?? ''
    return FOCUS_TEXT_INPUT_TYPES.has(type.toLowerCase())
  }
  const editable = element.getAttribute('contenteditable')
  return editable !== null && editable !== 'false'
}

/**
 * 这次 focus 该不该被吞掉。
 * @param element - 收到 focus() 的元素。
 * @param gestureTarget - 最近一次真实手势落在的元素（无手势为 null）。
 * @param sinceGestureMs - 距那次手势的毫秒数。
 * @returns 需要拦截时为 true。
 */
function isLabelForControl(gestureTarget, element) {
  if (!(gestureTarget instanceof Element)) return false
  const label = gestureTarget.tagName === 'LABEL'
    ? gestureTarget
    : (typeof gestureTarget.closest === 'function' ? gestureTarget.closest('label') : null)
  if (label === null) return false
  if ('control' in label && label.control === element) return true
  const htmlFor = typeof label.getAttribute === 'function' ? label.getAttribute('for') : null
  return typeof htmlFor === 'string' && htmlFor !== '' && element.id === htmlFor
}

const BLUR_EXEMPT_INTERACTIVE_SELECTOR =
  'button, a[href], [role="button"], label, summary, [role="menuitem"], [role="option"], [role="tab"], [data-dsha-file-sheet]'

function shouldBlockProgrammaticFocus(
  element,
  gestureTarget,
  sinceGestureMs,
  keyboardNavRecent = false,
){
  if (!isTextEntry(element)) return false
  if (keyboardNavRecent) return false
  if (gestureTarget === null) return true
  if (sinceGestureMs > FOCUS_GESTURE_WINDOW_MS) return true
  const gestureIsDocRoot = gestureTarget === document.body || gestureTarget === document.documentElement
  if (element === gestureTarget || element.contains(gestureTarget) || (!gestureIsDocRoot && gestureTarget.contains(element))) return false
  if (isLabelForControl(gestureTarget, element)) return false
  return true
}


function installFocusGestureGuard(ctx){
  let innerCleanup = null;
  let disposed = false;
  const stopGate = installMobileEffect(ctx, 'dsh-web-mobile: focus requires a real tap', () => {
    disposed = false;
    innerCleanup = null;
    let gestureTarget = null
    let gestureAt = 0
    let keyboardNavAt = 0

    const blurUnfocusedTap = (target)=> {
      const active = document.activeElement
      if (!(active instanceof Element) || !isTextEntry(active)) return
      if (active === target || active.contains(target) || target.contains(active)) return
      // Do not blur on pointerdown when tapping composer card controls or interactive
      // buttons/links/menus/tabs/sheets: blurring on pointerdown causes Android WebView
      // to swallow the subsequent click as a keyboard-dismiss tap.
      if (typeof target.closest === 'function') {
        if (target.closest(COMPOSER_CARD_SELECTOR) !== null) return
        if (target.closest(BLUR_EXEMPT_INTERACTIVE_SELECTOR) !== null) return
      }
      if (typeof active.blur !== 'function') return
      active.blur()
    }

    const record = (event)=> {
      const target = event.target
      if (event.isTrusted === false && (target === document.body || target === document.documentElement)) return
      if (target instanceof Element) {
        gestureTarget = target
        gestureAt = performance.now()
        blurUnfocusedTap(target)
      }
    }

    const onKeyDown = (event)=> {
      if (event.isTrusted === false) return
      if (event.key === 'Tab') {
        keyboardNavAt = performance.now()
      }
    }

    const isAllowed = (element)=> {
      const now = performance.now()
      const keyboardNavRecent = keyboardNavAt > 0 && now - keyboardNavAt <= FOCUS_GESTURE_WINDOW_MS
      return !shouldBlockProgrammaticFocus(
        element,
        gestureTarget,
        gestureTarget === null ? Number.POSITIVE_INFINITY : now - gestureAt,
        keyboardNavRecent,
      )
    }

    /** Layers go through the shared focus stack (core.js installFocusLayer)
     *  so this guard and the shadowFocus guards on HTMLInputElement.prototype
     *  compose in any arm/dispose order and the original descriptor always comes back. */
    const patch = (owner)=> {
      if (owner === undefined) return () => {}
      if (typeof installFocusLayer !== 'function') return () => {}
      return installFocusLayer(owner, function (element, options, next) {
        if (isAllowed(element)) return next();
      })
    }

    const disposers= []
    disposers.push(patch(globalThis.HTMLElement?.prototype))
    if (typeof HTMLInputElement !== 'undefined') disposers.push(patch(HTMLInputElement.prototype))
    if (typeof HTMLTextAreaElement !== 'undefined') disposers.push(patch(HTMLTextAreaElement.prototype))

    const onFocusIn = (event)=> {
      const target = event.target
      if (!(target instanceof Element)) return
      if (isAllowed(target)) return
      if (typeof target.blur === 'function') target.blur()
    }

    document.addEventListener('pointerdown', record, true)
    document.addEventListener('touchstart', record, true)
    document.addEventListener('mousedown', record, true)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('focusin', onFocusIn, true)

innerCleanup = () => {
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('pointerdown', record, true)
      document.removeEventListener('touchstart', record, true)
      document.removeEventListener('mousedown', record, true)
      for (const dispose of disposers) dispose()
    };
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
// model-menu-anchor.ts
// ---------------------------------------------------------------------------
/**
 * 模型 / 推理等级菜单的锚点修正（2026-09-23 店主："这个模型打开，是不是有点偏左边？"）。
 *
 * 真机取证（360×754）：
 *   MENU  box=12,605,246,74   class=_7KE1Ra_menu  role=menu  aria-label="模型与推理等级"
 *         style="left: 12px; top: 605px"  position:fixed  **parent=BODY**（portal 出去的）
 *   CARD  [data-composer-card] = 16..342      TRIG = 219..249, 687..715
 *
 * 宿主按「菜单右缘贴触发器右缘」定位 ⇒ 菜单落 12..258（店主第一眼："是不是有点偏左边？"）。
 * 本插件早先用 CSS 居中过它，但菜单 portal 到 body 之后那条 `_root > _menu` 子代链断掉，
 * 规则成了**死规则**。CSS 够不到 portal 节点，所以在这里用 JS 重锚。
 *
 * 落位：菜单能完整放入视口时右缘贴触发器；窄屏越界或触发器不可用时，
 * 回退为输入框内居中。两种锚点都不可用时保持宿主位置。其它菜单不碰。
 *
 * ## 成本（2026-09-23 优化，店主批准）
 *
 * 本机实测（18,359 节点）：`querySelectorAll('[class*="_7KE1Ra_menu"]')` = **0.568ms/次**、
 * `querySelector('[data-composer-card]')` = 0.08ms/次。旧版把这些查询挂在
 * `pointerdown`/`click`/`resize`/`scroll` 上 ⇒ **菜单关着时每次滚动也白花约 0.65ms/帧**
 * （模型流式输出时页面每帧都在滚，最吃这一口；60Hz 帧预算的 4%、120Hz 的 8%）。
 *
 * 现在分两条路径：
 *   · `refresh()` —— **唯一的查询入口**，只在"可能开关菜单"的交互后跑（点到/聚焦/按键在
 *     触发器或菜单上）。查到后缓存菜单、触发器和输入框。
 *   · `follow()` —— 滚动/改变尺寸只对缓存节点重算位置，
 *     `active === null` 时**直接返回、零查询**。
 *
 * 为什么不能干脆删掉 scroll 监听：实测滚动时输入框卡片会移动（同会话内 365 → 648），
 * 菜单开着时得跟着挪，否则会和卡片错位。
 *
 * 为什么不用 MutationObserver：会话在流式输出，`subtree` 观察等于每帧扫全场。
 *
 * ## 成本（2026-10-13 第二轮，三处同帧重复工作）
 *
 * 1. **rect 一帧一读**：`findMenu()` 为判定「菜单可见」先读一次菜单盒，`place()` 紧接着
 *    又对**同一个**菜单节点读第二次（旧版 :76-77 → :84）。现在本帧内同一个元素的
 *    `getBoundingClientRect()` 只读一次、结果在帧内复用（`frameRects`）。
 * 2. **rAF 槽合并**：旧版 `if (raf !== 0) return` 是「先到者胜」——同一帧里先排了
 *    `follow()` 再来的 `refresh()` 会被整份丢掉，那次交互当帧就不落位。改成「槽位保存
 *    最新那份意图」，后到者覆盖先到者，请求不再丢。
 * 3. **还值不置空**：旧版收尾统一把 inline left 置成空串，会把宿主自己那行位置一起抹掉；
 *    现在记下第一次接管时的原值并按原值还回去。
 */

/** 模型触发器（图标形态的 chip）。 */
const MODEL_MENU_ANCHOR_TRIGGER = '[class*="_7KE1Ra_trigger"]'

/** 模型 / 推理等级菜单（portal 在 body 下）。 */
const MODEL_MENU_ANCHOR_MENU = '[class*="_7KE1Ra_menu"]'

/** 输入框（composer 卡片）—— 菜单在它里面水平居中。 */
const MODEL_MENU_ANCHOR_CARD = '[data-composer-card]'

/** 贴边留白。 */
const MODEL_MENU_ANCHOR_GUTTER = 8

/** 宿主在打开动画/二次测量里会再写位置，补几次收尾（毫秒）。 */
const MODEL_MENU_ANCHOR_SETTLE_MS = [0, 60, 200]

function installModelMenuAnchor(ctx){
  let innerCleanup = null;
  let disposed = false;
  const stopGate = installMobileEffect(ctx, 'dsh-web-mobile: model menu anchor', () => {
    disposed = false;
    innerCleanup = null;
    let raf = 0
    /** 本帧待跑的那一份意图。后到的请求覆盖它（见 schedule()）。 */
    let pending= null
    /**
     * 本帧的 rect 缓存（键 = 元素）。同一趟定位里同一个元素只读一次：`findMenu()` 判定
     * 可见性要读菜单盒，`place()` 又用同一个菜单盒。帧开始重建、帧结束丢弃，
     * 所以跨帧（布局可能已经变了）绝不会用到陈旧值。
     */
    let frameRects= null
    const timers= []
    /** 已确认「开着」的菜单节点；null 表示当前没有菜单（滚动路径据此零查询）。 */
    let active= null
    let activeTrigger= null
    let activeCard= null
    /**
     * 我们最后写进 inline left 的节点与值。卸载/菜单消失时要把这行还回去 ——
     * 否则宿主之后再渲染同一个菜单会带着我们留下的位置（issue #86）。
     * 只在值仍是我们写的那份时才还，避免抹掉宿主自己写的位置。
     *
     * `original` = **第一次接管这个菜单时**宿主留下的那行 inline left（可能是空串，
     * 也可能是宿主自己写过的值）。收尾按它还原 —— 旧版一律置空串，宿主的位置会被一起抹掉。
     */
    let placedLeft= null

    /** 交还我们写过的那行 inline left（值仍是我们写的才动），并放弃所有权。 */
    const releasePlacement = ()=> {
      const placed = placedLeft
      placedLeft = null
      if (placed !== null && placed.el.style.left === placed.value) placed.el.style.left = placed.original
    }

    /**
     * 本文件**唯一**的 rect 读点。同一帧里同一个元素复用第一次的结果
     * （`frameRects` 为 null 时——理论上只在帧外——退化为裸读，行为不变）。
     */
    const laidOut = (el)=> {
      if (el === null) return null
      const cached = frameRects?.get(el)
      if (cached !== undefined) return cached
      const box = el.getBoundingClientRect()
      const result = box.width > 0 && box.height > 0 ? box : null
      frameRects?.set(el, result)
      return result
    }

    /** 唯一的全文档查询入口（只在交互路径调用，见文件头「成本」）。 */
    const findMenu = ()=> {
      for (const el of document.querySelectorAll(MODEL_MENU_ANCHOR_MENU)) {
        if (laidOut(el) !== null) return el
      }
      return null
    }

    /** Align to the trigger's right edge when it fits; otherwise center on the card. */
    const place = (menu)=> {
      const menuBox = laidOut(menu)
      if (menuBox === null) return
      const width = menuBox.width
      const viewport = document.documentElement.clientWidth
      const max = Math.max(MODEL_MENU_ANCHOR_GUTTER, viewport - width - MODEL_MENU_ANCHOR_GUTTER)
      const triggerBox = laidOut(activeTrigger)
      const cardBox = laidOut(activeCard)
      const flush = triggerBox === null ? null : triggerBox.right - width
      let left
      if (flush !== null && flush >= MODEL_MENU_ANCHOR_GUTTER && flush <= max) left = flush
      else if (cardBox !== null) left = cardBox.left + (cardBox.width - width) / 2
      else return
      const next = `${Math.round(Math.min(Math.max(left, MODEL_MENU_ANCHOR_GUTTER), max))}px`
      if (placedLeft !== null && placedLeft.el !== menu) releasePlacement()
      if (placedLeft === null) {
        // 第一次接管：先记原值，再写我们的值。
        placedLeft = { el: menu, value: next, original: menu.style.left }
      } else {
        placedLeft.value = next
      }
      if (menu.style.left !== next) menu.style.left = next
    }

    /** 交互路径：刷新缓存（会查询）并按新位置落位。 */
    const refresh = ()=> {
      active = findMenu()
      activeTrigger = active === null ? null : document.querySelector(MODEL_MENU_ANCHOR_TRIGGER)
      activeCard = active === null ? null : document.querySelector(MODEL_MENU_ANCHOR_CARD)
      if (active !== null) place(active)
    }

    /** 滚动 / 改变尺寸路径：只用缓存节点重算，不查询。 */
    const follow = ()=> {
      if (active === null) return
      if (laidOut(active) === null) {
        // 菜单已经不在了（收起/卸载）：把位置还回去，别再占着。
        releasePlacement()
        active = null
        activeTrigger = null
        activeCard = null
        return
      }
      place(active)
    }

    /**
     * 把一次定位请求排进下一帧。**合并语义**：一帧只跑一次，槽位存的是「最新那份意图」，
     * 后到的请求覆盖先到的（不是被丢掉）。
     *
     * 旧版是「先到者胜」的 `if (raf !== 0) return`：同一帧里 `follow()` 之后来的
     * `refresh()` 会被整份吃掉 —— 用户刚点开菜单、同一帧页面又在滚（流式输出时常态）时，
     * 那次交互当帧不落位，只能等 60ms/200ms 的收尾计时器兜底。
     */
    const schedule = (run)=> {
      pending = run
      if (raf !== 0) return
      raf = window.requestAnimationFrame(() => {
        raf = 0
        const job = pending
        pending = null
        frameRects = new Map()
        try {
          if (job !== null) job()
        } finally {
          frameRects = null
        }
      })
    }

    /** 交互后补几次落位（宿主在打开动画/二次测量里还会再写一次）。 */
    const scheduleRefresh = ()=> {
      schedule(refresh)
      for (const delay of MODEL_MENU_ANCHOR_SETTLE_MS) timers.push(window.setTimeout(() => schedule(refresh), delay))
      // 计时器只留最近一轮，避免长会话里越积越多。
      while (timers.length > MODEL_MENU_ANCHOR_SETTLE_MS.length * 2) {
        const stale = timers.shift()
        if (stale !== undefined) window.clearTimeout(stale)
      }
    }

    /** 只有"可能开关菜单"的交互才需要查询：命中触发器或菜单本身。 */
    const touchesMenu = (event)=> {
      const target = event.target
      if (!(target instanceof Element)) return false
      return target.closest(MODEL_MENU_ANCHOR_TRIGGER) !== null || target.closest(MODEL_MENU_ANCHOR_MENU) !== null
    }

    const onPointerDown = (event)=> {
      if (touchesMenu(event)) scheduleRefresh()
    }
    // 键盘/无障碍路径（聚焦触发器后按 Enter）与合成 click 也要覆盖。
    const onKeyDown = (event)=> {
      if (touchesMenu(event)) scheduleRefresh()
    }
    const onFocusIn = (event)=> {
      if (touchesMenu(event)) scheduleRefresh()
    }
    const onClick = (event)=> {
      if (touchesMenu(event)) scheduleRefresh()
    }
    // 视口变化只走"零查询"的重算路径。
    const onViewportChange = ()=> {
      schedule(follow)
    }

    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('click', onClick, true)
    window.addEventListener('resize', onViewportChange)
    document.addEventListener('scroll', onViewportChange, true)

innerCleanup = () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('click', onClick, true)
      window.removeEventListener('resize', onViewportChange)
      document.removeEventListener('scroll', onViewportChange, true)
      if (raf !== 0) window.cancelAnimationFrame(raf)
      pending = null
      frameRects = null
      for (const timer of timers) window.clearTimeout(timer)
      timers.length = 0
      // 还回我们改写的那行 inline left（只在值仍是我们写的时候，按第一次接管时的原值还原）。
      releasePlacement()
      active = null
      activeTrigger = null
      activeCard = null
    };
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
// model-menu-keyboard-guard.ts
// ---------------------------------------------------------------------------
/**
 * Mobile guard: opening the host's model / reasoning-level menu must not raise
 * the soft keyboard by itself (owner report 2026-10-07, screenshot: the menu
 * opens with 「搜索模型…」 focused and the keyboard covers the whole list).
 *
 * `dsh-client-ui-model-selection` renders a 模型 / 推理等级 menu; tapping 「模型」
 * drills into the model pane and a `useEffect` calls
 * `searchRef.current?.focus()` (`dsh-client-ui-model-selection/lib/client.js:29497`,
 * the same call also fires from the menu's ArrowDown handler at :33452). On a
 * phone that costs half the screen the moment the user asks for the model list.
 *
 * Why the METHOD shadow (the technique `shortcut-modal-keyboard-guard.ts` uses)
 * and why the capture-phase pointerdown: that focus runs in a PASSIVE effect
 * right after the pane commits, so any observer-based arming is a race — the
 * arming has to happen strictly earlier, and the pointerdown that will become
 * the drill tap is the last deterministic moment before it. A tap ON the field
 * still focuses it natively (only the JS method is replaced), so searching
 * stays one deliberate tap away.
 *
 * Cost (deliberately minimal): one capture listener, one `querySelector` per
 * tap plus one idle check ~2s after the last tap. NO MutationObserver — the
 * session streams text, so a subtree observer would run every frame (the same
 * reasoning as `model-menu-anchor.ts`, which documents the measured cost).
 *
 * DOM contract (verified against 0.2.0-rc.2):
 * - the portaled menu surface carries the primitives' `data-menu-material`
 *   marker (`dsh-client-ui-primitives` MenuSurface) and, for this menu, the
 *   hashed `_7KE1Ra_menu` class;
 * - the pane's search field is an `input[role="searchbox"]` with
 *   `aria-controls="<menuId>-models"`.
 * Re-audit both when the host or dsh-client-ui-model-selection upgrades.
 */
/** A host menu surface (primitive marker first, hashed class as the fallback). */
const MODEL_MENU_GUARD_HOST_MENU = '[class*="_7KE1Ra_menu"], [data-menu-material]:has([aria-controls$="-models"])'

/**
 * The field the drill-in focus must not reach on phones: the model pane's
 * search box. Scoped to the model menu container or `-models` aria-controls so
 * third-party MenuSurface searchboxes are never swallowed.
 */
const MODEL_MENU_GUARD_SEARCHBOX =
  '[class*="_7KE1Ra_menu"] input[role="searchbox"], [data-menu-material]:has([aria-controls$="-models"]) input[role="searchbox"], input[role="searchbox"][aria-controls$="-models"]'

/** How long the shadow stays armed after the last tap while no menu is up. */
const MODEL_MENU_GUARD_IDLE_DISARM_MS = 2_000

/**
 * Keep the model menu's search field from grabbing focus (and the soft
 * keyboard) by itself, on the mobile breakpoint only.
 * @param ctx - client root context.
 */
function installModelMenuKeyboardGuard(ctx){
  let innerCleanup = null;
  let disposed = false;
  const stopGate = installMobileEffect(ctx, 'dsh-web-mobile: model menu keyboard guard', () => {
    disposed = false;
    innerCleanup = null;
    let release= null
    let idleTimer = 0

    const arm = ()=> {
      if (release !== null) return
      release = shadowFocus((element) => element.matches(MODEL_MENU_GUARD_SEARCHBOX))
    }

    const disarm = ()=> {
      release?.()
      release = null
    }

    const onPointerDown = (event)=> {
      if (event?.isTrusted === false) return
      arm()
      window.clearTimeout(idleTimer)
      idleTimer = window.setTimeout(() => {
        if (document.querySelector(MODEL_MENU_GUARD_HOST_MENU) === null) disarm()
      }, MODEL_MENU_GUARD_IDLE_DISARM_MS)
    }

    document.addEventListener('pointerdown', onPointerDown, true)
innerCleanup = () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.clearTimeout(idleTimer)
      disarm()
    };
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
// shortcut-modal-keyboard-guard.ts
// ---------------------------------------------------------------------------
const SHORTCUT_AUTOFOCUS_FIELD = '[data-shortcut-modal="shortcuts"] [data-modal-autofocus]'

/** DSHA: suppress only the first automatic focus, retaining user search access. */
function installShortcutModalKeyboardGuard(ctx){
  let innerCleanup = null;
  let disposed = false;
  const stopGate = installMobileEffect(ctx, 'dsh-web-mobile: shortcut modal keyboard guard', () => {
    disposed = false;
    innerCleanup = null;
    const initialized = new WeakSet(document.querySelectorAll(SHORTCUT_AUTOFOCUS_FIELD))
    const pending = new WeakSet()
    const release = shadowFocus(element => {
      if (element.matches(SHORTCUT_AUTOFOCUS_FIELD)) {
        if (!initialized.has(element) && element.hasAttribute('data-dsh-automatic-focus')) {
          if (!pending.has(element)) {
            pending.add(element)
            Promise.resolve().then(() => initialized.add(element))
            const dialog = element.closest('[role="dialog"][aria-modal="true"]')
            if (dialog !== null && !dialog.contains(document.activeElement)) {
              dialog.focus({ preventScroll: true })
            }
          }
          return true
        }
        initialized.add(element)
      }
      return false
    })
innerCleanup = () => release();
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
// question-fullscreen.ts
// ---------------------------------------------------------------------------
// Question card fullscreen answer mode (owner report 2026-10-25, item 2).
//
// 症状：长问题 + 键盘弹起后，「打字时看不到自己打的字，收起键盘才看到」，内容
// 整体上下猛跳。owner 明确要一个**手动**「展开」按钮 = 全屏回答，不要自动全屏。
//
// 机制（推导与实测数字在 core/question-fullscreen.ts 的文件头）：
//  - 宿主 Mbwy4a_card 自带 `max-height: min(60vh, 520px)`，而这台 Android WebView
//    （adjustResize）上 vh 跟着软键盘一起缩（754 → 471），卡片的高度预算从 452
//    掉到 283；
//  - 卡片里唯一能滚的 Mbwy4a_body 把自定义回答框（body 的最后一块）滚出可视区，
//    浏览器只在聚焦那一刻替它滚过一次，卡片缩小时不会再滚。
// 所以本效果做两件事：
//  ① 往卡头 Mbwy4a_headerActions 注入插件自己的展开/收起按钮，点击在**插件 frame**
//    上切 `data-mobile-nav-question-full`；CSS 用
//    「--dsha-mobile-visible-vh - --mobile-nav-header-h - 实测 reserve」把卡片撑满
//    「顶栏底 → composer 顶」的可见带（styles/layout.css.ts 同一节）。
//  ② 把回答框重新滚回卡片 body 的可视区（focusin + 视口变化各一次）。这条**不依赖
//    全屏态**——不进全屏也要修「打字看不见」。可见区取 body 盒 ∩ 视觉视口：有的平台
//    不缩 layout 视口、只平移视觉视口，此时 body 盒底部仍在屏幕外，只按 body 盒算
//    会误判「已经可见」（2026-10-25 残余报障）。
//
// 注入路线（为什么注入卡头，而不是把控件绝对定位挂在 frame/card 上）：
// 宿主这一代的 Mbwy4a_headerActions 是普通 flex 行，卡头由 React 渲染，但 React 只
// 对自己的 host 子节点调用 insertBefore/removeChild，我们追加的按钮不在它的 fiber
// 树里、也不占它的 childNodes 参照位置，所以既不会被摘掉，也不会让宿主卸载时
// removeChild 失败（pitfalls §搬宿主 React 节点 说的是搬走**宿主节点**，方向相反）。
// 宿主整体重建卡头时我们的节点随之消失，由 reconciler 任务 `scopes:['*']` 的 ensure
// 幂等重挂——与 effects/the drawer settings task、effects/preview-fullscreen.ts 同一
// 形状。绝对定位方案被否决：多一层定位包含块、卡高变化要重算坐标、还要自己管 z 序，
// 收益只是少一次 appendChild。
//
// 与 issue #245 的紧凑态（`data-mobile-nav-composer-tight`）共存：
//  - 两个标记都挂在同一个 frame 上，互不读取、互不覆盖，可以同时为真；
//  - 那条把座位抬到 z-index 31（压过顶栏 30）并收起 dock 行，本条只改卡片高度；
//  - 本条用**可见带** `--dsha-mobile-visible-vh`（键盘会缩），不是弹层用的
//    `--dsh-web-mobile-vh`（键盘不缩）：全屏回答要跟着键盘让位，被键盘盖住的那块
//    绝不能算进可用高度。
//
// Fail-open：`--dsha-mobile-visible-vh` / `--mobile-nav-header-h` 任一读不到（宿主
// 换代、header-metrics 还没跑）⇒ 纯核返回 band 0 ⇒ 不武装标记，卡片保持宿主自己的
// `min(60vh, 520px)`。测量值只在变化时写回 DOM：`style` / `class` 都在全树 reconciler
// 的 attributeFilter 里，无条件写就是自激（同 header-metrics 的 publish）。

/** Frame marker: the card owns the whole answer band. */
const QUESTION_FULL_MARKER = 'data-mobile-nav-question-full'

/** Measured "everything under the card" height, consumed by the fullscreen CSS
 *  as the only number it does not derive from the two published variables. */
const QUESTION_RESERVE_VAR = '--dsha-mobile-question-reserve'

/** Our control; also the CSS anchor for its box and its icon swap. */
const QUESTION_BUTTON_MARKER = 'question-expand'

/** Ask-question card family (`QuestionComposer.module.css`, hash substring). */
const QUESTION_CARD_FRAME_SELECTOR = '[class*="Mbwy4a_frame"]'
const QUESTION_HEADER_ACTIONS_SELECTOR = '[class*="Mbwy4a_headerActions"]'
const QUESTION_CARD_BODY_SELECTOR = '[class*="Mbwy4a_body"]'
const QUESTION_ANSWER_FIELD_SELECTOR = '[class*="Mbwy4a_fieldInput"]'

/** The host composer seat (same anchor as composer-clearance.ts): the card's
 *  bottom edge has to be measured against the seat it sits in. */
const QUESTION_SEAT_SELECTOR = '[class*="_composerSeat"]'

/** Published viewport facts, written INLINE on <html> by viewport-meta.ts
 *  (`--dsha-mobile-visible-vh`) and header-metrics.ts (`--mobile-nav-header-h`).
 *  Read from the inline declaration on purpose: no style resolution, and the
 *  numbers are exactly the ones the stylesheet will use. */
const QUESTION_VISIBLE_VH_VAR = '--dsha-mobile-visible-vh'
const QUESTION_HEADER_H_VAR = '--mobile-nav-header-h'

/** Expand = corners out, collapse = corners in, same 16-grid / 1.5-stroke
 *  language as the host's own card icons (and as preview-fullscreen.ts). The
 *  two are swapped by CSS on the frame marker, so the JS never rewrites markup. */
const QUESTION_ICONS = [
  '<svg class="dsh-web-mobile-question-expand" viewBox="0 0 16 16" fill="none" aria-hidden="true">',
  '<path d="M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4v-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  '</svg>',
  '<svg class="dsh-web-mobile-question-collapse" viewBox="0 0 16 16" fill="none" aria-hidden="true">',
  '<path d="M2 6h4V2M14 6h-4V2M2 10h4v4M14 10h-4v4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  '</svg>',
].join('')

/** Inline custom-property read; NaN when the variable is absent. */
const questionReadVarPx = (name)=> {
  const raw = document.documentElement.style.getPropertyValue(name).trim()
  const value = Number.parseFloat(raw)
  return Number.isFinite(value) ? value : Number.NaN
}

/**
 * Fullscreen answer for the ask-question card: the injected expand/collapse
 * toggle, the measured band marker, and the answer field's way back into the
 * card body.
 *
 * Registered from index.tsx next to the other composer effects. Everything
 * lives inside one mobile effect so a width change tears the listeners and the
 * reconciler task down together (and re-arms them on the way back to a phone).
 *
 * @param ctx - client root context: locale dictionary for the button labels.
 */
function installQuestionFullscreen(ctx, reconciler, coordinator){
  let innerCleanup = null;
  let disposed = false;
  const t = composerMakeTranslator(MOBILE_EN_LOCALE)
  const stopGate = installMobileEffect(ctx, 'dsh-web-mobile: question fullscreen', () => {
    disposed = false;
    innerCleanup = null;
    /** The user's manual toggle. Set only by a tap, cleared when the card goes
     *  away — fullscreen must never re-arm itself (owner: 手动展开，不要自动全屏). */
    let requested = false
    /** Whether the frame currently carries the marker (= the button's state). */
    let armed = false
    /** Injected control; kept across host re-renders and re-attached by ensure. */
    let button= null
    /** The card frame we wrote the reserve variable on (cleared on dispose). */
    let published= null
    /** Last reserve text written; '' when nothing was written. */
    let reserveText = ''
    let frame = 0

    // 2026-11-03 性能：本任务 scopes:['*']，流式时每批变动都跑；原先每次都在整个 frame
    // 上做一次 [class*=] 子串查询，卡片不在时（绝大多数时间）就是一次全树扫。卡片只会
    // 出现在 composer 座位里，所以先缓存座位、只在座位子树里找；找到的卡片也缓存，
    // 仍连在座位里就直接复用。座位不在（老宿主 / 空态）时退回原来的整 frame 查询。
    let seatCache= null
    let cardCache= null
    const composerSeat = (host)=> {
      if (seatCache !== null && seatCache.isConnected && host.contains(seatCache)) return seatCache
      seatCache = host.querySelector(QUESTION_SEAT_SELECTOR)
      return seatCache
    }
    const cardFrame = ()=> {
      const host = getFrame()
      if (host === null) return null
      const seat = composerSeat(host)
      const scope = seat ?? host
      if (cardCache !== null && cardCache.isConnected && scope.contains(cardCache)) return cardCache
      cardCache = scope.querySelector(QUESTION_CARD_FRAME_SELECTOR)
      return cardCache
    }

    const label = ()=> t(armed ? 'questionCollapse' : 'questionExpand')

    /** Reflect the state on the button. Only on change: attribute writes wake
     *  the full-tree reconciler, this task included. */
    const syncButton = ()=> {
      if (button === null) return
      const text = label()
      if (button.getAttribute('aria-label') !== text) {
        button.setAttribute('aria-label', text)
        button.title = text
      }
      const expanded = armed ? 'true' : 'false'
      if (button.getAttribute('aria-expanded') !== expanded) {
        button.setAttribute('aria-expanded', expanded)
      }
    }

    /** Drop every trace of the feature and forget the user's intent. */
    const clear = ()=> {
      requested = false
      armed = false
      if (frame !== 0) {
        cancelAnimationFrame(frame)
        frame = 0
      }
      const host = getFrame()
      if (host !== null && host.hasAttribute(QUESTION_FULL_MARKER)) host.removeAttribute(QUESTION_FULL_MARKER)
      published?.style.removeProperty(QUESTION_RESERVE_VAR)
      published?.style.removeProperty(QUESTION_VISIBLE_VH_VAR)
      published = null
      reserveText = ''
      syncButton()
    }

    /** Scroll the answer field back inside the card body's visible box, but
     *  only while it holds focus (a scroll the user started must not be undone)
     *  and only when it actually left the box. Never focuses, never touches the
     *  host's draft state, never scrolls an ancestor (see
     *  core/question-fullscreen.ts on why not scrollIntoView).
     *
     *  The visual viewport is handed to the pure core as the clipping rectangle
     *  (2026-10-25 residual report): a platform that pans the visual viewport
     *  instead of resizing the layout viewport leaves the body box below the
     *  band the user can see, so "inside bodyBottom" is not "on screen". On
     *  `adjustResize` engines `offsetTop` is 0 and the intersection is a no-op. */
    const readKeepAnswer = (snap)=> {
      // Read the focus owner first and only then walk up: on the keyboard's
      // resize storm this runs once per frame, and probing for the card with two
      // document queries would pay that cost even when no answer field is
      // focused (i.e. every keyboard episode that is not about this card).
      const active = document.activeElement
      if (!(active instanceof HTMLElement) || !active.matches(QUESTION_ANSWER_FIELD_SELECTOR)) return null
      // 2026-11-03：手机档滚动区从 body 换成了整张卡（layout.css.ts question-card-single-scroll），
      // 所以滚卡片；卡片不滚（老样式 / 最小化）时仍退回 body。底部钉住的按钮行要从
      // 可视底边里扣掉，否则回答框会停在按钮后面。
      const cardEl = active.closest('[class*="Mbwy4a_card"]')
      const bodyEl = active.closest(QUESTION_CARD_BODY_SELECTOR)
      const body = cardEl !== null && cardEl.scrollHeight > cardEl.clientHeight + 1 ? cardEl : bodyEl
      if (body === null) return null
      const pinned = body === cardEl ? cardEl.querySelector(':scope > [class*="Mbwy4a_footer"]') : null
      const field = active
      const fieldRect = field.getBoundingClientRect()
      const box = body.getBoundingClientRect()
      const pinnedTop = pinned?.getBoundingClientRect().top ?? Number.NaN
      const bodyRect = { top: box.top, bottom: Number.isFinite(pinnedTop) ? Math.min(box.bottom, pinnedTop) : box.bottom }
      const visual = snap ? snap.vv : window.visualViewport
      const visibleTop = visual?.offsetTop ?? Number.NaN
      const visibleBottom = visual === null || visual === undefined ? Number.NaN : visual.offsetTop + visual.height
      const next = answerFieldScrollTop({
        fieldTop: fieldRect.top,
        fieldBottom: fieldRect.bottom,
        bodyTop: bodyRect.top,
        bodyBottom: bodyRect.bottom,
        scrollTop: body.scrollTop,
        scrollHeight: body.scrollHeight,
        clientHeight: body.clientHeight,
        visibleTop,
        visibleBottom,
      })
      if (Math.abs(next - body.scrollTop) < 1) return null
      return { body, next }
    }

    const writeKeepAnswer = (plan)=> {
      if (plan !== null) plan.body.scrollTop = plan.next
    }

    const readMeasure = ()=> {
      const host = getFrame()
      const card = cardFrame()
      if (host === null || card === null) return { clear: true }
      const seat = host.querySelector(QUESTION_SEAT_SELECTOR)
      const cardRect = card.getBoundingClientRect()
      const seatRect = seat?.getBoundingClientRect() ?? null
      const style = getComputedStyle(card)
      const visible = questionReadVarPx(QUESTION_VISIBLE_VH_VAR)
      const band = questionBandPx({
        visibleHeight: visible,
        headerHeight: questionReadVarPx(QUESTION_HEADER_H_VAR),
        frameBottom: cardRect.bottom,
        seatBottom: seatRect === null ? Number.NaN : seatRect.bottom,
        framePadding:
          Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom),
      })
      const next = nextQuestionFull(armed, requested, band.bandPx, hostCardHeightPx(visible))
      return {
        clear: false,
        host,
        card,
        visible,
        next,
        nextReserve: `${Math.round(band.reservePx)}px`,
      }
    }

    const writeMeasure = (plan)=> {
      if (!plan || plan.clear) {
        clear()
        return
      }
      const { host, card, visible, next, nextReserve } = plan
      if (published !== card) {
        published?.style.removeProperty(QUESTION_RESERVE_VAR)
        published?.style.removeProperty(QUESTION_VISIBLE_VH_VAR)
        published = card
        reserveText = ''
      }
      // This card frame is the direct consumer that defines the band; the
      // registered property does not inherit from <html>, so write it here
      // before arming the fullscreen marker. A missing root value also clears
      // any stale inline value (fail-open: the CSS band becomes invalid).
      if (Number.isFinite(visible)) {
        const visibleCss = `${visible}px`
        if (card.style.getPropertyValue(QUESTION_VISIBLE_VH_VAR) !== visibleCss) {
          card.style.setProperty(QUESTION_VISIBLE_VH_VAR, visibleCss)
        }
      } else if (card.style.getPropertyValue(QUESTION_VISIBLE_VH_VAR) !== '') {
        card.style.removeProperty(QUESTION_VISIBLE_VH_VAR)
      }
      if (reserveText !== nextReserve) {
        reserveText = nextReserve
        card.style.setProperty(QUESTION_RESERVE_VAR, nextReserve)
      }
      if (next !== host.hasAttribute(QUESTION_FULL_MARKER)) {
        if (next) host.setAttribute(QUESTION_FULL_MARKER, '')
        else host.removeAttribute(QUESTION_FULL_MARKER)
      }
      armed = next
      syncButton()
      // A band that cannot be measured must not keep the intent alive: the next
      // successful measurement would otherwise expand the card on its own.
      if (!armed) requested = false
    }

    /** Measure the band, publish the reserve and the marker (synchronous for tap). */
    const measure = ()=> {
      frame = 0
      writeMeasure(readMeasure())
    }

    let stopCoordinator = null
    let schedule
    if (coordinator && typeof coordinator.register === 'function') {
      const participant = {
        events: ['resize', 'orientationchange', 'vv-resize'],
        read: (snap) => ({
          answer: readKeepAnswer(snap),
          band: requested ? readMeasure() : null,
        }),
        write: (plan) => {
          if (!plan) return
          writeKeepAnswer(plan.answer)
          if (plan.band !== null) writeMeasure(plan.band)
        },
      }
      stopCoordinator = coordinator.register(participant)
      schedule = () => { coordinator.schedule(participant) }
    } else {
      schedule = () => {
        if (frame !== 0) return
        frame = requestAnimationFrame(() => {
          frame = 0
          const answer = readKeepAnswer(null)
          const band = requested ? readMeasure() : null
          writeKeepAnswer(answer)
          if (band !== null) writeMeasure(band)
        })
      }
    }

    const onClick = ()=> {
      // Toggle the state that is actually on screen, not the intent: an
      // unmeasurable band leaves the marker off, so a second tap must try to
      // arm again instead of "collapsing" a card that never expanded.
      requested = !armed
      if (frame !== 0) {
        cancelAnimationFrame(frame)
        frame = 0
      }
      measure()
      if (!armed) requested = false
    }

    /** Idempotent injection into the card's action row. Inserted just before
     *  the host's last action (the close/cancel button) so the two sizing
     *  controls sit together and the destructive one keeps the far edge; the
     *  row's existing 12px gap then gives this control the same 32px touch
     *  target as the host pair (4px expansion lives in the stylesheet). */
    const ensureButton = (card)=> {
      const actions = card.querySelector(QUESTION_HEADER_ACTIONS_SELECTOR)
      if (actions === null) return
      if (button === null) {
        const element = document.createElement('button')
        element.type = 'button'
        element.dataset.mobileNav = QUESTION_BUTTON_MARKER
        element.innerHTML = QUESTION_ICONS
        element.addEventListener('click', onClick)
        button = element
      }
      // Parent identity only: re-inserting on every flush would be a mutation
      // loop, and the row's order is stable enough for a position check to be
      // noise.
      if (button.parentElement !== actions) {
        actions.insertBefore(button, actions.lastElementChild)
      }
      syncButton()
    }

    const task= {
      name: 'question-fullscreen',
      scopes: ['*'],
      ensure: () => {
        const card = cardFrame()
        if (card === null) {
          clear()
          return
        }
        // Fullscreen only makes sense while the card has an answer area: the
        // host drops Mbwy4a_body when the card is minimized, and the review
        // panel (PlanReviewPanel) never renders one — both keep the header row,
        // so injecting there would offer a toggle with nothing to expand.
        if (card.querySelector(QUESTION_CARD_BODY_SELECTOR) === null) {
          button?.remove()
          clear()
          return
        }
        ensureButton(card)
        // Geometry is not read here: this task wakes on every mutation batch
        // (streaming included), and a rect read per batch is exactly the cost
        // header-metrics.ts removed. One coalesced frame is enough.
        if (requested) schedule()
      },
      dispose: () => {
        clear()
        if (button !== null) {
          button.removeEventListener('click', onClick)
          button.remove()
          button = null
        }
      },
    }

    // No module-level singleton: the caller-owned reconciler registers the task.
    const removeTask = reconciler && typeof reconciler.register === 'function' ? reconciler.register(task) : function () {}

    // Every episode that relayouts the band without a DOM mutation: the IME
    // animation, the rotation, the keyboard-less restore, and the card mounting
    // under an already-shrunk band. visualViewport.resize is the per-frame IME
    // signal; `scroll` is deliberately absent — panning the visual viewport
    // does not change the card body's own scroll geometry, and listening to it
    // would fight a drag inside the card.
    if (stopCoordinator === null) {
      window.addEventListener('resize', schedule)
      window.addEventListener('orientationchange', schedule)
      window.visualViewport?.addEventListener('resize', schedule)
    }
    // 可见带变量是在键盘停稳后才发布的（viewport-meta），晚于最后一次 resize：
    // 发布那一刻再量一次，否则 reserve 停在发布前的旧几何上。
    document.addEventListener(VISIBLE_BAND_EVENT, schedule)
    document.addEventListener('focusin', schedule, true)
    document.addEventListener('focusout', schedule, true)
    schedule()

innerCleanup = () => {
      if (stopCoordinator !== null) {
        stopCoordinator()
        stopCoordinator = null
      } else {
        window.removeEventListener('resize', schedule)
        window.removeEventListener('orientationchange', schedule)
        window.visualViewport?.removeEventListener('resize', schedule)
      }
      document.removeEventListener(VISIBLE_BAND_EVENT, schedule)
      document.removeEventListener('focusin', schedule, true)
      document.removeEventListener('focusout', schedule, true)
      removeTask()
    };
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
