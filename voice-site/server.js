'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const BRIDGE_SECRET = process.env.BRIDGE_SECRET || '';
const DEFAULT_RANGE = Math.max(4, Math.min(128, Number(process.env.VOICE_RANGE || 32)));
const CLAIM_TTL_MS = 10 * 60 * 1000;
const CLAIM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{8}$/;
const CLAIM_ATTEMPTS_PER_MINUTE = 20;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PCM_BYTES = 320 * 2; // 20 ms of mono, signed 16-bit PCM at 16 kHz.
// Accept Floodgate/Geyser UUIDs too; they can use non-standard version/variant bits.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

if (BRIDGE_SECRET.length < 24) {
  console.error('BRIDGE_SECRET is missing or too short. Set a random secret of at least 24 characters.');
  process.exit(1);
}

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'microphone=(self)');
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

const server = http.createServer(app);
const bridgeWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false });
const voiceWss = new WebSocketServer({ noServer: true, maxPayload: 2048, perMessageDeflate: false });

const pendingClaims = new Map(); // one-time code (or legacy token) -> { uuid, name, expiresAt }
const claimAttempts = new Map(); // IP -> { count, windowStart }
const sessions = new Map();      // browser session -> { uuid, expiresAt }
const players = new Map();       // current in-game positions, supplied by Paper
const clients = new Map();       // player UUID -> browser WebSocket
const micEnabled = new Map();
let bridgeSocket = null;
let currentRange = DEFAULT_RANGE;

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    version: '1.1.1',
    codePairing: true,
    bridgeConnected: Boolean(bridgeSocket && bridgeSocket.readyState === WebSocket.OPEN)
  });
});

function limitClaimAttempts(req, res, next) {
  const now = Date.now();
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  let bucket = claimAttempts.get(ip);
  if (!bucket || now - bucket.windowStart >= 60_000) {
    bucket = { count: 0, windowStart: now };
    claimAttempts.set(ip, bucket);
  }
  bucket.count++;
  if (bucket.count > CLAIM_ATTEMPTS_PER_MINUTE) {
    return res.status(429).json({ error: 'Too many code attempts. Wait one minute and try again.' });
  }
  if (claimAttempts.size > 2000) {
    for (const [key, value] of claimAttempts) {
      if (now - value.windowStart >= 60_000) claimAttempts.delete(key);
    }
  }
  next();
}

app.post('/api/claim', limitClaimAttempts, (req, res) => {
  // New releases use an 8-character code in the URL path. Keep accepting
  // the old token field temporarily so already-issued 1.0.0 links still work.
  const code = typeof req.body?.code === 'string' ? req.body.code.toUpperCase() : '';
  const legacyToken = typeof req.body?.token === 'string' ? req.body.token : '';
  const claimKey = code || legacyToken;
  const claim = pendingClaims.get(claimKey);
  if (!claim || claim.expiresAt < Date.now()) {
    pendingClaims.delete(claimKey);
    return res.status(401).json({ error: 'That code is invalid, expired, or already used. Join the Minecraft server or run /voice link to get a new code.' });
  }

  pendingClaims.delete(claimKey); // Every code/link is single-use.
  const session = crypto.randomBytes(32).toString('base64url');
  sessions.set(session, { uuid: claim.uuid, expiresAt: Date.now() + SESSION_TTL_MS });
  console.log(`Claimed CrossVoice code for ${claim.name}.`);
  return res.json({ session, uuid: claim.uuid, name: claim.name, expiresAt: Date.now() + SESSION_TTL_MS });
});

