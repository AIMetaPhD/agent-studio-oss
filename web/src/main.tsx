import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/apfel-grotezk/400.css";
import "@fontsource/apfel-grotezk/700.css";
import "./styles.css";
import App from "./App";

const container = document.getElementById("root");
if (!container) throw new Error("Missing #root");

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>
);
