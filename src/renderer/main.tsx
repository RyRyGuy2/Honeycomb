import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ErrorScreen, reportErrors } from "./components/ErrorScreen.js";
import { Shell } from "./Shell.js";
import { start } from "./events.js";

const container = document.getElementById("root");
if (!container) throw new Error("Missing the app container.");
reportErrors();
const root = createRoot(container);
// The page is on screen before the app connects to it.
flushSync(() => root.render(<ErrorScreen><Shell /></ErrorScreen>));
start();
