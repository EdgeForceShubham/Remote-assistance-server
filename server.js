"use strict";

/**
 * server.js — Unity ↔ Browser Mission Control
 *
 * Install:  npm install express ws selfsigned
 * Run:      node server.js
 *
 * HTTP  :PORT       — Unity WebSocket + browser fallback
 * HTTPS :HTTPS_PORT — Browser mic (getUserMedia requires HTTPS on LAN IPs)
 */

const express  = require("express");
const http     = require("http");
const https    = require("https");
const { WebSocketServer, WebSocket } = require("ws");
const path     = require("path");
const fs       = require("fs");

// ─── Server config ────────────────────────────────────────────────────────────
const PORT       = process.env.PORT       || 3000;
const HTTPS_PORT = process.env.HTTPS_PORT || 3443;
const HOST = process.env.HOST || "192.168.0.184";
//const HOST = process.env.HOST || "0.0.0.0";

const MAX_UNITY      = 3;
const PING_INTERVAL  = 2000;
const STATS_INTERVAL = 2000;

// ─── Self-signed TLS cert ─────────────────────────────────────────────────────
const CERT_FILE = path.join(__dirname, "cert.pem");
const KEY_FILE  = path.join(__dirname, "key.pem");

function ensureCert() {
  if (fs.existsSync(CERT_FILE) && fs.existsSync(KEY_FILE)) {
    console.log("[TLS] Using existing cert.pem / key.pem");
    return { cert: fs.readFileSync(CERT_FILE), key: fs.readFileSync(KEY_FILE) };
  }
  try {
    const selfsigned = require("selfsigned");
    const attrs = [{ name: "commonName", value: HOST }];
    const opts  = {
      keySize: 2048, days: 3650, algorithm: "sha256",
      extensions: [{ name: "subjectAltName", altNames: [
        { type: 7, ip: HOST },
        { type: 7, ip: "127.0.0.1" },
        { type: 2, value: "localhost" },
      ]}],
    };
    const pems = selfsigned.generate(attrs, opts);
    fs.writeFileSync(CERT_FILE, pems.cert);
    fs.writeFileSync(KEY_FILE,  pems.private);
    console.log(`[TLS] Self-signed cert generated -> ${CERT_FILE}`);
    return { cert: pems.cert, key: pems.private };
  } catch (e) {
    try {
      const { execSync } = require("child_process");
      execSync(
        `openssl req -x509 -newkey rsa:2048 -keyout "${KEY_FILE}" -out "${CERT_FILE}"` +
        ` -days 3650 -nodes -subj "/CN=${HOST}" -addext "subjectAltName=IP:${HOST},IP:127.0.0.1,DNS:localhost"`,
        { stdio: "pipe" }
      );
      return { cert: fs.readFileSync(CERT_FILE), key: fs.readFileSync(KEY_FILE) };
    } catch (_e2) {
      console.error("\n[TLS] Could not generate cert. Run: npm install selfsigned\n");
      return null;
    }
  }
}

const tlsCredentials = ensureCert();

// ─── Audio transport constants ────────────────────────────────────────────────
const JITTER_DEPTH      = 2;
const AUDIO_FRAME_MS    = 20;
const MAX_SEQ_GAP       = 50;
const AUDIO_QUEUE_LIMIT = 10;

// ─── Monotonic us clock ───────────────────────────────────────────────────────
const _hrStart = process.hrtime.bigint();
function nowMicros() {
  return Number((process.hrtime.bigint() - _hrStart) / 1000n);
}

// ─── AudioDSP ────────────────────────────────────────────────────────────────
class AudioDSP {
  static SR = 48000;
  static DC_R = 0.9995;
  static HP_FC = 80;
  static LP_FC = 8000;
  static SHELF_FC      = 1000;
  static SHELF_GAIN_DB = 4;
  static GATE_THRESHOLD_DB = -50;
  static GATE_ATTACK_MS    = 10;
  static GATE_RELEASE_MS   = 80;
  static COMP_THRESHOLD_DB = -18;
  static COMP_RATIO        = 4;
  static COMP_ATTACK_MS    = 5;
  static COMP_RELEASE_MS   = 150;
  static COMP_KNEE_DB      = 6;
  static MAKEUP_DB         = 6;
  static LIMIT_THRESHOLD   = 0.891;

