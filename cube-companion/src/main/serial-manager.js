const { SerialPort } = require("serialport");

class SerialManager {
  constructor() {
    this.port = null;
    this.path = null;
    this.baudRate = 115200;
    this.reopenTimer = null;
    this.intentionallyClosing = false;
    this.listeners = new Set();
  }

  async listPorts() {
    return SerialPort.list();
  }

  onStatus(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emitStatus(payload) {
    for (const listener of this.listeners) {
      try {
        listener(payload);
      } catch (err) {
        console.error("Serial listener error:", err);
      }
    }
  }

  async connect(path, baudRate = 115200) {
    this.path = path;
    this.baudRate = baudRate;
    this.intentionallyClosing = false;

    if (this.port?.isOpen) {
      await this.disconnect();
    }

    this.port = new SerialPort({
      path,
      baudRate,
      autoOpen: false
    });

    this.port.on("open", () => {
      this.emitStatus({ type: "serial-open", path: this.path, baudRate: this.baudRate });
    });

    this.port.on("close", () => {
      this.emitStatus({ type: "serial-close", path: this.path });
      if (!this.intentionallyClosing) {
        this.scheduleReconnect();
      }
    });

    this.port.on("error", (err) => {
      this.emitStatus({ type: "serial-error", path: this.path, error: err.message });
      if (!this.intentionallyClosing) {
        this.scheduleReconnect();
      }
    });

    await new Promise((resolve, reject) => {
      this.port.open((err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    return { ok: true, path, baudRate };
  }

  scheduleReconnect() {
    if (this.reopenTimer || !this.path) return;

    this.reopenTimer = setTimeout(async () => {
      this.reopenTimer = null;
      try {
        await this.connect(this.path, this.baudRate);
      } catch (err) {
        this.emitStatus({ type: "serial-reconnect-failed", path: this.path, error: err.message });
        this.scheduleReconnect();
      }
    }, 2000);
  }

  async disconnect() {
    this.intentionallyClosing = true;

    if (this.reopenTimer) {
      clearTimeout(this.reopenTimer);
      this.reopenTimer = null;
    }

    if (!this.port?.isOpen) return;

    await new Promise((resolve) => {
      this.port.close(() => resolve());
    });
  }

  isOpen() {
    return !!this.port?.isOpen;
  }

  writeObject(obj) {
    if (!this.port || !this.port.isOpen) {
      return false;
    }

    const line = JSON.stringify(obj) + "\n";

    this.port.write(line, (err) => {
      if (err) {
        this.emitStatus({ type: "serial-write-error", error: err.message });
        return;
      }

      this.port.drain((drainErr) => {
        if (drainErr) {
          this.emitStatus({ type: "serial-drain-error", error: drainErr.message });
        }
      });
    });

    return true;
  }
}

module.exports = { SerialManager };