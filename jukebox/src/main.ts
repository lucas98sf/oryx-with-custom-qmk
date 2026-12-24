import "./styles/nerv.css";
import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { AudioSynthLive } from "./modules/midi-audio";
import { MoonlanderHidLive } from "./modules/moonlander-hid";
import { JukeboxSessionLive, MusicJukeboxCommandsLive } from "./modules/music-jukebox";
import { OryxTabCommandsLive } from "./modules/oryx-panel";
import { WebUsbDfuLive } from "./modules/webusb-dfu";
import { GifBinaryProviderLive, GifStoreLive, WirelessTabCommandsLive } from "./modules/wireless-gif";
import { WirelessSerialCommandsLive, WirelessSerialLive } from "./modules/wireless-serial";
import { AppShell, AppShellCommandsLive } from "./ui/AppShell";

const rootEl = document.getElementById("app");
if (!rootEl) {
  throw new Error("Missing #app mount container");
}

const BaseServicesLive = Layer.mergeAll(
  WebUsbDfuLive,
  AudioSynthLive,
  MoonlanderHidLive,
  JukeboxSessionLive,
  GifStoreLive,
  WirelessSerialLive
);

const DerivedProvidersLive = GifBinaryProviderLive.pipe(Layer.provideMerge(BaseServicesLive));

const CommandsLive = Layer.mergeAll(
  AppShellCommandsLive,
  MusicJukeboxCommandsLive,
  WirelessTabCommandsLive,
  WirelessSerialCommandsLive,
  OryxTabCommandsLive
).pipe(Layer.provideMerge(DerivedProvidersLive));

const AppLive = CommandsLive;

Effect.runFork(
  Effect.gen(function* () {
    yield* Effect.sync(() => {
      if (
        "serviceWorker" in navigator &&
        (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")
      ) {
        navigator.serviceWorker.register("./sw.js").catch(() => {});
      }
    });
    yield* Layer.launch(BrowserHost.mount(AppShell, {}, rootEl).pipe(Layer.provide(AppLive)));
  })
);
