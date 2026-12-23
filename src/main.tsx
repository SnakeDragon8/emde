import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "@fontsource/jetbrains-mono/latin-600.css";
import "@fontsource/jetbrains-mono/latin-ext-400.css";
import "@fontsource/jetbrains-mono/latin-ext-500.css";
import "@fontsource/jetbrains-mono/latin-ext-600.css";
import "@fontsource/maple-mono/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-400-italic.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "@fontsource/ibm-plex-sans/greek-400.css";
import "@fontsource/ibm-plex-sans/greek-400-italic.css";
import "@fontsource/ibm-plex-sans/greek-600.css";
import "prosemirror-view/style/prosemirror.css";
import "@/themes/tokens.css";
import "@/themes/light.css";
import "@/themes/dark.css";
import "@/themes/sepia.css";
import "@/styles/index.css";
import "@/themes/print.css";
import { prefetchInitialWorkspace } from "@/services/bootWorkspace";
import { App } from "./App";

prefetchInitialWorkspace();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
