import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./ModernApp";
import "./modern.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
