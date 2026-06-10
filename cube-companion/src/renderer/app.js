const portSelect = document.getElementById("portSelect");
const refreshPortsBtn = document.getElementById("refreshPortsBtn");
const connectBtn = document.getElementById("connectBtn");
const disconnectBtn = document.getElementById("disconnectBtn");
const serialStatus = document.getElementById("serialStatus");
const telemetrySummary = document.getElementById("telemetrySummary");
const eventLog = document.getElementById("eventLog");

function log(message, payload) {
  const line = `[${new Date().toLocaleTimeString()}] ${message}${payload ? " " + JSON.stringify(payload) : ""}`;
  eventLog.textContent = line + "\n" + eventLog.textContent;
}

async function refreshPorts() {
  const ports = await window.cubeAPI.listPorts();
  portSelect.innerHTML = "";

  for (const port of ports) {
    const option = document.createElement("option");
    option.value = port.path;
    option.textContent = `${port.path}${port.manufacturer ? ` — ${port.manufacturer}` : ""}`;
    portSelect.appendChild(option);
  }

  if (!ports.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No ports found";
    portSelect.appendChild(option);
  }

  log("Ports refreshed", ports);
}

refreshPortsBtn.addEventListener("click", refreshPorts);

connectBtn.addEventListener("click", async () => {
  const path = portSelect.value;
  if (!path) return;

  const result = await window.cubeAPI.connectSerial(path, 115200);
  serialStatus.textContent = `Connected to ${result.path} @ ${result.baudRate}`;
  log("Serial connected", result);
});

disconnectBtn.addEventListener("click", async () => {
  await window.cubeAPI.disconnectSerial();
  serialStatus.textContent = "Disconnected";
  log("Serial disconnected");
});

window.cubeAPI.onSerialStatus((payload) => {
  serialStatus.textContent = JSON.stringify(payload);
  log("Serial status", payload);
});

window.cubeAPI.onTelemetry(({ raw, arduinoMessage, sent }) => {
  telemetrySummary.textContent = JSON.stringify({
    status: arduinoMessage.status,
    warnDominant: arduinoMessage.warnDominant,
    warnSeverity: arduinoMessage.warnSeverity,
    contextPct: arduinoMessage.contextPct,
    promptTokens: arduinoMessage.promptTokens,
    fileTokens: arduinoMessage.fileTokens,
    sent
  }, null, 2);

  log("Telemetry received", {
    status: raw?.snapshot?.status,
    sent
  });
});

document.querySelectorAll("[data-test]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const kind = btn.dataset.test;

    const frames = {
      idle: {
        status: "idle",
        warnDominant: 0,
        warnSeverity: 0,
        tiredStart: 0
      },
      thinking: {
        status: "thinking",
        warnDominant: 0,
        warnSeverity: 0,
        tiredStart: 0
      },
      writing: {
        status: "writing",
        warnDominant: 0,
        warnSeverity: 0,
        tiredStart: 0
      },
      load: {
        status: "reading",
        warnLoad: 3,
        warnDominant: 1,
        warnSeverity: 3,
        tiredStart: 0
      },
      spiral: {
        status: "reading",
        warnPos: 3,
        warnDominant: 2,
        warnSeverity: 3,
        tiredStart: 0
      },
      x: {
        status: "idle",
        warnCtx: 3,
        warnDominant: 3,
        warnSeverity: 3,
        tiredStart: 0
      }
    };

    const payload = await window.cubeAPI.sendTestFrame(frames[kind]);
    log("Manual test sent", { kind, payload });
  });
});

refreshPorts();