  constructor() {
    const sr = AudioDSP.SR;
    this._dcX = 0; this._dcY = 0;
    this._hp   = AudioDSP._butterHP(AudioDSP.HP_FC, sr);
    this._hpS  = { x1:0, x2:0, y1:0, y2:0 };
    this._lp   = AudioDSP._butterLP(AudioDSP.LP_FC, sr);
    this._lpS  = { x1:0, x2:0, y1:0, y2:0 };
    this._shelf  = AudioDSP._highShelf(AudioDSP.SHELF_FC, AudioDSP.SHELF_GAIN_DB, sr);
    this._shelfS = { x1:0, x2:0, y1:0, y2:0 };
    this._gateGain    = 0;
    this._gateAttCoef = AudioDSP._tc(AudioDSP.GATE_ATTACK_MS,  sr);
    this._gateRelCoef = AudioDSP._tc(AudioDSP.GATE_RELEASE_MS, sr);
    this._gateThresh  = AudioDSP._dbToLin(AudioDSP.GATE_THRESHOLD_DB);
    this._compGrDb    = 0;
    this._compAttCoef = AudioDSP._tc(AudioDSP.COMP_ATTACK_MS,  sr);
    this._compRelCoef = AudioDSP._tc(AudioDSP.COMP_RELEASE_MS, sr);
    this._makeupGain  = AudioDSP._dbToLin(AudioDSP.MAKEUP_DB);
  }

  process(buf) {
    const n = Math.floor(buf.length / 4);
    const out = Buffer.allocUnsafe(n * 4);
    for (let i = 0; i < n; i++) {
      let s = buf.readFloatLE(i * 4);
      const y = s - this._dcX + AudioDSP.DC_R * this._dcY;
      this._dcX = s; this._dcY = y; s = y;
      s = this._biquad(s, this._hp, this._hpS);
      s = this._biquad(s, this._lp, this._lpS);
      s = this._biquad(s, this._shelf, this._shelfS);
      const level = Math.abs(s);
      const open  = level >= this._gateThresh ? 1 : 0;
      this._gateGain += (open ? this._gateAttCoef : this._gateRelCoef) * (open - this._gateGain);
      s *= this._gateGain;
      const inDb = 20 * Math.log10(Math.abs(s) + 1e-30);
      const over = inDb - AudioDSP.COMP_THRESHOLD_DB;
      let targetGr = 0;
      if (over > AudioDSP.COMP_KNEE_DB / 2) {
        targetGr = over * (1 / AudioDSP.COMP_RATIO - 1);
      } else if (over >= -AudioDSP.COMP_KNEE_DB / 2) {
        const k = over + AudioDSP.COMP_KNEE_DB / 2;
        targetGr = (1 / AudioDSP.COMP_RATIO - 1) * (k * k) / (2 * AudioDSP.COMP_KNEE_DB);
      }
      this._compGrDb += (targetGr < this._compGrDb ? this._compAttCoef : this._compRelCoef) * (targetGr - this._compGrDb);
      s *= Math.pow(10, this._compGrDb / 20);
      s *= this._makeupGain;
      if (s >  AudioDSP.LIMIT_THRESHOLD) s =  AudioDSP.LIMIT_THRESHOLD;
      if (s < -AudioDSP.LIMIT_THRESHOLD) s = -AudioDSP.LIMIT_THRESHOLD;
      out.writeFloatLE(s, i * 4);
    }
    return out;
  }

  _biquad(x, c, s) {
    const y = c.b0*x + c.b1*s.x1 + c.b2*s.x2 - c.a1*s.y1 - c.a2*s.y2;
    s.x2 = s.x1; s.x1 = x; s.y2 = s.y1; s.y1 = y;
    return y;
  }
  static _butterHP(fc, sr) {
    const w = Math.tan(Math.PI * fc / sr), n = 1 / (1 + Math.SQRT2 * w + w * w);
    return { b0:n, b1:-2*n, b2:n, a1:2*n*(w*w-1), a2:n*(1-Math.SQRT2*w+w*w) };
  }
  static _butterLP(fc, sr) {
    const w = Math.tan(Math.PI * fc / sr), n = 1 / (1 + Math.SQRT2 * w + w * w);
    return { b0:n*w*w, b1:2*n*w*w, b2:n*w*w, a1:2*n*(w*w-1), a2:n*(1-Math.SQRT2*w+w*w) };
  }
  static _highShelf(fc, gainDb, sr) {
    const A  = Math.pow(10, gainDb / 40);
    const w0 = 2 * Math.PI * fc / sr;
    const cw = Math.cos(w0);
    const al = Math.sin(w0) / 2 * Math.sqrt((A + 1/A) * (1 - 1) + 2);
    const b0 = A*((A+1)+(A-1)*cw+2*Math.sqrt(A)*al);
    const b1 = -2*A*((A-1)+(A+1)*cw);
    const b2 = A*((A+1)+(A-1)*cw-2*Math.sqrt(A)*al);
    const a0 = (A+1)-(A-1)*cw+2*Math.sqrt(A)*al;
    const a1 = 2*((A-1)-(A+1)*cw);
    const a2 = (A+1)-(A-1)*cw-2*Math.sqrt(A)*al;
    return { b0:b0/a0, b1:b1/a0, b2:b2/a0, a1:a1/a0, a2:a2/a0 };
  }
  static _dbToLin(db) { return Math.pow(10, db / 20); }
  static _tc(ms, sr)  { return 1 - Math.exp(-1 / (sr * ms / 1000)); }
}

