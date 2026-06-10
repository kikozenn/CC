const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("cubeAPI", {
  listPorts: () => ipcRenderer.invoke("serial:list"),
  connectSerial: (path, baudRate = 115200) => ipcRenderer.invoke("serial:connect", { path, baudRate }),
  disconnectSerial: () => ipcRenderer.invoke("serial:disconnect"),
  sendTestFrame: (payload) => ipcRenderer.invoke("serial:test", payload),

  onTelemetry: (callback) => {
    ipcRenderer.on("telemetry", (_event, payload) => callback(payload));
  },

  onSerialStatus: (callback) => {
    ipcRenderer.on("serial-status", (_event, payload) => callback(payload));
  }
});