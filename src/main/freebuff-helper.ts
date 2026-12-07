import { BrowserWindow, screen } from "electron";

type Stage = "model" | "manual-model" | "task" | "task-error" | "manual" | "manual-empty" | "workflow";
const instructions: Record<Stage, [string, string, string]> = {
  model: ["Choose the model", "/model is copied", "Paste into Freebuff and press Enter. The task is copied after you submit /model. Select the recommended model, then paste the task."],
  "manual-model": ["Choose the model", "/model is copied", "Paste into Freebuff and press Enter. Select the recommended model, then use Copy task in Honeycomb."],
  task: ["Send the task", "Task copied", "Finish selecting the model, then paste and send the task in Freebuff. When it finishes, return to Honeycomb with the reply."],
  "task-error": ["Copy the task", "Clipboard unavailable", "Finish selecting the model, then use Copy task in Honeycomb. Paste and send it in Freebuff, then return with the reply."],
  manual: ["Send your prompt", "Prompt copied", "When Freebuff is ready, paste and send the prompt. Return to Honeycomb to review the result."],
  "manual-empty": ["Continue in Freebuff", "Session opened", "Continue your conversation in Freebuff, then return to Honeycomb to review the result."],
  workflow: ["Send the workflow prompt", "Prompt copied", "Paste and send the prompt in Freebuff. When it finishes, return to the workflow and submit the reply."],
};

export function createFreebuffHelper() {
  let window: BrowserWindow | undefined;
  let owner: string | undefined;
  let revision = 0;
  return {
    show(stage: Stage, key?: string) {
      try {
        const request = ++revision;
        owner = key;
        if (!window || window.isDestroyed()) {
          const { workArea } = screen.getPrimaryDisplay();
          window = new BrowserWindow({
            title: "Freebuff guide", width: 340, height: 245,
            x: workArea.x + workArea.width - 360, y: workArea.y + 20,
            minWidth: 300, minHeight: 210, alwaysOnTop: true, resizable: true,
            show: false, skipTaskbar: true, autoHideMenuBar: true,
            backgroundColor: "#191b23",
            webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
          });
          window.setMenuBarVisibility(false);
          window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
          window.webContents.on("will-navigate", (event) => event.preventDefault());
          window.webContents.on("will-frame-navigate", (event) => event.preventDefault());
          const created = window;
          window.once("closed", () => {
            if (window === created) { window = undefined; owner = undefined; revision++; }
          });
        }
        const current = window;
        const [title, badge, description] = instructions[stage];
        const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>body{margin:0;padding:20px;background:#191b23;color:#f5f3ee;font:14px system-ui,sans-serif}small{color:#f2c56a;font-weight:700;letter-spacing:.08em;text-transform:uppercase}h1{font-size:20px;margin:10px 0}p{color:#c9cbd4;line-height:1.5;margin:0}.badge{color:#f2c56a;font-weight:600;margin-bottom:9px}</style></head><body><small>Honeycomb · Freebuff</small><h1>${title}</h1><p class="badge">${badge}</p><p>${description}</p></body></html>`;
        void current.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(() => {
          if (window === current && revision === request && !current.isDestroyed()) current.showInactive();
        }).catch((error) => {
          if (window === current && revision === request) console.error("Could not show Freebuff guide", error);
        });
      } catch (error) {
        console.error("Could not show Freebuff guide", error);
      }
    },
    close(key?: string) {
      if (key !== undefined && key !== owner) return;
      const current = window;
      window = undefined;
      owner = undefined;
      revision++;
      try { if (current && !current.isDestroyed()) current.close(); }
      catch (error) { console.error("Could not close Freebuff guide", error); }
    },
  };
}
