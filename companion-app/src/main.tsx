import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import CaptureView from "./CaptureView";
import "./styles.css";

const capture = new URLSearchParams(window.location.search).get("view") === "capture";
document.body.classList.toggle("is-capture", capture);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>{capture ? <CaptureView /> : <App />}</React.StrictMode>,
);
