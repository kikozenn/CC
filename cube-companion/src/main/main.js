const path = require("path");
const { app, BrowserWindow, ipcMain } = require("electron");
const { SerialManager } = require("./serial-manager");
const { TelemetryServer } = require("./telemetry-server");

let mainWindow = null;
const serialManager = new SerialManager();

function warningCodeFromName(name) {
  switch ((name || "").toLowerCase()) {
    case "load":
      return 1;
    case "positional":
      return 2;
    case "effective_context":
      return 3;
    default:
      return 0;
  }
}

function buildArduinoMessage(body) {
  const snap = body?.snapshot || {};
  const dev = body?.device || {};

  const dominantWarningName = dev.warnDominant || snap.warnDominant || "none";

  return {
    status: dev.s || snap.status || "idle",
    model: dev.model || snap.modelId || "unknown",

    tokens: dev.tok ?? snap.visibleTokens ?? 0,
    estimatedTokens: dev.est ?? snap.estimatedTotalTokens ?? 0,
    contextPct: dev.pct ?? snap.contextPct ?? 0,

    turns: dev.turns ?? snap.turns ?? 0,

    promptTokens: dev.pt ?? snap.currentUserPromptTokens ?? 0,
    fileTokens: dev.ft ?? snap.fileEstimatedTokensTotal ?? 0,
    fileCount: dev.files ?? snap.fileCount ?? 0,

    activeResponseMs: dev.rt ?? snap.activeResponseMs ?? null,
    timeToFirstTokenMs: dev.ttft ?? snap.submitToFirstTokenMs ?? null,
    tokensPerSec: dev.tps ?? snap.tokensPerSec ?? null,

    tiredStart: dev.ts0 ?? snap.tiredStart ?? 0,
    warnLoad: dev.wl ?? snap.warnLoad ?? 0,
    warnPos: dev.wp ?? snap.warnPos ?? 0,
    warnCtx: dev.wc ?? snap.warnCtx ?? 0,
    warnDominant: dev.wd ?? snap.warnDominantCode ?? warningCodeFromName(dominantWarningName),
    warnSeverity: dev.ws ?? snap.warnSeverity ?? 0,

    seq: dev.seq ?? snap.submitSeq ?? 0,
    ts: dev.ts ?? snap.updatedAt ?? Date.now()
  };
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 980,
    height: 760,
    title: "Companion Cube",
    webPreferences: {
      preload: path.join(__dirname, "../preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  await mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
}

const telemetryServer = new TelemetryServer({
  port: 8765,
  onTelemetry: async (body) => {
    const arduinoMessage = buildArduinoMessage(body);
    const sent = serialManager.writeObject(arduinoMessage);

    sendToRenderer("telemetry", {
      raw: body,
      arduinoMessage,
      sent
    });
  }
});

app.whenReady().then(async () => {
  await createWindow();
  await telemetryServer.start();

  serialManager.onStatus((payload) => {
    sendToRenderer("serial-status", payload);
  });

  ipcMain.handle("serial:list", async () => {
    return serialManager.listPorts();
  });

  ipcMain.handle("serial:connect", async (_event, { path, baudRate }) => {
    return serialManager.connect(path, baudRate);
  });

  ipcMain.handle("serial:disconnect", async () => {
    await serialManager.disconnect();
    return { ok: true };
  });

  ipcMain.handle("serial:test", async (_event, payload) => {
    const ok = serialManager.writeObject(payload);
    return { ok };
  });

  app.on("activate", async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      await createWindow();
    }
  });
});

app.on("window-all-closed", async () => {
  if (process.platform !== "darwin") {
    await telemetryServer.stop();
    await serialManager.disconnect();
    app.quit();
  }
});