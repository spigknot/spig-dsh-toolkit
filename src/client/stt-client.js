/**
 * Spig DSH Toolkit — Spig STT client component.
 * Bundled into `lib/client.js` by `scripts/build.mjs` after its `stt/` parts.
 *
 * Contributes the composer microphone (`conversation.input.left`, right after
 * the paperclip) and the "Spig STT" tab. Everything heard here comes from the
 * device showing this page and goes straight from it to the provider (through the host for local Nemotron).
 */
function createSttClient(require) {
  const React = require("react");
  const h = React.createElement;
  const { useState, useEffect, useLayoutEffect, useRef, useCallback } = React;

  const NS = "settings.spigStt";
  const LOCALES = {
    en: {
      start: "Dictate",
      connecting: "Connecting… (click to cancel)",
      recording: "Stop dictation",
      reconnecting: "Reconnecting… (click to stop)",
      finishing: "Finishing transcription…",
      title: "Spig STT",
      subtitle: "Dictate into the composer. The microphone is always the one on the device you are using, and its audio goes straight from that device to the provider (through the DSH host for Nemotron).",
      activeTitle: "Transcription",
      provider: "Provider",
      noProvider: "Save an API key below to choose a provider.",
      language: "Language",
      pt: "Portuguese",
      en: "English",
      es: "Spanish",
      multi: "Automatic / multilingual",
      serverTitle: "Local server",
      serverNote: "Drafts appear while you speak; every 30 seconds, and when you stop, the refined text replaces them. Leave the address blank to hide this provider.",
      serverAddress: "Nemotron server address",
      keysTitle: "API keys",
      keysNote: "Keys are stored on the DSH host. Only providers with a key can be selected.",
      directKey: "This provider has no temporary tokens: the key itself is sent to the device that is dictating.",
      placeholder: "Paste the API key",
      saved: "Saved",
      savedMasked: "Saved: {masked}",
      save: "Save",
      remove: "Remove",
      keyFor: "{provider} API key",
      saveFor: "Save {provider} key",
      removeFor: "Remove {provider} key",
      loading: "Loading…",
      retry: "Try again",
      errInsecure: "The browser only allows the microphone over HTTPS or on localhost. Open DSH through an HTTPS address on this device.",
      errPermission: "Microphone access was denied. Allow it for this site in the browser settings.",
      errNoDevice: "No microphone was found on this device.",
      errUnavailable: "This browser could not open the microphone.",
      errInterrupted: "The microphone was disconnected.",
      errConnection: "The provider refused or dropped the connection. Check the API key, plan and network.",
      errLost: "The connection to the provider was lost.",
      errProvider: "The provider reported an error",
      errNoProvider: "No API key saved. Add one in Settings → Spig Toolkit → Spig STT.",
      errKeyRejected: "The provider rejected the API key. Check it in Settings → Spig Toolkit → Spig STT.",
      errUnreachable: "The DSH host could not reach the provider.",
      errAddress: "Invalid address. Use something like http://servidor:8100.",
      errOther: "Spig STT failed",
    },
    "pt-BR": {
      start: "Ditar",
      connecting: "Conectando… (clique para cancelar)",
      recording: "Parar ditado",
      reconnecting: "Reconectando… (clique para parar)",
      finishing: "Finalizando transcrição…",
      title: "Spig STT",
      subtitle: "Dite direto na caixa de texto. O microfone é sempre o do aparelho que você está usando, e o áudio vai direto dele para o provedor (no Nemotron, passa pelo host do DSH).",
      activeTitle: "Transcrição",
      provider: "Provedor",
      noProvider: "Salve uma API key abaixo para escolher um provedor.",
      language: "Idioma",
      pt: "Português",
      en: "Inglês",
      es: "Espanhol",
      multi: "Automático / multilíngue",
      serverTitle: "Servidor local",
      serverNote: "Os rascunhos aparecem enquanto você fala; a cada 30 segundos, e ao parar, o texto refinado os substitui. Deixe o endereço vazio para esconder este provedor.",
      serverAddress: "Endereço do servidor Nemotron",
      keysTitle: "API keys",
      keysNote: "As chaves ficam guardadas no host do DSH. Só provedores com chave podem ser selecionados.",
      directKey: "Este provedor não tem token temporário: a própria chave é enviada ao aparelho que está ditando.",
      placeholder: "Cole a API key",
      saved: "Salva",
      savedMasked: "Salva: {masked}",
      save: "Salvar",
      remove: "Remover",
      keyFor: "API key de {provider}",
      saveFor: "Salvar chave de {provider}",
      removeFor: "Remover chave de {provider}",
      loading: "Carregando…",
      retry: "Tentar de novo",
      errInsecure: "O navegador só libera o microfone em HTTPS ou localhost. Abra o DSH por um endereço HTTPS neste aparelho.",
      errPermission: "O acesso ao microfone foi negado. Libere-o para este site nas configurações do navegador.",
      errNoDevice: "Nenhum microfone foi encontrado neste aparelho.",
      errUnavailable: "Este navegador não conseguiu abrir o microfone.",
      errInterrupted: "O microfone foi desconectado.",
      errConnection: "O provedor recusou ou derrubou a conexão. Confira a API key, o plano e a rede.",
      errLost: "A conexão com o provedor foi perdida.",
      errProvider: "O provedor informou um erro",
      errNoProvider: "Nenhuma API key salva. Adicione uma em Configurações → Spig Toolkit → Spig STT.",
      errKeyRejected: "O provedor recusou a API key. Confira em Configurações → Spig Toolkit → Spig STT.",
      errUnreachable: "O host do DSH não conseguiu acessar o provedor.",
      errAddress: "Endereço inválido. Use algo como http://servidor:8100.",
      errOther: "Falha no Spig STT",
    },
  };

  // DSH ships Portuguese as `pt`; language packs may add `pt-BR`.
  LOCALES.pt = LOCALES["pt-BR"];

  const ERROR_KEYS = {
    insecure: "errInsecure", permission: "errPermission", "no-device": "errNoDevice", unavailable: "errUnavailable",
    interrupted: "errInterrupted", connection: "errConnection", lost: "errLost",
    "stt/no-provider": "errNoProvider", "stt/no-key": "errNoProvider", "stt/key-rejected": "errKeyRejected", "stt/unreachable": "errUnreachable",
    "stt/bad-address": "errAddress",
  };
  const describeError = (error, t) => {
    const known = ERROR_KEYS[error?.code];
    // Provider close reasons are useful and carry no credentials.
    if (known) return error.code === "connection" && error.message ? `${t(known)} (${error.message})` : t(known);
    return `${t(error?.code === "provider" ? "errProvider" : "errOther")}${error?.message ? `: ${error.message}` : ""}`;
  };

  // The key itself reaches the browser only for these (see providers.js on the host).
  const DIRECT_KEY = new Set(["muse", "gemini"]);

  const CSS = `
[data-spig-stt-mic]{position:relative;display:grid;place-items:center;flex:none;width:28px;height:28px;padding:0;border:0;border-radius:999px;corner-shape:round;background:transparent;color:var(--dsw-alias-label-secondary,inherit);cursor:pointer}
[data-spig-stt-mic]:disabled{opacity:.5;cursor:default}
@media (hover:hover){[data-spig-stt-mic]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}
@media (pointer:coarse){[data-spig-stt-mic]::after{content:"";position:absolute;inset:-7px -4px}}
[data-spig-stt-mic="recording"]{background:var(--dsw-alias-state-error-primary,#e5484d);color:#fff;animation:spig-stt-pulse 1.4s ease-in-out infinite}
@media (hover:hover){[data-spig-stt-mic="recording"]:hover:not(:disabled){background:var(--dsw-alias-state-error-primary,#e5484d)}}
[data-spig-stt-mic="connecting"]::before,[data-spig-stt-mic="reconnecting"]::before,[data-spig-stt-mic="finishing"]::before{content:"";position:absolute;inset:1px;border:2px solid var(--dsw-alias-state-business-primary,#3964fe);border-right-color:transparent;border-radius:50%;animation:spig-stt-spin .8s linear infinite}
@keyframes spig-stt-pulse{50%{box-shadow:0 0 0 5px color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 25%,transparent)}}
@keyframes spig-stt-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){[data-spig-stt-mic],[data-spig-stt-mic]::before{animation-duration:3s!important}}
[data-spig-stt-error]{position:fixed;z-index:2147483000;box-sizing:border-box;width:max-content;max-width:min(320px,calc(100vw - 24px));padding:8px 12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-3,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:var(--dsw-elevation-soft,0 4px 16px rgba(0,0,0,.2));font-size:12px;line-height:18px;overflow-wrap:anywhere;cursor:pointer}
.spig-stt-page{display:flex;flex-direction:column;gap:16px;max-width:760px;min-width:0;font-size:13px}
.spig-stt-page h3{margin:0;font-size:14px;font-weight:600}
.spig-stt-page p{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.spig-stt-card{display:flex;flex-direction:column;gap:12px;padding:14px 16px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;min-width:0}
.spig-stt-fields{display:flex;flex-wrap:wrap;gap:12px}
.spig-stt-fields label{display:flex;flex-direction:column;gap:4px;flex:1 1 200px;min-width:0;font-size:12px}
.spig-stt-page select,.spig-stt-page input{box-sizing:border-box;width:100%;min-width:0;min-height:32px;padding:5px 10px;border:.5px solid var(--dsw-alias-border-l3,var(--dsw-alias-border-l2));border-radius:6px;background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;font:inherit;font-size:13px}
@media (pointer:coarse){.spig-stt-page select,.spig-stt-page input{font-size:16px;min-height:40px}}
.spig-stt-key{display:flex;flex-direction:column;gap:6px;min-width:0}
.spig-stt-key-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px}
.spig-stt-key-head span{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.spig-stt-key-row{display:flex;gap:8px;min-width:0}
.spig-stt-page button{flex:none;min-height:32px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l3,var(--dsw-alias-border-l2));border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}
.spig-stt-page button:disabled{opacity:.5;cursor:default}
.spig-stt-page [role="alert"]{color:var(--dsw-alias-state-error-primary,#e5484d);font-size:12px}`;

  function createApi(connection) {
    const call = async (endpoint, payload = {}) => {
      const result = await connection.rpc.call("/api", `spig-stt.${endpoint}`, payload);
      if (!result?.ok) throw sttError(result?.error?.code ?? "error", result?.error?.message ?? "");
      return result.value;
    };
    return {
      get: () => call("get"),
      setKey: (provider, key) => call("setKey", { provider, key }),
      update: (patch) => call("update", patch),
      ticket: (provider) => call("ticket", provider ? { provider } : {}),
    };
  }

  function MicIcon() {
    return h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
      h("rect", { x: 9, y: 3, width: 6, height: 11, rx: 3 }),
      h("path", { d: "M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3M9 21h6" }));
  }

  function ErrorBubble({ anchor, text }) {
    const rect = anchor.getBoundingClientRect();
    const bubble = h("div", {
      role: "alert", "data-spig-stt-error": "",
      style: { left: `${Math.max(12, Math.min(rect.left, window.innerWidth - 332))}px`, bottom: `${window.innerHeight - rect.top + 8}px` },
    }, text);
    // The docked composer contains fixed children, so the bubble leaves it.
    return require("react-dom").createPortal(bubble, document.body);
  }

  const FROZEN = new Set(["adjudicating", "submitting", "sending"]);

  function MicButton({ sessionId, inputActions, useInput, api, sessions, t }) {
    const input = useInput((value) => value);
    const latest = useRef(input);
    latest.current = input;
    const [state, setState] = useState("idle");
    const [error, setError] = useState(null);
    const button = useRef(null);
    const active = useRef(null);
    const frozen = FROZEN.has(input.phase);

    const abort = useCallback(() => {
      const current = active.current;
      if (!current) return;
      active.current = null;
      current.draft.dispose();
      current.session.abort();
      setState("idle");
    }, []);

    // Sending freezes the draft and then clears it: late words must not leak
    // into the next message. Leaving the session ends its dictation too.
    useLayoutEffect(() => { if (frozen) abort(); }, [frozen, abort]);
    useEffect(() => {
      const hidden = () => { if (document.hidden) void active.current?.session.stop(); };
      document.addEventListener("visibilitychange", hidden);
      return () => { document.removeEventListener("visibilitychange", hidden); abort(); };
    }, [sessionId, abort]);
    useEffect(() => {
      if (error === null) return undefined;
      // The bubble floats above everything: the next press anywhere closes it.
      const dismiss = () => setError(null);
      const timer = setTimeout(dismiss, 10_000);
      document.addEventListener("pointerdown", dismiss, true);
      return () => { clearTimeout(timer); document.removeEventListener("pointerdown", dismiss, true); };
    }, [error]);

    const start = () => {
      setError(null);
      const draft = createSttDraft(inputActions, () => latest.current);
      const run = {
        draft,
        session: createSttSession({
          capture: createSttCapture(),
          getTicket: api.ticket,
          onText: draft.update,
          onState: (next) => { if (active.current === run) setState(next); },
          onEnd: (failure) => {
            sessions.delete(run);
            if (active.current !== run) return;
            active.current = null;
            setState("idle");
            if (failure) setError(describeError(failure, t));
          },
        }),
      };
      active.current = run;
      sessions.add(run);
      run.session.start();
    };
    const click = () => {
      const session = active.current?.session;
      if (!session) start();
      else if (state === "connecting") abort();
      else void session.stop();
    };

    const label = t(state === "idle" ? "start" : state);
    return h(React.Fragment, null,
      h("button", {
        ref: button, type: "button", "data-spig-stt-mic": state, title: label, "aria-label": label,
        "aria-pressed": state !== "idle", disabled: frozen || state === "finishing",
        // Keep the composer caret (and the phone keyboard) where it is.
        onMouseDown: (event) => event.preventDefault(),
        onClick: click,
      }, h(MicIcon)),
      error !== null && button.current && h(ErrorBubble, { anchor: button.current, text: error }));
  }

  function KeyField({ provider, busy, onSave, t }) {
    const [value, setValue] = useState("");
    const names = { provider: provider.label };
    const save = async (event) => {
      event.preventDefault();
      if (value.trim() && await onSave(provider.id, value)) setValue("");
    };
    return h("form", { className: "spig-stt-key", onSubmit: save, "data-spig-stt-key": provider.id },
      h("div", { className: "spig-stt-key-head" }, h("strong", null, provider.label), h("span", null, provider.model)),
      h("div", { className: "spig-stt-key-row" },
        h("input", {
          type: "password", value, autoComplete: "off", spellCheck: false, disabled: busy || !provider.writable,
          "aria-label": t("keyFor", names),
          placeholder: provider.configured ? (provider.masked ? t("savedMasked", { masked: provider.masked }) : t("saved")) : t("placeholder"),
          onChange: (event) => setValue(event.target.value),
        }),
        h("button", { type: "submit", disabled: busy || !value.trim(), "aria-label": t("saveFor", names) }, t("save")),
        provider.configured && provider.writable && h("button", {
          type: "button", disabled: busy, "aria-label": t("removeFor", names), onClick: () => onSave(provider.id, ""),
        }, t("remove"))),
      DIRECT_KEY.has(provider.id) && h("p", null, t("directKey")));
  }

  function ServerField({ provider, busy, onSave, t }) {
    const [value, setValue] = useState(provider.address);
    useEffect(() => setValue(provider.address), [provider.address]);
    return h("form", { className: "spig-stt-key", "data-spig-stt-server": "", onSubmit: (event) => { event.preventDefault(); void onSave(value); } },
      h("div", { className: "spig-stt-key-row" },
        h("input", {
          type: "text", inputMode: "url", value, autoComplete: "off", autoCapitalize: "off", spellCheck: false, disabled: busy,
          "aria-label": t("serverAddress"), placeholder: "http://servidor:8100", onChange: (event) => setValue(event.target.value),
        }),
        h("button", { type: "submit", disabled: busy || value.trim() === provider.address }, t("save"))));
  }

  function SttSettingsPage({ api, t }) {
    const [data, setData] = useState(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const mounted = useRef(true);
    const run = useCallback(async (operation) => {
      setBusy(true);
      setError(null);
      try {
        const next = await operation();
        if (mounted.current) setData(next);
        return true;
      } catch (failure) {
        if (mounted.current) setError(describeError(failure, t));
        return false;
      } finally {
        if (mounted.current) setBusy(false);
      }
    }, [t]);
    useEffect(() => {
      mounted.current = true;
      void run(api.get);
      return () => { mounted.current = false; };
    }, [api, run]);

    const usable = data?.providers.filter((provider) => provider.configured) ?? [];
    return h("div", { className: "spig-stt-page", "data-spig-stt-settings": "" },
      h("p", null, t("subtitle")),
      error && h("div", { role: "alert" }, error),
      data === null
        ? error ? h("div", null, h("button", { type: "button", onClick: () => void run(api.get) }, t("retry"))) : h("p", null, t("loading"))
        : h(React.Fragment, null,
          h("section", { className: "spig-stt-card" },
            h("h3", null, t("activeTitle")),
            h("div", { className: "spig-stt-fields" },
              h("label", null, t("provider"), usable.length === 0
                ? h("p", null, t("noProvider"))
                : h("select", { value: data.active, disabled: busy, "data-spig-stt-provider": "", onChange: (event) => { const provider = event.target.value; void run(() => api.update({ provider })); } },
                  usable.map((provider) => h("option", { key: provider.id, value: provider.id }, provider.address === undefined ? `${provider.label} — ${provider.model}` : provider.label)))),
              h("label", null, t("language"),
                h("select", { value: data.language, disabled: busy, "data-spig-stt-language": "", onChange: (event) => { const language = event.target.value; void run(() => api.update({ language })); } },
                  ["pt", "en", "es", "multi"].map((code) => h("option", { key: code, value: code }, t(code))))))),
          data.providers.filter((provider) => provider.address !== undefined).map((provider) => h("section", { className: "spig-stt-card", key: provider.id },
            h("h3", null, t("serverTitle")),
            h("p", null, t("serverNote")),
            h(ServerField, { provider, busy, t, onSave: (nemotronAddress) => run(() => api.update({ nemotronAddress })) }))),
          h("section", { className: "spig-stt-card" },
            h("h3", null, t("keysTitle")),
            h("p", null, t("keysNote")),
            data.providers.filter((provider) => provider.address === undefined).map((provider) => h(KeyField, {
              key: provider.id, provider, busy, t, onSave: (id, key) => run(() => api.setKey(id, key)),
            })))));
  }

  return {
    name: "spig-dsh-toolkit:client:stt",
    inject: ["slots", "connection", "locale"],
    apply(ctx, host) {
      ctx.effect(() => ctx.locale.register(NS, LOCALES), "spig-dsh-toolkit:stt locales");
      const t = ctx.locale.bind(NS);
      const api = createApi(ctx.get("connection"));
      const sessions = new Set();
      ctx.effect(() => {
        const style = document.createElement("style");
        style.dataset.plugin = "spig-dsh-toolkit-stt";
        style.textContent = CSS;
        document.head.append(style);
        return () => style.remove();
      }, "spig-dsh-toolkit:stt styles");
      // Turning the component off releases the microphone at once.
      ctx.effect(() => () => {
        for (const { draft, session } of [...sessions]) { draft.dispose(); session.abort(); }
      }, "spig-dsh-toolkit:stt dictations");
      ctx.slots.inject("conversation.input.left", () => ctx.slots.register({
        name: "conversation.input.left", id: "spig-stt-mic", order: 11, inject: () => ({ api, sessions, t }),
      }, MicButton));
      if (host?.registerSettingsTab) ctx.effect(() => host.registerSettingsTab({
        id: "stt", order: 35, label: "Spig STT", component: SttSettingsPage, inject: () => ({ api, t }),
      }), "spig-dsh-toolkit:stt settings tab");
    },
  };
}
