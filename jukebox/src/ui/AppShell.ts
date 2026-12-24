import { Context, Effect, Layer, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HidStateSchema, MoonlanderHidService, initialHidState, type HidState } from "../modules/moonlander-hid";
import { MusicJukeboxTab } from "../modules/music-jukebox";
import { OryxTab } from "../modules/oryx-panel";
import { WirelessTab } from "../modules/wireless-gif";

const ThemeSchema = Schema.Literals(["eva02", "eva01"]);
const TabSchema = Schema.Literals(["music", "wireless", "oryx"]);

type Theme = typeof ThemeSchema.Type;
type TabKey = typeof TabSchema.Type;

const AppModel = Schema.Struct({
  theme: ThemeSchema,
  activeTab: TabSchema,
  siteBuild: Schema.String,
  hid: HidStateSchema,
});

const AppMessage = UiSchema.TaggedEnum({
  ToggledTheme: {},
  SelectedTab: { tab: TabSchema },
  ClickedConnectHid: {},
  HidUpdated: { hid: HidStateSchema },
});

function readInitialTheme(): Theme {
  try {
    return localStorage.getItem("ml_studio_theme") === "eva01" ? "eva01" : "eva02";
  } catch {
    return "eva02";
  }
}

function applyBodyTheme(theme: Theme): void {
  if (typeof document === "undefined") return;
  if (theme === "eva01") {
    document.body.setAttribute("data-theme", "eva01");
  } else {
    document.body.removeAttribute("data-theme");
  }
  try {
    localStorage.setItem("ml_studio_theme", theme);
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

class ApplyThemeCmd extends Command.Service<ApplyThemeCmd>()("studio/ApplyTheme", {
  args: { theme: ThemeSchema },
}) {
  static readonly layer = this.toLayer(({ theme }) =>
    Effect.sync(() => {
      applyBodyTheme(theme);
    })
  );
}

class AutoReconnectHidCmd extends Command.Service<AutoReconnectHidCmd>()("studio/AutoReconnectHid", {
  args: {},
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const hid = yield* MoonlanderHidService;
      return () =>
        Effect.gen(function* () {
          yield* Effect.sync(() => applyBodyTheme(readInitialTheme()));
          yield* hid.autoReconnect();
        });
    })
  );
}

class ConnectHidCmd extends Command.Service<ConnectHidCmd>()("studio/ConnectHid", {
  args: {},
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const hid = yield* MoonlanderHidService;
      return () => hid.connectOrPing().pipe(Effect.ignore);
    })
  );
}

class AppHidSub extends Context.Service<AppHidSub, { readonly stream: Stream.Stream<HidState> }>()(
  "studio/AppHidSub"
) {}

const AppHidSubLive = Layer.effect(
  AppHidSub,
  Effect.gen(function* () {
    const hid = yield* MoonlanderHidService;
    return { stream: hid.stateStream };
  })
);

export const AppShellCommandsLive = Layer.mergeAll(
  ApplyThemeCmd.layer,
  AutoReconnectHidCmd.layer,
  ConnectHidCmd.layer,
  AppHidSubLive
);

export const AppShell = Html.component({
  name: "MoonlanderStudioApp",
  model: AppModel,
  message: AppMessage,
}).make({
  init: ($) =>
    $.set({
      theme: readInitialTheme(),
      activeTab: "music" as TabKey,
      siteBuild: typeof __SITE_BUILD__ === "string" ? __SITE_BUILD__ : "DEV",
      hid: initialHidState,
    }).run(AutoReconnectHidCmd.make({})),

  subscriptions: () => [
    Subscription.make("shell-hid", [], () =>
      Stream.unwrap(
        Effect.map(AppHidSub, (s) => s.stream.pipe(Stream.map((hid) => AppMessage.HidUpdated({ hid }))))
      )
    ),
  ],

  update: ($, message) =>
    AppMessage.match(message, {
      ToggledTheme: () => {
        const next: Theme = $.model.theme === "eva02" ? "eva01" : "eva02";
        return $.set({ ...$.model, theme: next }).run(ApplyThemeCmd.make({ theme: next }));
      },
      SelectedTab: ({ tab }) => ({ ...$.model, activeTab: tab }),
      ClickedConnectHid: () => $.run(ConnectHidCmd.make({})),
      HidUpdated: ({ hid }) => ({ ...$.model, hid }),
    }),

  view: (h, model) => {
    const isEva01 = model.theme === "eva01";
    return h.div.class("container").children(
      h.header.class("nerv-header").children(
        h.div.children(
          h.h1.class("brand-title").children(
            h.span.attr("id", "brandUnit").class("brand-unit").children(isEva01 ? "EVA-01" : "EVA-02"),
            h.span.children("// MOONLANDER CONSOLE"),
            h.span.attr("id", "themeBadge").class("badge").children(isEva01 ? "PATTERN: VIOLET" : "PATTERN: RED"),
            h.span
              .attr("id", "siteBuildBadge")
              .class("badge build")
              .attr("title", `GitHub Pages deployment build ${model.siteBuild} (Bun + TypeScript 7 + Effect UI)`)
              .children(`WEB: ${model.siteBuild}`)
          ),
          h.div.class("brand-sub").children("MAGI SUBSYSTEM: AUDIO JUKEBOX // WIRELESS DUAL-LCD // ORYX LAYOUT // EFFECT UI + TS7")
        ),
        h.div.class("btn-row").children(
          h.button
            .attr("id", "btnToggleTheme")
            .attr("type", "button")
            .on("click", AppMessage.ToggledTheme())
            .children(isEva01 ? "UNIT-01 // SHINJI" : "UNIT-02 // ASUKA"),
          h.span
            .attr("id", "hidStatus")
            .class("badge", model.hid.badgeClass)
            .children(model.hid.statusText),
          h.button
            .attr("id", "btnConnect")
            .class("primary")
            .attr("type", "button")
            .on("click", AppMessage.ClickedConnectHid())
            .children(model.hid.buttonText)
        )
      ),

      h.nav.class("nav-tabs").attr("role", "tablist").children(
        h.button
          .attr("id", "btnTabMusic")
          .class("nav-tab", model.activeTab === "music" && "active")
          .attr("type", "button")
          .on("click", AppMessage.SelectedTab({ tab: "music" }))
          .children("01 // MUSIC JUKEBOX"),
        h.button
          .attr("id", "btnTabWireless")
          .class("nav-tab", model.activeTab === "wireless" && "active")
          .attr("type", "button")
          .on("click", AppMessage.SelectedTab({ tab: "wireless" }))
          .children("02 // WIRELESS & GIF"),
        h.button
          .attr("id", "btnTabOryx")
          .class("nav-tab", model.activeTab === "oryx" && "active")
          .attr("type", "button")
          .on("click", AppMessage.SelectedTab({ tab: "oryx" }))
          .children("03 // ORYX & QMK BUILD")
      ),

      MusicJukeboxTab(h, { key: "music", props: { visible: model.activeTab === "music" } }),
      WirelessTab(h, { key: "wireless", props: { visible: model.activeTab === "wireless" } }),
      OryxTab(h, { key: "oryx", props: { visible: model.activeTab === "oryx" } })
    );
  },
});

export { Component };