// A URL such as https://cross-voice.onrender.com/ABCD2345 serves the same app;
// app.js reads the final path segment and claims that one-time code.
app.get('/:code', (req, res, next) => {
  if (!CLAIM_CODE_PATTERN.test(String(req.params.code || '').toUpperCase())) return next();
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

function pruneExpired() {
  const now = Date.now();
  for (const [token, claim] of pendingClaims) {
    if (claim.expiresAt < now) pendingClaims.delete(token);
  }
  for (const [token, session] of sessions) {
    if (session.expiresAt < now) sessions.delete(token);
  }
}

function parseBridgeMessage(raw) {
  let message;
  try {
    message = JSON.parse(raw.toString('utf8'));
  } catch {
    return;
  }

  if (message.type === 'claim') {
    const uuid = String(message.uuid || '');
    const code = String(message.code || '').toUpperCase();
    const legacyToken = String(message.token || '');
    const claimKey = code || legacyToken;
    const validNewCode = CLAIM_CODE_PATTERN.test(code);
    const validLegacyToken = !code && legacyToken.length >= 20 && legacyToken.length <= 128;
    const name = String(message.name || 'Player').slice(0, 32);
    if (!UUID_PATTERN.test(uuid) || (!validNewCode && !validLegacyToken)) return;

    // Only the newest code for a player remains valid. This also invalidates
    // older codes when /voice link is used to issue a replacement.
    for (const [oldKey, oldClaim] of pendingClaims) {
      if (oldClaim.uuid === uuid) pendingClaims.delete(oldKey);
    }
    pendingClaims.set(claimKey, { uuid, name, expiresAt: Date.now() + CLAIM_TTL_MS });
    console.log(`Registered CrossVoice pairing code for ${name}.`);
    if (bridgeSocket && bridgeSocket.readyState === WebSocket.OPEN) {
      bridgeSocket.send(JSON.stringify({ type: 'claim-registered', uuid, code: validNewCode ? code : undefined }));
    }
    pruneExpired();
    return;
  }

  if (message.type === 'remove') {
    const uuid = String(message.uuid || '');
    if (!UUID_PATTERN.test(uuid)) return;
    players.delete(uuid);
    micEnabled.delete(uuid);
    for (const [key, claim] of pendingClaims) {
      if (claim.uuid === uuid) pendingClaims.delete(key);
    }
    const socket = clients.get(uuid);
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'server-status', online: false }));
      socket.close(4004, 'Player left the Minecraft server');
    }
    clients.delete(uuid);
    publishNearbyPlayers();
    return;
  }

  if (message.type === 'positions' && Array.isArray(message.players)) {
    currentRange = Number.isFinite(Number(message.range))
      ? Math.max(4, Math.min(128, Number(message.range)))
      : DEFAULT_RANGE;

    const latest = new Map();
    for (const entry of message.players) {
      const id = String(entry.id || '');
      if (!UUID_PATTERN.test(id)) continue;
      const x = Number(entry.x);
      const y = Number(entry.y);
      const z = Number(entry.z);
      const yaw = Number(entry.yaw);
      if (![x, y, z, yaw].every(Number.isFinite)) continue;
      latest.set(id, {
        id,
        name: String(entry.name || 'Player').slice(0, 32),
        world: String(entry.world || ''),
        x, y, z, yaw,
        muted: entry.muted === true
      });
    }
    players.clear();
    for (const [id, player] of latest) players.set(id, player);
    publishNearbyPlayers();
  }
}

function publishNearbyPlayers() {
  for (const [listenerId, socket] of clients) {
    if (socket.readyState !== WebSocket.OPEN) continue;
    const listener = players.get(listenerId);
    if (!listener) {
      socket.send(JSON.stringify({ type: 'nearby', players: [], range: currentRange, waitingForPlayer: true }));
      continue;
    }

    const nearby = [];
    for (const speaker of players.values()) {
      if (speaker.id === listenerId || speaker.muted || micEnabled.get(speaker.id) !== true) continue;
      if (!speaker.world || speaker.world !== listener.world) continue;
      const dx = speaker.x - listener.x;
      const dy = speaker.y - listener.y;
      const dz = speaker.z - listener.z;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (distance > currentRange) continue;

      const yaw = listener.yaw * Math.PI / 180;
      const rightX = Math.cos(yaw);
      const rightZ = Math.sin(yaw);
      const pan = distance < 0.001 ? 0 : Math.max(-1, Math.min(1, (dx * rightX + dz * rightZ) / distance));
      const attenuation = Math.max(0.06, 1 - distance / currentRange);
      nearby.push({ id: speaker.id, name: speaker.name, distance, pan, attenuation });
    }

    socket.send(JSON.stringify({ type: 'nearby', players: nearby, range: currentRange, waitingForPlayer: false }));
  }
}

function uuidToBytes(uuid) {
  return Buffer.from(uuid.replaceAll('-', ''), 'hex');
}

function isNear(a, b) {
  if (!a || !b || !a.world || a.world !== b.world) return false;
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return (dx * dx + dy * dy + dz * dz) <= currentRange * currentRange;
}

