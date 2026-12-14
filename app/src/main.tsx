import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";

// Progressive enhancement for `<input type="checkbox" switch>` in Chromium/WebView2 & Firefox
if (typeof HTMLInputElement !== "undefined" && !("switch" in HTMLInputElement.prototype)) {
  void import("input-switch-polyfill/input-switch-polyfill.css");
  void import("input-switch-polyfill");
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
