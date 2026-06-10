const http = require("http");
const { SerialPort } = require("serialport");

const HTTP_PORT = 8765;
const SERIAL_PATH = process.env.ARDUINO_PORT || process.argv[2] || "COM3";
const BAUD_RATE = Number(process.env.ARDUINO_BAUD || 115200);

const REOPEN_DELAY_MS = 2000;

let serial = null;
let latestSnapshot = null;
let reopenTimer = null;
let intentionallyClosing = false;

function scheduleReopen(reason = "unknown") {
  if (reopenTimer || intentionallyClosing) return;

  console.warn(`Scheduling serial reopen in ${REOPEN_DELAY_MS}ms (${reason})...`);
  reopenTimer = setTimeout(() => {
    reopenTimer = null;
    openSerial();
  }, REOPEN_DELAY_MS);
}

function attachSerialHandlers(port) {
  port.on("open", () => {
    console.log(`Serial connected: ${SERIAL_PATH} @ ${BAUD_RATE}`);
  });

  port.on("close", () => {
    console.warn("Serial port closed");
    if (!intentionallyClosing) {
      scheduleReopen("close");
    }
  });

  port.on("error", (err) => {
    console.error("Serial error:", err.message);
    scheduleReopen("error");
  });
}

function openSerial() {
  if (serial?.isOpen) {
    return;
  }

  try {
    serial = new SerialPort({
      path: SERIAL_PATH,
      baudRate: BAUD_RATE,
      autoOpen: false
    });

    attachSerialHandlers(serial);

    serial.open((err) => {
      if (err) {
        console.error("Serial open failed:", err.message);
        scheduleReopen("open_failed");
      }
    });
  } catch (err) {
    console.error("Serial init failed:", err.message);
    scheduleReopen("init_failed");
  }
}

function safeWriteLine(line) {
  if (!serial || !serial.isOpen) {
    console.warn("Serial not open, skipping write");
    return false;
  }

  serial.write(line, (err) => {
    if (err) {
      console.error("Serial write failed:", err.message);
      scheduleReopen("write_failed");
      return;
    }

    serial.drain((drainErr) => {
      if (drainErr) {
        console.error("Serial drain failed:", drainErr.message);
        scheduleReopen("drain_failed");
      }
    });
  });

  return true;
}

function writeToArduino(obj) {
  const line = JSON.stringify(obj) + "\n";
  return safeWriteLine(line);
}

function toNumberOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function toRoundedPct(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Number(value.toFixed(3));
}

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

  const status = dev.s || snap.status || "idle";
  const model = dev.model || snap.modelId || "unknown";

  const visibleTokens = dev.tok ?? snap.visibleTokens ?? 0;
  const estimatedTokens = dev.est ?? snap.estimatedTotalTokens ?? 0;
  const contextPct = dev.pct ?? toRoundedPct(snap.contextPct);

  const warnLoad = dev.wl ?? snap.warnLoad ?? 0;
  const warnPos = dev.wp ?? snap.warnPos ?? 0;
  const warnCtx = dev.wc ?? snap.warnCtx ?? 0;

  const dominantWarningName = dev.warnDominant || snap.warnDominant || "none";
  const dominantWarningCode =
    dev.wd ?? snap.warnDominantCode ?? warningCodeFromName(dominantWarningName);

  const dominantSeverity = dev.ws ?? snap.warnSeverity ?? 0;
  const tiredStart = dev.ts0 ?? snap.tiredStart ?? 0;

  return {
    status,
    model,

    tokens: visibleTokens,
    estimatedTokens,
    contextPct,

    turns: dev.turns ?? snap.turns ?? 0,
    codeBlocks: dev.code ?? snap.codeBlocks ?? 0,
    images: dev.img ?? snap.images ?? 0,
    attachments: dev.att ?? snap.attachments ?? 0,

    promptTokens: dev.pt ?? snap.currentUserPromptTokens ?? 0,
    fileTokens: dev.ft ?? snap.fileEstimatedTokensTotal ?? 0,
    fileCount: dev.files ?? snap.fileCount ?? 0,

    activeResponseMs: dev.rt ?? snap.activeResponseMs ?? null,
    timeToFirstTokenMs: dev.ttft ?? snap.submitToFirstTokenMs ?? null,
    tokensPerSec: dev.tps ?? snap.tokensPerSec ?? null,

    tiredStart: tiredStart ? 1 : 0,
    warnLoad: toNumberOr(warnLoad, 0),
    warnPos: toNumberOr(warnPos, 0),
    warnCtx: toNumberOr(warnCtx, 0),
    warnDominant: dominantWarningCode,
    warnSeverity: toNumberOr(dominantSeverity, 0),

    seq: dev.seq ?? snap.submitSeq ?? 0,
    ts: dev.ts ?? snap.updatedAt ?? Date.now()
  };
}

const server = http.createServer((req, res) => {
  if (req.method === "POST" && req.url === "/chat-status") {
    let raw = "";

    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2_000_000) {
        req.destroy();
      }
    });

    req.on("end", () => {
      try {
        const body = JSON.parse(raw);
        latestSnapshot = body;

        const arduinoMessage = buildArduinoMessage(body);
        const wrote = writeToArduino(arduinoMessage);

        console.log(
          "Telemetry received:",
          arduinoMessage.status,
          "tok=",
          arduinoMessage.tokens,
          "warn=",
          arduinoMessage.warnDominant,
          "sev=",
          arduinoMessage.warnSeverity,
          "serial=",
          wrote ? "sent" : "skipped"
        );

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, serialOpen: !!serial?.isOpen }));
      } catch (err) {
        console.error("Bad request:", err.message);
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });

    return;
  }

  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      serialPath: SERIAL_PATH,
      serialOpen: !!serial?.isOpen,
      latestStatus: latestSnapshot?.snapshot?.status || null,
      latestWarning:
        latestSnapshot?.snapshot?.warnDominant ||
        latestSnapshot?.device?.warnDominant ||
        "none"
    }));
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: false, error: "not found" }));
});

function shutdown() {
  intentionallyClosing = true;

  if (reopenTimer) {
    clearTimeout(reopenTimer);
    reopenTimer = null;
  }

  if (serial?.isOpen) {
    serial.close(() => process.exit(0));
  } else {
    process.exit(0);
  }
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

openSerial();

server.listen(HTTP_PORT, "127.0.0.1", () => {
  console.log(`Bridge listening on http://127.0.0.1:${HTTP_PORT}`);
});