function handleVoiceSocket(ws, session) {
  const uuid = session.uuid;
  const existing = clients.get(uuid);
  if (existing && existing !== ws && existing.readyState === WebSocket.OPEN) {
    existing.close(4001, 'A newer CrossVoice tab connected');
  }
  clients.set(uuid, ws);
  micEnabled.set(uuid, false);
  ws.send(JSON.stringify({ type: 'ready', uuid, range: currentRange }));
  publishNearbyPlayers();

  let lastFrameAt = 0;
  let recentFrames = 0;
  let frameWindowStart = Date.now();

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const now = Date.now();
      if (now - frameWindowStart >= 1000) {
        frameWindowStart = now;
        recentFrames = 0;
      }
      recentFrames++;
      if (recentFrames > 60 || data.length !== PCM_BYTES) return;
      if (micEnabled.get(uuid) !== true) return;

      const speaker = players.get(uuid);
      if (!speaker || speaker.muted) return;
      if (now - lastFrameAt < 10) return;
      lastFrameAt = now;

      const packet = Buffer.concat([uuidToBytes(uuid), Buffer.from(data)]);
      for (const [listenerId, listenerSocket] of clients) {
        if (listenerId === uuid || listenerSocket.readyState !== WebSocket.OPEN) continue;
        const listener = players.get(listenerId);
        if (isNear(speaker, listener)) {
          listenerSocket.send(packet, { binary: true });
        }
      }
      return;
    }

    let message;
    try {
      message = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    if (message.type === 'mic') {
      micEnabled.set(uuid, message.enabled === true);
      if (message.enabled !== true) {
        // The website stops sending PCM when the microphone is switched off.
      }
      publishNearbyPlayers();
    }
  });

  ws.on('close', () => {
    if (clients.get(uuid) === ws) {
      clients.delete(uuid);
      micEnabled.set(uuid, false);
      publishNearbyPlayers();
    }
  });
  ws.on('error', () => {
    if (clients.get(uuid) === ws) {
      clients.delete(uuid);
      micEnabled.set(uuid, false);
    }
  });
}

server.on('upgrade', (req, socket, head) => {
  const requestUrl = new URL(req.url, 'http://localhost');

  if (requestUrl.pathname === '/bridge') {
    const authorization = req.headers.authorization || '';
    if (authorization !== `Bearer ${BRIDGE_SECRET}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    bridgeWss.handleUpgrade(req, socket, head, (ws) => bridgeWss.emit('connection', ws, req));
    return;
  }

  if (requestUrl.pathname === '/voice') {
    const sessionToken = requestUrl.searchParams.get('session') || '';
    const session = sessions.get(sessionToken);
    if (!session || session.expiresAt < Date.now()) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    voiceWss.handleUpgrade(req, socket, head, (ws) => voiceWss.emit('connection', ws, session));
    return;
  }

  socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  socket.destroy();
});

bridgeWss.on('connection', (ws) => {
  if (bridgeSocket && bridgeSocket !== ws && bridgeSocket.readyState === WebSocket.OPEN) {
    bridgeSocket.close(4002, 'Paper bridge reconnected');
  }
  // Treat every new bridge as a fresh game session so old coordinates cannot keep routing voice.
  players.clear();
  micEnabled.clear();
  for (const [playerId, browserSocket] of clients) {
    if (browserSocket.readyState === WebSocket.OPEN) {
      browserSocket.send(JSON.stringify({ type: 'server-status', online: false }));
      browserSocket.close(4004, 'Minecraft server bridge reconnected');
    }
    clients.delete(playerId);
  }
  bridgeSocket = ws;
  console.log('Paper bridge connected.');

  ws.on('message', (data, isBinary) => {
    if (!isBinary) parseBridgeMessage(data);
  });
  ws.on('close', () => {
    if (bridgeSocket === ws) {
      bridgeSocket = null;
      players.clear();
      micEnabled.clear();
      for (const [playerId, browserSocket] of clients) {
        if (browserSocket.readyState === WebSocket.OPEN) {
          browserSocket.send(JSON.stringify({ type: 'server-status', online: false }));
          browserSocket.close(4004, 'Minecraft server bridge disconnected');
        }
        clients.delete(playerId);
      }
      publishNearbyPlayers();
    }
    console.log('Paper bridge disconnected.');
  });
  ws.on('error', (error) => console.error('Paper bridge socket error:', error.message));
});

voiceWss.on('connection', (ws, session) => handleVoiceSocket(ws, session));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`CrossVoice listening on port ${PORT}; proximity range ${DEFAULT_RANGE} blocks.`);
});

function shutdown() {
  for (const socket of clients.values()) socket.close(1001, 'Voice service restarting');
  if (bridgeSocket) bridgeSocket.close(1001, 'Voice service restarting');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
