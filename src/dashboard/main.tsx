import { createRoot } from "react-dom/client";
import { App } from "./App";
import "@fontsource-variable/inter/wght.css";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing dashboard root");
createRoot(root).render(<App />);