// ─── Screenshot storage ───────────────────────────────────────────────────────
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

// FIX: Include slotId in each screenshot entry by matching the folder name
// against current slot names. This lets the browser assign screenshots to
// the correct slot immediately on init, without guessing from the device name.
function listAllScreenshots() {
  const results = [];
  try {
    const devices = fs.readdirSync(PICTURES_ROOT, { withFileTypes: true });
    for (const d of devices) {
      if (!d.isDirectory()) continue;
      const devDir = path.join(PICTURES_ROOT, d.name);
      const files  = fs.readdirSync(devDir).filter(f => /\.(png|jpg|jpeg)$/i.test(f));

      // Find which slot currently owns this sanitised device name
      const matchedSlotId = Object.keys(slots).find(
        id => sanitiseName(slots[id].name) === d.name
      );

      for (const f of files) {
        results.push({
          device: d.name,
          name:   f,
          url:    `/screenshots/${encodeURIComponent(d.name)}/${encodeURIComponent(f)}`,
          slotId: matchedSlotId ? parseInt(matchedSlotId) : null,
        });
      }
    }
  } catch (_) {}
  return results;
}

// ─── Jitter Buffer ────────────────────────────────────────────────────────────
class JitterBuffer {
  constructor(sessionId, onFlush) {
    this._id = sessionId;
    this._onFlush = onFlush;
    this._queue = [];
    this._lastSeq = -1;
    this._timer = null;
    this._primed = false;
  }
  push(seq, pcm) {
    if (this._lastSeq >= 0 && seq < this._lastSeq - MAX_SEQ_GAP) {
      this._queue = []; this._lastSeq = -1;
    }
    if (seq <= this._lastSeq && this._lastSeq >= 0) return;
    this._lastSeq = seq;
    let i = this._queue.length;
    while (i > 0 && this._queue[i - 1].seq > seq) i--;
    this._queue.splice(i, 0, { seq, pcm });
    if (this._queue.length > AUDIO_QUEUE_LIMIT) this._queue.shift();
    if (!this._primed && this._queue.length >= JITTER_DEPTH) {
      this._primed = true;
      this._startTimer();
    }
  }
  _startTimer() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      if (this._queue.length === 0) {
        clearInterval(this._timer);
        this._timer = null;
        this._primed = false;
        return;
      }
      this._flush();
    }, AUDIO_FRAME_MS);
  }
  _flush() {
    const item = this._queue.shift();
    if (!item) return;
    const frame = Buffer.allocUnsafe(2 + item.pcm.length);
    frame[0] = 0x04;
    frame[1] = 0x00;
    item.pcm.copy(frame, 2);
    this._onFlush(frame);
  }
  destroy() {
    if (this._timer) clearInterval(this._timer);
    this._queue = [];
  }
}

// ─── Express app ─────────────────────────────────────────────────────────────
const app = express();
app.use(express.static(path.join(__dirname, "public")));
app.use("/screenshots", express.static(PICTURES_ROOT));

app.get("/api/screenshots", (_req, res) => {
  res.json(listAllScreenshots());
});

