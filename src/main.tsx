import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/400-italic.css";
import "@fontsource/ibm-plex-sans/500.css";
import "prosemirror-view/style/prosemirror.css";
import "katex/dist/katex.min.css";
import "@/themes/tokens.css";
import "@/themes/light.css";
import "@/themes/dark.css";
import "@/themes/sepia.css";
import "@/styles/index.css";
import "@/themes/print.css";
import { App } from "./App";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
