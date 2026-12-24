import "./styles/nerv.css";
import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { AppShell } from "./ui/AppShell";

const rootEl = document.getElementById("app");
if (!rootEl) {
  throw new Error("Missing #app mount container");
}

Effect.runFork(Layer.launch(BrowserHost.mount(AppShell, {}, rootEl)));
