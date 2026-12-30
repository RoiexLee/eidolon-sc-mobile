import "./shell.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { installOwnKeysSync } from "./bridge/ownKeysSync";
import { ensureBridgeInstalled } from "./bridge/transportClient";
import { installWebViewCompatShims } from "./shims/audioFallback";
import { App } from "./App";

// Install native bridge callback, ownKeys sync, Ogg->MP3 iOS fallback, and bundle:// asset resolver before mount.
ensureBridgeInstalled();
installWebViewCompatShims();
installOwnKeysSync();

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root mount container");
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
