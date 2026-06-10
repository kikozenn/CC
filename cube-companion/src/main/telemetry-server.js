const http = require("http");

class TelemetryServer {
  constructor({ port = 8765, onTelemetry }) {
    this.port = port;
    this.server = null;
    this.latestPayload = null;
    this.onTelemetry = onTelemetry;
  }

  start() {
    this.server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/chat-status") {
        let raw = "";

        req.on("data", (chunk) => {
          raw += chunk;
          if (raw.length > 2_000_000) {
            req.destroy();
          }
        });

        req.on("end", async () => {
          try {
            const body = JSON.parse(raw);
            this.latestPayload = body;

            if (this.onTelemetry) {
              await this.onTelemetry(body);
            }

            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          } catch (err) {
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
          latestStatus: this.latestPayload?.snapshot?.status || null
        }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "not found" }));
    });

    return new Promise((resolve) => {
      this.server.listen(this.port, "127.0.0.1", () => resolve());
    });
  }

  stop() {
    if (!this.server) return Promise.resolve();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

module.exports = { TelemetryServer };