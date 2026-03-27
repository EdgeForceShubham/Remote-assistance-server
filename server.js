"use strict";

const express  = require("express");
const http     = require("http");
const { WebSocketServer, WebSocket } = require("ws");
const path     = require("path");
const fs       = require("fs");

// ─── Server config ─────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const HOST = "0.0.0.0"; // ✅ FIXED

const MAX_UNITY      = 3;
const PING_INTERVAL  = 2000;
const STATS_INTERVAL = 2000;

// ─── Audio constants ───────────────────────────────────────
const JITTER_DEPTH      = 2;
const AUDIO_FRAME_MS    = 20;
const MAX_SEQ_GAP       = 50;
const AUDIO_QUEUE_LIMIT = 10;

// ─── Clock ────────────────────────────────────────────────
const _hrStart = process.hrtime.bigint();
function nowMicros() {
  return Number((process.hrtime.bigint() - _hrStart) / 1000n);
}

// ─── Screenshot storage ───────────────────────────────────
const PICTURES_ROOT = path.join(__dirname, "Pictures", "Image data");
if (!fs.existsSync(PICTURES_ROOT)) fs.mkdirSync(PICTURES_ROOT, { recursive: true });

function sanitiseName(name) {
  return (name || "Unknown").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() || "Unknown";
}
function deviceDir(deviceName) {
  const dir = path.join(PICTURES_ROOT, sanitiseName(deviceName));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ─── Slot state ───────────────────────────────────────────
const slots = {};
for (let id = 1; id <= MAX_UNITY; id++) {
  slots[id] = {
    ws: null, name: `Quest ${id}`,
    bytesIn: 0, bwBps: 0, latencyMs: -1,
    pingSeq: 0, pingSentAt: 0,
  };
}
const browserClients = new Set();

function broadcastBrowsers(payload) {
  for (const c of browserClients) {
    if (c.readyState === WebSocket.OPEN) c.send(payload);
  }
}

// ─── Express ──────────────────────────────────────────────
const app = express();
app.use(express.static(path.join(__dirname, "public")));
app.use("/screenshots", express.static(PICTURES_ROOT));

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

// ─── HTTP server ──────────────────────────────────────────
const httpServer = http.createServer(app);

// ─── WebSocket ────────────────────────────────────────────
const wss = new WebSocketServer({ server: httpServer, perMessageDeflate: false });

// ─── Ping timer ───────────────────────────────────────────
setInterval(() => {
  for (let id = 1; id <= MAX_UNITY; id++) {
    const d = slots[id];
    if (!d.ws || d.ws.readyState !== WebSocket.OPEN) continue;

    d.pingSeq++;
    d.pingSentAt = nowMicros();

    const ping = Buffer.allocUnsafe(3);
    ping[0] = 0x01;
    ping.writeUInt16BE(d.pingSeq & 0xffff, 1);

    d.ws.send(ping);
  }
}, PING_INTERVAL);

// ─── Stats ────────────────────────────────────────────────
setInterval(() => {
  const payload = { event: "stats", slots: {} };

  for (let id = 1; id <= MAX_UNITY; id++) {
    const d = slots[id];
    d.bwBps   = Math.round(d.bytesIn / (STATS_INTERVAL / 1000));
    d.bytesIn = 0;

    payload.slots[id] = {
      connected: d.ws?.readyState === WebSocket.OPEN,
      bwBps: d.bwBps,
      latencyMs: d.latencyMs,
    };
  }

  broadcastBrowsers(JSON.stringify(payload));
}, STATS_INTERVAL);

// ─── WebSocket handler ────────────────────────────────────
wss.on("connection", (ws) => {

  ws.once("message", (raw) => {
    let hs;
    try { hs = JSON.parse(raw); } catch { ws.close(); return; }

    // ─── UNITY ────────────────────────────────────────────
    if (hs.type === "unity") {

      const slotId = Object.keys(slots).find(id => slots[id].ws === null);
      if (!slotId) {
        ws.close();
        return;
      }

      const d = slots[slotId];
      d.ws = ws;
      d.name = hs.name || `Quest ${slotId}`;

      console.log(`[Slot ${slotId}] Connected`);

      ws.on("message", (data, isBinary) => {
        if (!isBinary) return;

        d.bytesIn += data.length;

        // Pong
        if (data[0] === 0x01) {
          const seq = data.readUInt16BE(1);
          if (seq === (d.pingSeq & 0xffff)) {
            d.latencyMs = Math.round((nowMicros() - d.pingSentAt) / 1000);
          }
          return;
        }

        // Stream frame → browser
        if (data[0] === 0x02) {
          for (const c of browserClients) {
            if (c.readyState === WebSocket.OPEN) {
              c.send(data);
            }
          }
          return;
        }
      });

      ws.on("close", () => {
        d.ws = null;
        console.log(`[Slot ${slotId}] Disconnected`);
      });

    // ─── BROWSER ─────────────────────────────────────────
    } else if (hs.type === "browser") {

      browserClients.add(ws);

      ws.on("message", (msg) => {
        // Forward commands to Unity if needed
      });

      ws.on("close", () => {
        browserClients.delete(ws);
      });
    }
  });
});

// ─── START SERVER ─────────────────────────────────────────
httpServer.listen(PORT, HOST, () => {
  console.log(`✅ Server running on http://${HOST}:${PORT}`);
});