app.delete("/api/screenshots/:device/:name", (req, res) => {
  const device   = sanitiseName(decodeURIComponent(req.params.device));
  const name     = decodeURIComponent(req.params.name).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  const filePath = path.join(PICTURES_ROOT, device, name);
  if (!filePath.startsWith(PICTURES_ROOT)) {
    return res.status(400).json({ error: "invalid path" });
  }
  try {
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "not found" });
    fs.unlinkSync(filePath);
    broadcastBrowsers(JSON.stringify({ event: "screenshot_deleted", device, name }));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Slot state ───────────────────────────────────────────────────────────────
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

// ─── Ping timer ───────────────────────────────────────────────────────────────
setInterval(() => {
  for (let id = 1; id <= MAX_UNITY; id++) {
    const d = slots[id];
    if (!d.ws || d.ws.readyState !== WebSocket.OPEN) continue;
    d.pingSeq++;
    d.pingSentAt = nowMicros();
    const ping = Buffer.allocUnsafe(3);
    ping[0] = 0x01;
    ping.writeUInt16BE(d.pingSeq & 0xffff, 1);
    d.ws.send(ping, { binary: true });
  }
}, PING_INTERVAL);

// ─── Stats timer ──────────────────────────────────────────────────────────────
setInterval(() => {
  const payload = { event: "stats", slots: {} };
  for (let id = 1; id <= MAX_UNITY; id++) {
    const d = slots[id];
    d.bwBps   = Math.round(d.bytesIn / (STATS_INTERVAL / 1000));
    d.bytesIn = 0;
    payload.slots[id] = {
      connected: d.ws?.readyState === WebSocket.OPEN,
      bwBps:     d.bwBps,
      latencyMs: d.latencyMs,
    };
  }
  broadcastBrowsers(JSON.stringify(payload));
}, STATS_INTERVAL);

// ─── HTTP + HTTPS servers ─────────────────────────────────────────────────────
const httpServer  = http.createServer(app);
const httpsServer = tlsCredentials ? https.createServer(tlsCredentials, app) : null;

// ─── WSS attached to both servers ────────────────────────────────────────────
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

function attachWss(srv) {
  srv.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
}
attachWss(httpServer);
if (httpsServer) attachWss(httpsServer);

// ─── WebSocket connection handler ─────────────────────────────────────────────
wss.on("connection", (ws, req) => {

  ws.once("message", (raw) => {
    let hs;
    try { hs = JSON.parse(raw); } catch { ws.close(); return; }

    // ══════════════════════════════════════════════════════════════════════
    // UNITY CLIENT
    // ══════════════════════════════════════════════════════════════════════
    if (hs.type === "unity") {
      const slotId = Object.keys(slots).find(id => slots[id].ws === null);
      if (!slotId) {
        ws.send(JSON.stringify({ event: "rejected" }));
        ws.close();
        return;
      }

      const d = slots[slotId];
      d.ws = ws;
      d.name = hs.name || `Quest ${slotId}`;
      d.latencyMs = -1; d.bytesIn = 0; d.bwBps = 0;
      console.log(`[Slot ${slotId}] "${d.name}" connected`);

      broadcastBrowsers(JSON.stringify({
        event:  "unity_connected",
        slotId: parseInt(slotId),
        name:   d.name,
      }));

      ws.on("message", (data, isBinary) => {
        if (!isBinary) return;
        d.bytesIn += data.length;

        // 0x01 — Pong
        if (data[0] === 0x01) {
          if (data.length >= 3) {
            const seq = data.readUInt16BE(1);
            if (seq === (d.pingSeq & 0xffff) && d.pingSentAt > 0) {
              d.latencyMs = Math.round((nowMicros() - d.pingSentAt) / 1000);
            }
          }
          return;
        }

        // 0x02 — JPEG stream frame
        if (data[0] === 0x02) {
          const frame = Buffer.allocUnsafe(2 + data.length - 1);
          frame[0] = 0x02;
          frame[1] = parseInt(slotId);
          data.copy(frame, 2, 1);
          for (const c of browserClients) {
            if (c.readyState === WebSocket.OPEN) c.send(frame, { binary: true });
          }
          return;
        }

        // 0x03 — PNG screenshot
        if (data[0] === 0x03) {
          const name = `${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
          const file = path.join(deviceDir(d.name), name);
          fs.writeFile(file, data.slice(1), (err) => {
            if (err) { console.error("screenshot save error:", err); return; }
            const sanitisedDevice = sanitiseName(d.name);
            const url = `/screenshots/${encodeURIComponent(sanitisedDevice)}/${encodeURIComponent(name)}`;
            broadcastBrowsers(JSON.stringify({
              event:  "new_screenshot",
              slotId: parseInt(slotId),
              device: sanitisedDevice,
              name,
              url,
            }));
            const out = Buffer.allocUnsafe(2 + data.length - 1);
            out[0] = 0x03;
            out[1] = parseInt(slotId);
            data.copy(out, 2, 1);
            for (const c of browserClients) {
              if (c.readyState === WebSocket.OPEN) c.send(out, { binary: true });
            }
          });
          return;
        }

        // 0x07 — Chat from Unity
        if (data[0] === 0x07) {
          if (data.length < 3) return;
          const textLen = data.readUInt16BE(1);
          if (data.length < 3 + textLen) return;
          const text = data.slice(3, 3 + textLen).toString("utf8").trim();
          if (!text) return;
          broadcastBrowsers(JSON.stringify({
            event:  "chat_message",
            slotId: parseInt(slotId),
            name:   d.name,
            text,
          }));
          console.log(`[Slot ${slotId}] chat: "${text}"`);
          return;
        }
      });

      ws.on("close", () => {
        d.ws = null;
        console.log(`[Slot ${slotId}] disconnected`);
        broadcastBrowsers(JSON.stringify({
          event:  "unity_disconnected",
          slotId: parseInt(slotId),
        }));
      });

    // ══════════════════════════════════════════════════════════════════════
    // BROWSER CLIENT
    // ══════════════════════════════════════════════════════════════════════
    } else if (hs.type === "browser") {
      browserClients.add(ws);

      const dsp    = new AudioDSP();
      const jitter = new JitterBuffer(req.socket.remoteAddress, (frame) => {
        for (let id = 1; id <= MAX_UNITY; id++) {
          if (slots[id].ws?.readyState === WebSocket.OPEN) {
            slots[id].ws.send(frame, { binary: true });
          }
        }
      });

      // Send current state to newly connected browser
      const initSlots = {};
      for (let id = 1; id <= MAX_UNITY; id++) {
        const d = slots[id];
        initSlots[id] = {
          connected: d.ws?.readyState === WebSocket.OPEN,
          name:      d.name,
          latencyMs: d.latencyMs,
          bwBps:     d.bwBps,
        };
      }
      ws.send(JSON.stringify({
        event:       "init",
        slots:       initSlots,
        screenshots: listAllScreenshots(),
      }));

      ws.on("message", (raw, isBinary) => {

        // ── TEXT: JSON commands ───────────────────────────────────────────
        if (!isBinary) {
          let cmd;
          try { cmd = JSON.parse(raw.toString()); } catch { return; }

          // Screenshot request
          if (cmd.cmd === "screenshot") {
            const id = parseInt(cmd.slotId);
            if (slots[id]?.ws?.readyState === WebSocket.OPEN) {
              console.log(`[Server] Screenshot requested for Slot ${id}`);
              slots[id].ws.send(Buffer.from([0x06]), { binary: true });
            } else {
              console.warn(`[Server] Screenshot failed: Slot ${id} offline`);
            }
            return;
          }

          // Chat message to Unity
          if (cmd.cmd === "chat") {
            const id   = parseInt(cmd.slotId);
            const text = (cmd.text || "").trim().slice(0, 300);
            if (!text) return;
            if (slots[id]?.ws?.readyState === WebSocket.OPEN) {
              const textBuf = Buffer.from(text, "utf8");
              const frame   = Buffer.allocUnsafe(4 + textBuf.length);
              frame[0] = 0x07;
              frame[1] = id;
              frame.writeUInt16BE(textBuf.length, 2);
              textBuf.copy(frame, 4);
              slots[id].ws.send(frame, { binary: true });
            }
            return;
          }

          return;
        }

        // ── BINARY: Audio frame ───────────────────────────────────────────
        const data = Buffer.from(raw);
        if (data[0] !== 0x05) return;
        const seq    = data.length >= 6 ? data.readUInt32BE(2) : 0;
        const rawPcm = data.slice(6);
        if (rawPcm.length < 4) return;
        jitter.push(seq, dsp.process(rawPcm));
      });

      ws.on("close", () => {
        jitter.destroy();
        browserClients.delete(ws);
      });
    }
  });
});

// ─── Start listening ──────────────────────────────────────────────────────────
httpServer.listen(PORT, HOST, () => {
  console.log(`\n  HTTP  -> http://${HOST}:${PORT}   (Unity WebSocket)`);
});

if (httpsServer) {
  httpsServer.listen(HTTPS_PORT, HOST, () => {
    console.log(`  HTTPS -> https://${HOST}:${HTTPS_PORT}  (Browser - open this, accept cert warning once)\n`);
  });
} else {
  console.warn(`\n  HTTPS disabled. Run: npm install selfsigned  then restart.\n`);
}