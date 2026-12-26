/**
 * General Configs feature: one-click to-do list reminder in the conversation
 * header. Bundled as a part of `general-configs` by `scripts/build.mjs`.
 *
 * The click goes through the public Session face, the same call the composer
 * ends in: the Session keeps its own model and reasoning, a subagent Session
 * routes to that subagent, and the composer draft is never touched.
 */
function createGeneralTodoReminder(React) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  const SECTION = "conversationHeader";
  const MESSAGE_KEY = "todoReminderMessage";
  const DEFAULT_MESSAGE = "Mantenha a to-do list aberta e atualizada até o fim.";
  // The saved text goes out exactly as written; a blank one cannot be sent.
  const messageOf = (preferences) => {
    const saved = preferences.get(SECTION, MESSAGE_KEY);
    return typeof saved === "string" && saved.trim() !== "" ? saved : DEFAULT_MESSAGE;
  };
  // Also the double-click guard: the button accepts the next click after this.
  const FEEDBACK_MS = 1500;

  // The header offers no centered seat, so the button registers as a utility
  // and leaves the flow: centered in the column, level with the first tab's
  // label wherever the current layout puts it. The fixed `top` is only for
  // browsers without anchor positioning (10px inset + 30px title row + 10px
  // margin + half a line). Container widths are the title row's: below 640px
  // only the icon fits beside the tabs. Below 450px a mouse layout has no room
  // for that either and the icon returns to the utilities; touch screens that
  // narrow show fewer tabs, which leaves the center free.
  const CSS = `
header:has(.spig-todo-reminder) [data-conversation-tabs]>:first-child>span{anchor-name:--spig-todo-reminder}
.spig-todo-reminder{position:absolute;top:58px;left:50%;z-index:2;transform:translate(-50%,-50%);box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:24px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:16px;white-space:nowrap;cursor:pointer}
@supports (top:anchor(--a center)){.spig-todo-reminder{top:anchor(--spig-todo-reminder center,58px)}}
.spig-todo-reminder:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.spig-todo-reminder[aria-disabled="true"]{cursor:default}
.spig-todo-reminder[data-state="error"]{color:var(--dsw-alias-state-error-primary,#e5484d)}
.spig-todo-reminder svg{flex:none}
@container (max-width:640px){
.spig-todo-reminder{width:36px;padding:0}
.spig-todo-reminder span{display:none}
}
@media not (pointer:coarse){@container (max-width:450px){
.spig-todo-reminder{position:static;transform:none;flex:none;width:28px;height:28px;border:0;background:transparent}
}}
@media (pointer:coarse){.spig-todo-reminder::after{content:"";position:absolute;inset:-8px -4px}}`;

  const ICONS = {
    idle: "M3 5.5l1.5 1.5L7 4M3 12l1.5 1.5L7 10.5M3 18.5L4.5 20 7 17M11 6h10M11 12.5h10M11 19h10",
    sent: "M5 12.5l4.5 4.5L19 7.5",
    error: "M12 6v8M12 18v.01",
  };

  // Steer only reaches a running agent; an idle one takes an ordinary message.
  // Same rule as the composer.
  async function sendReminder(sessions, sessionId, message) {
    const session = sessions?.binding(sessionId)?.session;
    if (!session) throw new Error("session is not open");
    const mode = session.getSnapshot().running ? "steer" : "queue";
    const result = await session.prompt([{ type: "text", text: message }], mode);
    if (!result?.ok) throw new Error(result?.error?.message ?? "prompt rejected");
  }

  function TodoReminderButton({ sessionId, useSession, send, preferences, t }) {
    // One-shot subagents take no further messages.
    const available = useSession(session => !session.removed
      && (session.subagent === null || session.subagent.address.mode === "continuable"));
    const [feedback, setFeedback] = useState(null);
    const locked = useRef(new Set());
    const timers = useRef(new Set());
    const [message, setMessage] = useState(messageOf(preferences));
    useEffect(() => {
      const sync = () => setMessage(messageOf(preferences));
      sync();
      return preferences.subscribe(sync);
    }, [preferences]);
    useEffect(() => () => { for (const timer of timers.current) clearTimeout(timer); }, []);
    if (!available) return null;

    const state = feedback?.sessionId === sessionId ? feedback.state : "idle";
    const click = async () => {
      if (locked.current.has(sessionId)) return;
      locked.current.add(sessionId);
      setFeedback({ sessionId, state: "sending" });
      let outcome = "sent";
      try { await send(sessionId); } catch { outcome = "error"; }
      setFeedback({ sessionId, state: outcome });
      const timer = setTimeout(() => {
        timers.current.delete(timer);
        locked.current.delete(sessionId);
        setFeedback(current => current?.sessionId === sessionId ? null : current);
      }, FEEDBACK_MS);
      timers.current.add(timer);
    };
    const label = t(`todoReminder_${state}`);
    return h(React.Fragment, null, h("style", null, CSS), h("button", {
      type: "button",
      className: "spig-todo-reminder",
      "data-spig-todo-reminder": "",
      "data-state": state,
      title: t("todoReminderHint", { message }),
      "aria-label": state === "idle" ? t("todoReminderHint", { message }) : label,
      "aria-disabled": state !== "idle",
      onClick: click,
    },
      h("svg", { width: 14, height: 14, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
        h("path", { d: ICONS[state] ?? ICONS.idle })),
      h("span", { role: "status" }, label)));
  }

  function MessageEditor({ preferences, saving, t }) {
    // Null while there is nothing unsaved, so a value loaded later shows up.
    const [draft, setDraft] = useState(null);
    const current = messageOf(preferences);
    const text = draft ?? current;
    const save = async (value) => {
      if (await preferences.set(SECTION, MESSAGE_KEY, value)) setDraft(null);
    };
    const button = (label, disabled, onClick) => h("button", {
      type: "button", disabled, onClick,
      style: { minHeight: "32px", padding: "0 12px", border: ".5px solid var(--dsw-alias-border-l2)", borderRadius: "6px", background: "transparent", color: "inherit", font: "inherit", fontSize: "12px", cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.5 : 1 },
    }, label);
    return h("div", { style: { display: "flex", flexDirection: "column", gap: "8px", minWidth: 0 } },
      h("label", { style: { display: "flex", flexDirection: "column", gap: "6px", fontSize: "12px" } },
        t("todoReminderMessageLabel"),
        h("textarea", {
          value: text, rows: 3, disabled: saving,
          onChange: (event) => setDraft(event.target.value),
          style: { boxSizing: "border-box", width: "100%", minWidth: 0, padding: "8px 10px", border: ".5px solid var(--dsw-alias-border-l2)", borderRadius: "6px", background: "var(--dsw-alias-bg-layer-1, transparent)", color: "var(--dsw-alias-label-primary)", font: "inherit", fontSize: "13px", lineHeight: "20px", resize: "vertical" },
        })),
      h("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px" } },
        button(t("todoReminderMessageSave"), saving || text === current || text.trim() === "", () => save(text)),
        button(t("todoReminderMessageReset"), saving || text === DEFAULT_MESSAGE, () => current === DEFAULT_MESSAGE ? setDraft(null) : save(""))));
  }

  return {
    id: "todo-reminder",
    section: SECTION,
    key: "todoReminder",
    inject: ["slots", "sessions"],
    Options: MessageEditor,
    locales: {
      en: {
        todoReminderTitle: "To-do list reminder button",
        todoReminderNote: "Shows a button at the top of the conversation that sends the message below to the open session or subagent. A working agent receives it at its next step, without being interrupted.",
        todoReminderHint: "Send: “{message}”",
        todoReminderMessageLabel: "Message sent by the button",
        todoReminderMessageSave: "Save",
        todoReminderMessageReset: "Restore default",
        todoReminder_idle: "To-do list",
        todoReminder_sending: "Sending…",
        todoReminder_sent: "Sent",
        todoReminder_error: "Not sent",
      },
      "pt-BR": {
        todoReminderTitle: "Botão de lembrete da to-do list",
        todoReminderNote: "Mostra um botão no topo da conversa que envia a mensagem abaixo para a sessão ou o subagente aberto. Se o agente estiver trabalhando, a mensagem entra no próximo passo, sem interrompê-lo.",
        todoReminderHint: "Enviar: “{message}”",
        todoReminderMessageLabel: "Mensagem enviada pelo botão",
        todoReminderMessageSave: "Salvar",
        todoReminderMessageReset: "Restaurar padrão",
        todoReminder_idle: "To-do list",
        todoReminder_sending: "Enviando…",
        todoReminder_sent: "Enviado",
        todoReminder_error: "Não enviado",
      },
    },
    mount(ctx, t, preferences) {
      ctx.slots.inject("conversation.session.header.utilities", () => ctx.slots.register({
        name: "conversation.session.header.utilities",
        id: "spig-todo-reminder",
        order: 40,
        inject: () => ({ t, preferences, send: sessionId => sendReminder(ctx.get("sessions"), sessionId, messageOf(preferences)) }),
      }, TodoReminderButton));
    },
  };
}
