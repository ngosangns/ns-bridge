// Client half of the ns-bridge update banner. It asks the host half for the
// current notice and draws it in the frame-wide `shell.overlay` slot.
// Plain JavaScript: the Harness loads it as a module in the browser, so it is
// not part of the TypeScript build. scripts/build.mjs copies it beside the bundle.
window.__ModuleLoader__.load({
  id: "ns-dsh-update",
  factory(require) {
    const React = require("react");
    const h = React.createElement;

    const NS = "ns-dsh-update";
    const SCHEMA = 1;
    const POLL_MS = 30000;
    const DISMISS_KEY = "ns-bridge-update.dismissed";

    const en = { "banner.dismiss": "Dismiss" };
    const vi = { "banner.dismiss": "Đóng" };

    function dismissedKeys() {
      try {
        return JSON.parse(window.localStorage.getItem(DISMISS_KEY) || "[]");
      } catch {
        return [];
      }
    }

    function remember(key) {
      try {
        const next = [...dismissedKeys().filter((entry) => entry !== key), key].slice(-20);
        window.localStorage.setItem(DISMISS_KEY, JSON.stringify(next));
      } catch {
        // Private mode: the banner returns on the next load.
      }
    }

    function Banner(props) {
      const t = props.t;
      const [notice, setNotice] = React.useState(null);
      const [hidden, setHidden] = React.useState(() => dismissedKeys());

      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          try {
            // The gateway resolves to { ok: true, value } or { ok: false, error }.
            const result = await props.connection.rpc.call("/api", "ns-bridge-update/getNotice", { args: {} });
            if (!alive) return;
            const value = result && result.ok === true ? result.value : null;
            setNotice(value && value.schemaVersion === SCHEMA ? value.notice : null);
          } catch {
            // Offline transport: keep what is shown and try again.
          }
        };
        load();
        const timer = setInterval(load, POLL_MS);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [props.connection]);

      if (!notice) return null;
      const key = notice.kind + ":" + notice.version;
      if (hidden.includes(key)) return null;
      const warn = notice.level === "warning";

      return h(
        "div",
        {
          role: "status",
          "data-ns-bridge-update": notice.kind,
          style: {
            position: "fixed",
            top: 12,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 1000,
            // The overlay layer is click-through; the banner opts back in.
            pointerEvents: "auto",
            display: "flex",
            alignItems: "center",
            gap: 12,
            maxWidth: "min(640px, calc(100vw - 32px))",
            padding: "8px 12px",
            borderRadius: 8,
            fontSize: 13,
            lineHeight: 1.4,
            color: "var(--dsw-alias-label-primary)",
            backgroundColor: "var(--dsw-alias-bg-layer-1)",
            border: "1px solid " + (warn ? "var(--dsw-alias-state-warn-primary)" : "var(--dsw-alias-border-l2)"),
          },
        },
        h("span", { style: { flex: 1, minWidth: 0 } }, notice.message),
        h(
          "button",
          {
            type: "button",
            "aria-label": t("banner.dismiss"),
            title: t("banner.dismiss"),
            onClick: () => {
              remember(key);
              setHidden(dismissedKeys());
            },
            style: {
              cursor: "pointer",
              border: "none",
              background: "transparent",
              color: "var(--dsw-alias-label-secondary)",
              fontSize: 16,
              lineHeight: 1,
              padding: 4,
            },
          },
          "\u00d7",
        ),
      );
    }

    return {
      inject: ["slots", "locale", "connection"],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, "en", en), "ns-dsh-update: en");
        ctx.effect(() => ctx.locale.register(NS, "vi", vi), "ns-dsh-update: vi");
        const t = ctx.locale.bind(NS);
        ctx.effect(
          () =>
            ctx.slots.inject("shell.overlay", () =>
              ctx.slots.register(
                {
                  name: "shell.overlay",
                  id: "ns-bridge-update.banner",
                  locale: NS,
                  inject: () => ({ connection: ctx.connection, t }),
                },
                Banner,
              ),
            ),
          "ns-dsh-update: banner",
        );
      },
    };
  },
});
