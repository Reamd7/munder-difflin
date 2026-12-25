#!/usr/bin/env node
'use strict';
/**
 * md-remote-worker.cjs — Zero-dependency outbound Remote Worker Daemon (Scheme B).
 *
 * Connects outbound over WebSocket (RFC-6455, pure Node.js built-ins) to Munder Difflin's
 * RemoteWorkerGateway so machines WITHOUT an SSH server (or behind NAT/firewalls —
 * Windows PCs, laptops, Mac Minis, Linux boxes) can host first-class Agent CLIs.
 *
 * Usage:
 *   node md-remote-worker.cjs --url ws://<control-host>:17891/remote/ws --token <token> [--cwd <dir>] [--once]
 *   (or env MD_REMOTE_URL / MD_REMOTE_TOKEN / MD_REMOTE_CWD)
 */
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const KNOWN_CLIS = [
  'claude', 'codex', 'agy', 'omp', 'devin', 'opencode',
  'pi', 'gemini', 'grok', 'kimi', 'qwen', 'copilot', 'cursor-agent'
];

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        out[k] = next;
        i += 1;
      } else {
        out[k] = 'true';
      }
    }
  }
  return out;
}

function expandTilde(p) {
  if (!p || typeof p !== 'string') return os.homedir();
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function isSafeBinName(cmd) {
  return /^[A-Za-z0-9._+-]+$/.test(cmd);
}

function discoverVersionManagerBinDirs(home) {
  const dirs = [];
  if (process.platform === 'win32') {
    if (process.env.NVM_SYMLINK) dirs.push(process.env.NVM_SYMLINK);
    dirs.push(
      path.join(home, '.local', 'share', 'mise', 'shims'),
      path.join(home, '.volta', 'bin')
    );
    return dirs.filter(Boolean);
  }
  try {
    const nvmRoot = path.join(home, '.nvm', 'versions', 'node');
    if (fs.existsSync(nvmRoot)) {
      const versions = fs.readdirSync(nvmRoot).sort((a, b) => {
        const pa = a.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
        const pb = b.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
        for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
          const diff = (pb[i] || 0) - (pa[i] || 0);
          if (diff !== 0) return diff;
        }
        return b.localeCompare(a);
      });
      for (const v of versions) {
        const binDir = path.join(nvmRoot, v, 'bin');
        if (fs.existsSync(binDir)) dirs.push(binDir);
      }
    }
  } catch { /* ignore */ }
  dirs.push(
    path.join(home, '.local', 'share', 'mise', 'shims'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
    path.join(home, '.fnm', 'aliases', 'default', 'bin')
  );
  return dirs;
}

function extraBinDirs() {
  const home = os.homedir();
  const vmDirs = discoverVersionManagerBinDirs(home);
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    return [
      ...vmDirs,
      path.join(appData, 'npm'),
      path.join(localAppData, 'Tern', 'omp', 'bin'),
      path.join(localAppData, 'agy', 'bin'),
      path.join(localAppData, 'Programs', 'claude'),
      path.join(localAppData, 'Programs', 'devin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.local', 'bin'),
      path.join(home, '.claude', 'local')
    ].filter(Boolean);
  }
  return [
    ...vmDirs,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.kimi-code', 'bin'),
    path.join(home, '.grok', 'bin')
  ];
}

function resolveBin(cmd) {
  if (!cmd) return null;
  if (cmd.includes('/') || cmd.includes('\\')) {
    return fs.existsSync(cmd) ? cmd : null;
  }
  if (!isSafeBinName(cmd)) return null;
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const dirs = [...pathDirs, ...extraBinDirs()];
  const exts = process.platform === 'win32'
    ? (cmd.toLowerCase().endsWith('.exe') || cmd.toLowerCase().endsWith('.cmd') ? [''] : ['.exe', '.cmd', '.bat', '.com', ''])
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch { /* not found */ }
    }
  }
  return null;
}

function detectInstalledClis() {
  const found = [];
  for (const name of KNOWN_CLIS) {
    if (resolveBin(name)) found.push(name);
  }
  return found;
}

// ─── MD-SecureLink v1 (Zero-Dependency Noise-Lite E2E Encryption) ───────────
const WORKER_VERSION = '1.1.0';
const WORKER_CAPABILITIES = ['pty.sessionId', 'pty.replace'];

function slSha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function slFormatFingerprint(spkiDer) {
  return 'SHA256:' + crypto.createHash('sha256').update(spkiDer).digest('base64url');
}

function slNormalizePin(pin) {
  const s = String(pin || '').trim();
  if (!s) return '';
  if (/^sha256:/i.test(s)) return 'SHA256:' + s.slice(7).trim();
  return 'SHA256:' + s;
}

function slVerifyPin(spkiDer, expectedPin) {
  const norm = slNormalizePin(expectedPin);
  if (!norm) return false;
  const actual = slFormatFingerprint(spkiDer);
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(norm, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function slCredentialKeyId(tokenHashHex) {
  return crypto.createHash('sha256')
    .update(`md-remote/1 key-id:${String(tokenHashHex).trim().toLowerCase()}`, 'utf8')
    .digest('base64url')
    .slice(0, 24);
}

function slGenerateEphemeralX25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const publicKeyDer = publicKey.export({ format: 'der', type: 'spki' });
  return { privateKey, publicKey, publicKeyDer, publicKeyB64: publicKeyDer.toString('base64') };
}

function slImportX25519Pub(spkiB64) {
  const der = Buffer.from(String(spkiB64 || ''), 'base64');
  if (der.length < 32 || der.length > 128) throw new Error('Invalid peer X25519 public key length');
  const publicKey = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  if (publicKey.asymmetricKeyType !== 'x25519') throw new Error('Peer key is not X25519');
  return { publicKey, der };
}

function slDh(privateKey, publicKey) {
  const shared = crypto.diffieHellman({ privateKey, publicKey });
  let acc = 0;
  for (let i = 0; i < shared.length; i += 1) acc |= shared[i];
  if (shared.length !== 32 || acc === 0) throw new Error('Invalid X25519 shared secret');
  return shared;
}

function slMakeNonce12(salt8, seq) {
  const nonce = Buffer.alloc(12);
  salt8.copy(nonce, 0, 0, 8);
  const seqBuf = Buffer.alloc(8);
  seqBuf.writeBigUInt64BE(BigInt(seq), 0);
  for (let i = 0; i < 8; i += 1) nonce[4 + i] ^= seqBuf[i];
  return nonce;
}

function slDeriveWorkerChannel({ wHello, gHello, tokenHashHex, dh1, dh2, dh3 }) {
  const tokenHashBytes = Buffer.from(tokenHashHex, 'hex');
  const psk = Buffer.from(
    crypto.hkdfSync('sha256', tokenHashBytes, Buffer.alloc(0), Buffer.from(`md-remote/1 psk:${wHello.keyId}`, 'utf8'), 32)
  );
  const canonical = JSON.stringify([
    'md-remote/1',
    wHello.v,
    wHello.authKind,
    wHello.keyId,
    wHello.deviceId || '',
    wHello.eph,
    wHello.nonce,
    gHello.eph,
    gHello.static,
    gHello.nonce
  ]);
  const transcriptHash = crypto.createHash('sha256').update(canonical, 'utf8').digest();
  const ikm = dh3 ? Buffer.concat([dh1, dh2, dh3, psk]) : Buffer.concat([dh1, dh2, psk]);
  const material = Buffer.from(
    crypto.hkdfSync('sha256', ikm, transcriptHash, Buffer.from('md-remote/1 session', 'utf8'), 80)
  );
  const sendKey = material.subarray(0, 32);
  const recvKey = material.subarray(32, 64);
  const sendSalt = material.subarray(64, 72);
  const recvSalt = material.subarray(72, 80);
  const sasDigest = crypto.createHash('sha256')
    .update(Buffer.concat([Buffer.from('md-remote/1 sas', 'utf8'), transcriptHash]))
    .digest();
  const sasNum = String(sasDigest.readUInt32BE(0) % 1_000_000).padStart(6, '0');
  const sasCode = `${sasNum.slice(0, 3)}-${sasNum.slice(3)}`;

  let sendSeq = 0;
  let recvSeq = 0;
  return {
    sasCode,
    seal(payload) {
      const seq = sendSeq;
      const nonce = slMakeNonce12(sendSalt, seq);
      const aad = Buffer.from(`md-remote/1 rec:w2g:${seq}`, 'utf8');
      const cipher = crypto.createCipheriv('aes-256-gcm', sendKey, nonce);
      cipher.setAAD(aad);
      const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final()]);
      const tag = cipher.getAuthTag();
      sendSeq = seq + 1;
      return { type: 'enc', seq, ct: Buffer.concat([ct, tag]).toString('base64') };
    },
    open(envelope) {
      if (!envelope || envelope.type !== 'enc') throw new Error('Expected encrypted envelope');
      const seq = envelope.seq;
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq !== recvSeq) {
        throw new Error(`Replay or out-of-order frame (expected ${recvSeq}, got ${seq})`);
      }
      const raw = Buffer.from(String(envelope.ct || ''), 'base64');
      if (raw.length < 16) throw new Error('Ciphertext too short');
      const ct = raw.subarray(0, raw.length - 16);
      const tag = raw.subarray(raw.length - 16);
      const nonce = slMakeNonce12(recvSalt, seq);
      const aad = Buffer.from(`md-remote/1 rec:g2w:${seq}`, 'utf8');
      const decipher = crypto.createDecipheriv('aes-256-gcm', recvKey, nonce);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
      const parsed = JSON.parse(pt.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid decrypted payload');
      }
      recvSeq = seq + 1;
      return parsed;
    }
  };
}

function slGenerateStaticX25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const privateKeyDer = privateKey.export({ format: 'der', type: 'pkcs8' });
  const publicKeyDer = publicKey.export({ format: 'der', type: 'spki' });
  return {
    privateKey,
    publicKey,
    privateKeyDerB64: privateKeyDer.toString('base64'),
    publicKeyDerB64: publicKeyDer.toString('base64')
  };
}

function slImportX25519Priv(pkcs8B64) {
  const der = Buffer.from(String(pkcs8B64 || ''), 'base64');
  const privateKey = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  if (privateKey.asymmetricKeyType !== 'x25519') throw new Error('Device key is not X25519');
  return privateKey;
}

function defaultCredFilePath(wsUrl) {
  const slug = slSha256Hex(String(wsUrl || '')).slice(0, 16);
  return path.join(os.homedir(), '.munder-worker', 'devices', `${slug}.json`);
}

function loadDeviceCredential(credPath) {
  try {
    if (!credPath || !fs.existsSync(credPath)) return null;
    const raw = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    if (
      !raw
      || typeof raw !== 'object'
      || typeof raw.deviceId !== 'string'
      || typeof raw.deviceSecret !== 'string'
      || typeof raw.devicePrivateKeyDerB64 !== 'string'
      || typeof raw.devicePublicKeyDerB64 !== 'string'
    ) {
      return null;
    }
    const privateKey = slImportX25519Priv(raw.devicePrivateKeyDerB64);
    return {
      machineId: typeof raw.machineId === 'string' ? raw.machineId : '',
      deviceId: raw.deviceId,
      deviceSecret: raw.deviceSecret,
      devicePrivateKeyDerB64: raw.devicePrivateKeyDerB64,
      devicePublicKeyDerB64: raw.devicePublicKeyDerB64,
      gatewayFingerprint: typeof raw.gatewayFingerprint === 'string' ? raw.gatewayFingerprint : '',
      enrolledFromTokenHash: typeof raw.enrolledFromTokenHash === 'string' ? raw.enrolledFromTokenHash : '',
      privateKey
    };
  } catch {
    return null;
  }
}

function saveDeviceCredential(credPath, record) {
  const dir = path.dirname(credPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); } catch { /* ignore */ }
  }
  const serialized = {
    version: 1,
    machineId: record.machineId,
    deviceId: record.deviceId,
    deviceSecret: record.deviceSecret,
    devicePrivateKeyDerB64: record.devicePrivateKeyDerB64,
    devicePublicKeyDerB64: record.devicePublicKeyDerB64,
    gatewayFingerprint: record.gatewayFingerprint,
    enrolledFromTokenHash: record.enrolledFromTokenHash || '',
    wsUrl: record.wsUrl || '',
    enrolledAt: Date.now()
  };
  fs.writeFileSync(credPath, JSON.stringify(serialized, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(credPath, 0o600); } catch { /* ignore */ }
  }
}

function knownGatewaysPath() {
  return path.join(os.homedir(), '.munder-worker', 'known-gateways.json');
}

function readKnownGatewayPin(wsUrl) {
  try {
    const data = JSON.parse(fs.readFileSync(knownGatewaysPath(), 'utf8'));
    if (data && typeof data === 'object' && typeof data[wsUrl] === 'string') return data[wsUrl];
  } catch { /* none yet */ }
  return null;
}

function writeKnownGatewayPin(wsUrl, fp) {
  try {
    const file = knownGatewaysPath();
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let data = {};
    try {
      const existing = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (existing && typeof existing === 'object') data = existing;
    } catch { /* start fresh */ }
    data[wsUrl] = fp;
    fs.writeFileSync(file, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    }
  } catch { /* non-fatal */ }
}

// ─── Minimal RFC-6455 WebSocket Client (Zero Dependencies) ──────────────────
function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf), 'utf8');
  const len = payload.length;
  const mask = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, masked]);
}

function connectWebSocket(wsUrl, opts, handlers) {
  const parsed = new URL(wsUrl);
  const isTls = parsed.protocol === 'wss:';
  const transport = isTls ? https : http;
  const key = crypto.randomBytes(16).toString('base64');
  const expectedAccept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  const headers = {
    'Connection': 'Upgrade',
    'Upgrade': 'websocket',
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': key
  };
  if (opts && opts.plain && opts.token) {
    headers['Authorization'] = `Bearer ${opts.token}`;
  }

  const reqOpts = {
    hostname: parsed.hostname,
    port: parsed.port || (isTls ? 443 : 80),
    path: parsed.pathname + parsed.search,
    method: 'GET',
    headers
  };

  if (isTls && opts && opts.tlsPin) {
    const pinAgent = new https.Agent({ keepAlive: false });
    pinAgent.createConnection = (connOpts, onCreate) => {
      let settled = false;
      const done = (err, sock) => {
        if (settled) return;
        settled = true;
        onCreate(err, sock);
      };
      const sock = tls.connect({
        host: connOpts.host || parsed.hostname,
        port: Number(connOpts.port || parsed.port || 443),
        servername: net.isIP(parsed.hostname) ? undefined : parsed.hostname,
        rejectUnauthorized: false
      });
      sock.setTimeout(15_000, () => {
        const err = new Error('TLS handshake timeout');
        sock.destroy(err);
        done(err);
      });
      sock.once('secureConnect', () => {
        sock.setTimeout(0);
        const cert = sock.getPeerCertificate(true);
        if (!cert || !Buffer.isBuffer(cert.raw) || !slVerifyPin(cert.raw, opts.tlsPin)) {
          const actual = cert && Buffer.isBuffer(cert.raw) ? slFormatFingerprint(cert.raw) : 'none';
          const err = new Error(`TLS certificate pin mismatch (expected ${slNormalizePin(opts.tlsPin)}, got ${actual})`);
          err.code = 'MD_TLS_PIN_MISMATCH';
          sock.destroy(err);
          done(err);
          return;
        }
        done(null, sock);
      });
      sock.once('error', (err) => done(err));
    };
    reqOpts.agent = pinAgent;
  }

  const req = transport.request(reqOpts);
  req.setTimeout(15_000, () => {
    req.destroy(new Error('WebSocket upgrade timeout'));
  });

  let closed = false;
  let socketRef = null;
  let pingTimer = null;

  const finishClose = (reason) => {
    if (closed) return;
    closed = true;
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    handlers.onClose?.(reason);
  };

  req.on('upgrade', (res, socket, head) => {
    req.setTimeout(0);
    const accept = res.headers['sec-websocket-accept'];
    if (accept !== expectedAccept) {
      socket.destroy();
      finishClose('Invalid WebSocket accept header');
      return;
    }
    socketRef = socket;
    socket.setNoDelay(true);

    let buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragOpcode = 0;
    let fragChunks = [];

    const sendRaw = (opcode, data) => {
      if (closed || !socketRef || socketRef.destroyed) return false;
      try {
        socketRef.write(encodeWsFrame(opcode, data));
        return true;
      } catch {
        return false;
      }
    };

    const client = {
      sendJson(obj) {
        return sendRaw(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
      },
      close() {
        sendRaw(0x8, Buffer.alloc(0));
        try { socketRef?.end(); } catch { /* ignore */ }
      }
    };

    const processFrames = () => {
      while (buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buffer.length < 10) return;
          len = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + len) return;
        const payload = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + len));
        if (masked) {
          const m = buffer.subarray(offset, offset + 4);
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= m[i & 3];
        }
        buffer = buffer.subarray(offset + maskLen + len);

        if (opcode === 0x8) {
          client.close();
          finishClose('Server closed WebSocket');
          return;
        }
        if (opcode === 0x9) {
          sendRaw(0xA, payload);
          continue;
        }
        if (opcode === 0xA) {
          continue;
        }
        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            if (opcode === 0x1) {
              try { handlers.onMessage?.(JSON.parse(payload.toString('utf8')), client); } catch { /* ignore malformed */ }
            }
          } else {
            fragOpcode = opcode;
            fragChunks = [payload];
          }
        } else if (opcode === 0x0 && fragChunks.length > 0) {
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks);
            fragChunks = [];
            if (fragOpcode === 0x1) {
              try { handlers.onMessage?.(JSON.parse(full.toString('utf8')), client); } catch { /* ignore malformed */ }
            }
          }
        }
      }
    };

    const rawPingInterval = Number(process.env.MD_WORKER_PING_INTERVAL_MS);
    const pingIntervalMs = Number.isFinite(rawPingInterval) && rawPingInterval > 0
      ? Math.min(Math.max(50, rawPingInterval), 300_000)
      : 15_000;
    const rawPingTimeout = Number(process.env.MD_WORKER_PING_TIMEOUT_MS);
    const pingTimeoutMs = Number.isFinite(rawPingTimeout) && rawPingTimeout > 0
      ? Math.min(Math.max(pingIntervalMs + 50, rawPingTimeout), 900_000)
      : 45_000;
    // Count consecutive unanswered pings rather than comparing wall-clock Date.now(),
    // so system sleep or NTP clock jumps always get a fresh post-wake probe ping first.
    const maxMissedPings = Math.max(1, Math.ceil(pingTimeoutMs / pingIntervalMs));
    let unansweredPings = 0;

    socket.on('data', (chunk) => {
      unansweredPings = 0;
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      processFrames();
    });
    socket.on('close', () => finishClose('Socket closed'));
    socket.on('error', (err) => finishClose(err.message));

    pingTimer = setInterval(() => {
      if (unansweredPings >= maxMissedPings) {
        try { socketRef?.destroy(); } catch { /* ignore */ }
        finishClose('Ping timeout (no pong from gateway)');
        return;
      }
      unansweredPings += 1;
      if (!sendRaw(0x9, Buffer.from('ping'))) {
        try { socketRef?.destroy(); } catch { /* ignore */ }
        finishClose('Ping send failed');
      }
    }, pingIntervalMs);
    if (typeof pingTimer.unref === 'function') pingTimer.unref();

    handlers.onOpen?.(client);
    if (buffer.length > 0) processFrames();
  });

  req.on('response', (res) => {
    req.setTimeout(0);
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => {
      const msg = Buffer.concat(chunks).toString('utf8').slice(0, 200);
      finishClose(`HTTP ${res.statusCode}: ${msg}`);
    });
  });
  req.on('error', (err) => {
    if (err && err.code === 'MD_TLS_PIN_MISMATCH') {
      handlers.onTlsPinMismatch?.(err.message);
    }
    finishClose(err.message);
  });
  req.end();
}

// ─── Remote PTY / Process Tree Manager ──────────────────────────────────────
let optionalNodePty = null;
try { optionalNodePty = require('node-pty'); } catch { optionalNodePty = null; }

const PYTHON_PTY_HELPER = `
import os, sys, pty, select, signal, struct, fcntl, termios, subprocess, json, time, errno
cfg = json.loads(sys.argv[1])
master, slave = pty.openpty()
cols, rows = int(cfg.get("cols", 100)), int(cfg.get("rows", 30))
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

class _StopHelper(BaseException):
    pass

def _on_signal(_signum, _frame):
    raise _StopHelper()

for _sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
    try:
        signal.signal(_sig, _on_signal)
    except Exception:
        pass

proc = None
stop_requested = False

def _is_transient(exc):
    return isinstance(exc, (BlockingIOError, InterruptedError)) or getattr(exc, "errno", None) in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR)

def _kill_child_tree(force_pg=False):
    for _s in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        try:
            signal.signal(_s, signal.SIG_IGN)
        except Exception:
            pass
    if proc is None:
        return
    if not force_pg and proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except Exception:
        try:
            if proc.poll() is None:
                proc.terminate()
        except Exception:
            pass
    deadline = time.monotonic() + 0.5
    while proc.poll() is None and time.monotonic() < deadline:
        time.sleep(0.05)
    if force_pg or proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            try:
                if proc.poll() is None:
                    proc.kill()
            except Exception:
                pass

ctl_fd = 3
ctl_open = True
ctl_buf = b""
write_buf = bytearray()
try:
    proc = subprocess.Popen(
        [cfg["command"]] + cfg.get("args", []),
        cwd=cfg["cwd"],
        stdin=slave, stdout=slave, stderr=slave,
        start_new_session=True,
        close_fds=True
    )
    os.close(slave)
    slave = -1
    try:
        os.set_blocking(master, False)
        os.set_blocking(0, False)
        os.set_blocking(ctl_fd, False)
    except Exception:
        pass
    while True:
        rlist = [master] + ([0] if len(write_buf) < 65536 else []) + ([ctl_fd] if ctl_open else [])
        wlist = [master] if write_buf else []
        try:
            r, w, _ = select.select(rlist, wlist, [], 0.2)
        except _StopHelper:
            raise
        except InterruptedError:
            continue
        except Exception:
            break
        if master in w and write_buf:
            try:
                written = os.write(master, write_buf[:8192])
                if written > 0:
                    del write_buf[:written]
            except OSError as exc:
                if not _is_transient(exc):
                    break
        if master in r:
            try:
                data = os.read(master, 8192)
                if not data:
                    break
                os.write(1, data)
            except OSError as exc:
                if not _is_transient(exc):
                    break
        if 0 in r:
            try:
                inp = os.read(0, 8192)
                if not inp:
                    stop_requested = True
                    break
                write_buf.extend(inp)
                if write_buf:
                    try:
                        written = os.write(master, write_buf[:8192])
                        if written > 0:
                            del write_buf[:written]
                    except OSError as wexc:
                        if not _is_transient(wexc):
                            break
            except OSError as exc:
                if not _is_transient(exc):
                    stop_requested = True
                    break
        if ctl_open and ctl_fd in r:
            try:
                c = os.read(ctl_fd, 4096)
                if not c:
                    ctl_open = False
                else:
                    ctl_buf += c
                    while b"\\n" in ctl_buf:
                        line, ctl_buf = ctl_buf.split(b"\\n", 1)
                        try:
                            msg = json.loads(line.decode("utf-8"))
                            if msg.get("type") == "resize":
                                fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", int(msg["rows"]), int(msg["cols"]), 0, 0))
                                os.killpg(proc.pid, signal.SIGWINCH)
                        except Exception:
                            pass
            except OSError as exc:
                if not _is_transient(exc):
                    ctl_open = False
        if proc.poll() is not None:
            try:
                while True:
                    data = os.read(master, 8192)
                    if not data:
                        break
                    os.write(1, data)
            except OSError:
                pass
            break
except _StopHelper:
    stop_requested = True
finally:
    if slave >= 0:
        try:
            os.close(slave)
        except Exception:
            pass
    if proc is not None:
        if not stop_requested and proc.poll() is None:
            try:
                proc.wait(timeout=0.5)
            except Exception:
                pass
        _kill_child_tree(force_pg=stop_requested)
    try:
        os.close(master)
    except Exception:
        pass
rc = proc.wait() if proc is not None else 0
if rc is None:
    rc = 0
elif rc < 0:
    rc = 128 + (-rc)
sys.exit(rc)
`;

function killProcessTree(pid, child) {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', () => { /* already gone */ });
      killer.unref?.();
    } catch { /* already gone */ }
  } else {
    try { process.kill(-pid, 'SIGTERM'); } catch {
      try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
    }
    const timer = setTimeout(() => {
      if (child && child.exitCode !== null) return;
      try { process.kill(-pid, 'SIGKILL'); } catch {
        try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }, 1500);
    if (typeof timer.unref === 'function') timer.unref();
    if (child && typeof child.once === 'function') {
      child.once('exit', () => clearTimeout(timer));
    }
  }
}

function decodeWindowsCmdShim(resolvedPath) {
  if (process.platform !== 'win32') return null;
  const lower = resolvedPath.toLowerCase();
  if (!lower.endsWith('.cmd') && !lower.endsWith('.bat')) return null;
  try {
    const txt = fs.readFileSync(resolvedPath, 'utf8');
    if (txt.length > 8192 || txt.includes('\0')) return null;
    const dir = path.dirname(resolvedPath);
    const m = /"%_prog%"\s+"([^"]+\.(?:c|m)?js)"\s+%\*/i.exec(txt)
      || /node(?:\.exe)?"?\s+"([^"]+\.(?:c|m)?js)"\s+%\*/i.exec(txt);
    if (!m) return null;
    const rawScript = m[1].replace(/%~dp0/gi, dir + path.sep).replace(/%dp0%/gi, dir + path.sep);
    const script = path.normalize(rawScript);
    if (!fs.existsSync(script)) return null;
    return { file: process.execPath, prependArgs: [script] };
  } catch {
    return null;
  }
}

function spawnRemoteProcess(opts, onData, onExit) {
  const { command, args, cwd, env, cols, rows } = opts;
  const resolved = resolveBin(command) || command;

  // Tier 1: real node-pty if installed on the remote machine
  if (optionalNodePty && typeof optionalNodePty.spawn === 'function') {
    const shim = decodeWindowsCmdShim(resolved);
    const file = shim ? shim.file : resolved;
    const spawnArgs = shim ? [...shim.prependArgs, ...args] : args;
    const proc = optionalNodePty.spawn(file, spawnArgs, {
      name: 'xterm-256color',
      cols: cols || 100,
      rows: rows || 30,
      cwd,
      env
    });
    let procExited = false;
    const exitListeners = [];
    proc.onData(onData);
    proc.onExit(({ exitCode, signal }) => {
      procExited = true;
      for (const fn of exitListeners.splice(0)) { try { fn(); } catch { /* ignore */ } }
      onExit(exitCode ?? 0, signal);
    });
    const procGuard = {
      get exitCode() { return procExited ? 0 : null; },
      once(_ev, fn) { if (procExited) fn(); else exitListeners.push(fn); }
    };
    return {
      pid: proc.pid,
      exited: () => procExited,
      write: (d) => proc.write(d),
      resize: (c, r) => proc.resize(c, r),
      kill: () => {
        killProcessTree(proc.pid, procGuard);
        try { proc.kill(); } catch { /* ignore */ }
      }
    };
  }

  // Tier 2: POSIX python3 kernel PTY wrapper (full TTY + resize!)
  if (process.platform !== 'win32') {
    const py3 = resolveBin('python3');
    if (py3) {
      const cfg = JSON.stringify({ command: resolved, args, cwd, cols: cols || 100, rows: rows || 30 });
      const child = spawn(py3, ['-u', '-c', PYTHON_PTY_HELPER, cfg], {
        cwd,
        env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe']
      });
      child.stdin?.on('error', () => { /* ignore EPIPE on dying helper */ });
      child.stdio[3]?.on('error', () => { /* ignore EPIPE on dying helper */ });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      let exitEmitted = false;
      const emitExitOnce = (code, sig) => {
        if (exitEmitted) return;
        exitEmitted = true;
        onExit(code, sig);
      };
      child.on('close', (code, sig) => emitExitOnce(code ?? 0, sig ? 1 : undefined));
      child.on('error', (err) => {
        onData(`\r\n[remote-worker] spawn error: ${err.message}\r\n`);
        emitExitOnce(1);
      });
      return {
        pid: child.pid || 0,
        exited: () => exitEmitted || child.exitCode !== null,
        write: (d) => { try { child.stdin.write(d); } catch { /* closed */ } },
        resize: (c, r) => {
          try {
            const ctl = child.stdio[3];
            if (ctl && typeof ctl.write === 'function') {
              ctl.write(JSON.stringify({ type: 'resize', cols: c, rows: r }) + '\n');
            }
          } catch { /* closed */ }
        },
        kill: () => {
          try { child.stdin?.end(); } catch { /* closed */ }
          killProcessTree(child.pid, child);
        }
      };
    }
  }

  // Tier 3: Zero-dependency child_process fallback (Windows / bare Node)
  let file = resolved;
  let spawnArgs = args;
  let useShell = false;
  if (process.platform === 'win32') {
    const shim = decodeWindowsCmdShim(resolved);
    if (shim) {
      file = shim.file;
      spawnArgs = [...shim.prependArgs, ...args];
    } else if (/\.(cmd|bat)$/i.test(resolved)) {
      useShell = true;
    }
  }
  const child = spawn(file, spawnArgs, {
    cwd,
    env: { ...env, FORCE_COLOR: '1', TERM: 'xterm-256color' },
    windowsHide: true,
    shell: useShell,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe']
  });
  child.stdin?.on('error', () => { /* ignore EPIPE on dying child */ });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  let exitEmitted = false;
  const emitExitOnce = (code, sig) => {
    if (exitEmitted) return;
    exitEmitted = true;
    onExit(code, sig);
  };
  child.on('close', (code, sig) => emitExitOnce(code ?? 0, sig ? 1 : undefined));
  child.on('error', (err) => {
    onData(`\r\n[remote-worker] spawn error: ${err.message}\r\n`);
    emitExitOnce(1);
  });
  return {
    pid: child.pid || 0,
    exited: () => exitEmitted || child.exitCode !== null,
    write: (d) => {
      try {
        const normalized = d === '\r' ? '\n' : d.replace(/\r(?!\n)/g, '\n');
        child.stdin.write(normalized);
      } catch { /* closed */ }
    },
    resize: () => { /* pipe fallback has no TIOCSWINSZ */ },
    kill: () => {
      try { child.stdin?.end(); } catch { /* closed */ }
      killProcessTree(child.pid, child);
    }
  };
}

// ─── Remote Repo Verify & Diff Helpers ──────────────────────────────────────
const VERIFY_MASK_PATTERNS = [
  /\|\|\s*true\b/i,
  /\|\|\s*:(?:\s|$|[;&)])/i,
  /;\s*true\b/i,
  /;\s*:(?:\s|$|[;&)])/i,
  /\|\|\s*exit\s+0\b/i,
  /;\s*exit\s+0\b/i,
  /&\s*exit\s+0\b/i,
  /(?<!\|)\|\s*(?:head|tail|cat|tee|grep|sed|awk|more|less)\b/i
];

function detectRemoteVerifyCommands(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return [];
  const cmds = [];
  const pkgPath = path.join(cwd, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const scripts = (pkg && pkg.scripts) || {};
      const pm = fs.existsSync(path.join(cwd, 'pnpm-lock.yaml'))
        ? 'pnpm'
        : fs.existsSync(path.join(cwd, 'yarn.lock'))
          ? 'yarn'
          : 'npm';
      const tcName = scripts.typecheck ? 'typecheck' : (scripts['type-check'] ? 'type-check' : null);
      if (tcName && typeof scripts[tcName] === 'string' && !/\bwatch\b/i.test(scripts[tcName])) {
        cmds.push(`${pm} run ${tcName}`);
      }
      if (
        typeof scripts.test === 'string'
        && scripts.test.trim()
        && !/no test specified/i.test(scripts.test)
        && !/\bwatch\b/i.test(scripts.test)
        && !/^\s*vitest\s*$/i.test(scripts.test)
      ) {
        cmds.push(`${pm} test`);
      }
      if (cmds.length > 0) return cmds;
    } catch { /* ignore */ }
  }
  if (fs.existsSync(path.join(cwd, 'Cargo.toml'))) return ['cargo check'];
  if (fs.existsSync(path.join(cwd, 'go.mod'))) return ['go test ./...'];
  if (fs.existsSync(path.join(cwd, 'pyproject.toml')) || fs.existsSync(path.join(cwd, 'pytest.ini'))) return ['pytest'];
  return [];
}

function runOneRemoteVerify(cwd, command, timeoutMs) {
  for (const re of VERIFY_MASK_PATTERNS) {
    if (re.test(command)) {
      return Promise.resolve({
        command,
        exitCode: 126,
        ok: false,
        durationMs: 0,
        outputTail: 'Verify-on-Stop rejected command: shell exit-code masking detected',
        maskedRejected: true
      });
    }
  }
  const started = Date.now();
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const bin = isWin ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
    const args = isWin ? ['/d', '/s', '/c', `"${command}"`] : ['-c', command];
    let tail = '';
    let timedOut = false;
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    const append = (s) => {
      tail += s;
      if (tail.length > 12_000) tail = tail.slice(tail.length - 12_000);
    };
    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        env: { ...process.env, CI: '1' },
        windowsHide: true,
        ...(isWin ? { windowsVerbatimArguments: true } : {}),
        detached: !isWin,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (e) {
      finish({ command, exitCode: 127, ok: false, durationMs: Date.now() - started, outputTail: e.message || String(e) });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, Math.max(1000, timeoutMs));
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (err) => {
      clearTimeout(timer);
      finish({ command, exitCode: 127, ok: false, durationMs: Date.now() - started, outputTail: `${tail}\n${err.message}`.trim() });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({
        command,
        exitCode: timedOut ? null : (typeof code === 'number' ? code : 1),
        ok: !timedOut && code === 0,
        durationMs: Date.now() - started,
        outputTail: timedOut ? `${tail}\n[Verify-on-Stop] Timed out after ${timeoutMs}ms`.trim() : tail.trim(),
        ...(timedOut ? { timedOut: true } : {})
      });
    });
  });
}

async function runRemoteRepoVerify(cwd, rawCommands, timeoutMs) {
  if (!cwd || !fs.existsSync(cwd)) {
    throw new Error(`Remote workspace does not exist: ${cwd}`);
  }
  const commands = rawCommands.length === 1 && rawCommands[0] === '__AUTO__'
    ? detectRemoteVerifyCommands(cwd)
    : rawCommands;
  const results = [];
  for (const cmd of commands) {
    results.push(await runOneRemoteVerify(cwd, cmd, timeoutMs));
  }
  return results;
}

function runRemoteGit(cwd, args, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    let child;
    try {
      child = spawn('git', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      finish({ ok: false, stdout: '', stderr: e.message || String(e) });
      return;
    }
    const timer = setTimeout(() => {
      killProcessTree(child.pid);
      finish({ ok: false, stdout, stderr: 'git timed out' });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c) => { if (stdout.length < 1024 * 1024) stdout += c; });
    child.stderr?.on('data', (c) => { if (stderr.length < 256 * 1024) stderr += c; });
    child.on('error', (err) => { clearTimeout(timer); finish({ ok: false, stdout, stderr: err.message }); });
    child.on('close', (code) => { clearTimeout(timer); finish({ ok: code === 0, stdout, stderr }); });
  });
}

async function collectRemoteRepoDiff(cwd) {
  const baseSnap = {
    workspaceCwd: cwd,
    remoteMachineId: null,
    branch: null,
    baseBranch: null,
    headSha: null,
    isWorktree: false,
    mainRepoRoot: null,
    dirty: false,
    aheadCount: 0,
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
    truncated: false
  };
  if (!cwd || !fs.existsSync(cwd)) return baseSnap;
  const inside = await runRemoteGit(cwd, ['rev-parse', '--is-inside-work-tree'], 8000);
  if (!inside.ok || inside.stdout.trim() !== 'true') return baseSnap;

  const [br, sha, top, common, st] = await Promise.all([
    runRemoteGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], 8000),
    runRemoteGit(cwd, ['rev-parse', 'HEAD'], 8000),
    runRemoteGit(cwd, ['rev-parse', '--show-toplevel'], 8000),
    runRemoteGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 8000),
    runRemoteGit(cwd, ['status', '--porcelain=v1'], 8000)
  ]);

  const branchRaw = br.ok ? br.stdout.trim() : null;
  const branch = branchRaw && branchRaw !== 'HEAD' ? branchRaw : null;
  const headSha = sha.ok ? sha.stdout.trim() : null;
  const topLevel = top.ok ? top.stdout.trim() : cwd;
  const commonDir = common.ok ? common.stdout.trim() : '';
  const mainRepoRoot = commonDir ? (commonDir.replace(/[\\/]\.git[\\/]?$/, '') || commonDir) : topLevel;
  const isWorktree = path.resolve(topLevel).toLowerCase() !== path.resolve(mainRepoRoot).toLowerCase();
  const dirty = st.ok && st.stdout.trim().length > 0;

  const diffTarget = headSha ? 'HEAD' : '--cached';
  const [numstat, nameStatus, diffRes, untracked] = await Promise.all([
    runRemoteGit(cwd, ['diff', '--numstat', diffTarget]),
    runRemoteGit(cwd, ['diff', '--name-status', diffTarget]),
    runRemoteGit(cwd, ['diff', '--no-color', diffTarget]),
    runRemoteGit(cwd, ['ls-files', '--others', '--exclude-standard'])
  ]);

  const statusMap = new Map();
  if (nameStatus.ok) {
    for (const line of nameStatus.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const cols = line.split('\t');
      const code = (cols[0] || 'M')[0].toUpperCase();
      const status = code === 'A' ? 'added' : code === 'D' ? 'deleted' : (code === 'R' || code === 'C') ? 'renamed' : 'modified';
      if ((code === 'R' || code === 'C') && cols.length >= 3) {
        statusMap.set(cols[2], { status, oldPath: cols[1] });
      } else if (cols.length >= 2) {
        statusMap.set(cols[1], { status });
      }
    }
  }

  const diffByFile = new Map();
  if (diffRes.ok && diffRes.stdout.trim()) {
    for (const part of diffRes.stdout.split(/^diff --git /m)) {
      if (!part.trim()) continue;
      const full = `diff --git ${part}`;
      const firstLine = full.split(/\r?\n/, 1)[0] || '';
      const m = /^diff --git (?:"a\/(.+?)"|a\/(.+?)) (?:"b\/(.+?)"|b\/(.+?))$/.exec(firstLine);
      const key = m ? (m[3] || m[4] || m[1] || m[2]) : null;
      if (key) diffByFile.set(key, full);
    }
  }

  const files = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let totalChars = 0;
  let truncated = false;

  if (numstat.ok) {
    for (const line of numstat.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const binary = parts[0] === '-' || parts[1] === '-';
      const additions = binary ? 0 : (parseInt(parts[0], 10) || 0);
      const deletions = binary ? 0 : (parseInt(parts[1], 10) || 0);
      const filePath = parts.slice(2).join('\t').replace(/^.*=>\s*/, '').replace(/[{}]/g, '');
      const stInfo = statusMap.get(filePath);
      let d = diffByFile.get(filePath) || '';
      let fTrunc = false;
      if (d.length > 32_000) { d = d.slice(0, 32_000) + '\n... (diff truncated)'; fTrunc = true; }
      if (totalChars + d.length > 180_000) { d = '(snapshot truncated)'; fTrunc = true; truncated = true; }
      totalChars += d.length;
      totalAdditions += additions;
      totalDeletions += deletions;
      files.push({
        path: filePath,
        ...(stInfo?.oldPath ? { oldPath: stInfo.oldPath } : {}),
        status: stInfo?.status || 'modified',
        additions,
        deletions,
        diff: d,
        ...(binary ? { binary: true } : {}),
        ...(fTrunc ? { truncated: true } : {})
      });
    }
  }

  if (untracked.ok) {
    const seen = new Set(files.map((f) => f.path));
    for (const rel of untracked.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      if (seen.has(rel)) continue;
      try {
        const abs = path.join(cwd, rel);
        const buf = fs.readFileSync(abs);
        const binary = buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
        if (binary) {
          files.push({ path: rel, status: 'added', additions: 0, deletions: 0, diff: `Binary file (${buf.length} bytes)`, binary: true });
          continue;
        }
        const fTrunc = buf.length > 24_000;
        const lines = (fTrunc ? buf.subarray(0, 24_000) : buf).toString('utf8').split(/\r?\n/);
        let d = `diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => '+' + l).join('\n')}`;
        if (totalChars + d.length > 180_000) { d = '(snapshot truncated)'; truncated = true; }
        totalChars += d.length;
        totalAdditions += lines.length;
        files.push({ path: rel, status: 'added', additions: lines.length, deletions: 0, diff: d, ...(fTrunc ? { truncated: true } : {}) });
      } catch { /* skip unreadable */ }
    }
  }

  return {
    workspaceCwd: cwd,
    remoteMachineId: null,
    branch,
    baseBranch: null,
    headSha,
    isWorktree,
    mainRepoRoot,
    dirty,
    aheadCount: 0,
    files,
    totalAdditions,
    totalDeletions,
    truncated
  };
}

// ─── Remote Filesystem Browsing Helpers (fs.listDir / fs.mkdir) ─────────────
const MAX_DIR_ENTRIES = 1000;

function listRemoteDir(rawPath, showHidden, fallbackCwd) {
  const homeRaw = os.homedir();
  let home = homeRaw;
  try { home = fs.realpathSync(homeRaw); } catch { /* keep raw */ }

  const requested = typeof rawPath === 'string' && rawPath.trim()
    ? rawPath.trim()
    : (fallbackCwd || home);
  let target = path.resolve(expandTilde(requested));
  try {
    target = fs.realpathSync(target);
  } catch { /* let statSync surface the concrete error */ }

  let st;
  try {
    st = fs.statSync(target);
  } catch (err) {
    throw new Error(`Directory does not exist or is inaccessible: ${target} (${err && err.code ? err.code : String(err)})`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Path is not a directory: ${target}`);
  }

  let dirents;
  try {
    dirents = fs.readdirSync(target, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Failed to read directory ${target}: ${err && err.message ? err.message : String(err)}`);
  }

  const entries = [];
  for (const ent of dirents) {
    if (!showHidden && ent.name.startsWith('.')) continue;
    const fullPath = path.join(target, ent.name);
    let isDir = ent.isDirectory();
    if (!isDir && ent.isSymbolicLink()) {
      try { isDir = fs.statSync(fullPath).isDirectory(); } catch { isDir = false; }
    }
    if (!isDir) continue;
    let isGitRepo = false;
    try { isGitRepo = fs.existsSync(path.join(fullPath, '.git')); } catch { isGitRepo = false; }
    entries.push({
      name: ent.name,
      path: fullPath,
      isDir: true,
      isGitRepo
    });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const parentCandidate = path.dirname(target);
  const parent = parentCandidate && parentCandidate !== target ? parentCandidate : null;

  return {
    cwd: target,
    parent,
    home,
    platform: process.platform,
    entries: entries.length > MAX_DIR_ENTRIES ? entries.slice(0, MAX_DIR_ENTRIES) : entries
  };
}

function mkdirRemoteDir(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('Directory path is required');
  }
  const trimmed = rawPath.trim();
  if (/[\x00-\x1f]/.test(trimmed)) {
    throw new Error('Directory path contains invalid control characters');
  }
  const expanded = expandTilde(trimmed);
  const target = path.resolve(expanded);
  try {
    const existing = fs.statSync(target);
    if (!existing.isDirectory()) {
      throw new Error(`Path exists and is not a directory: ${target}`);
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  fs.mkdirSync(target, { recursive: true });
  let finalPath = target;
  try { finalPath = fs.realpathSync(target); } catch { /* keep resolved target */ }
  return { path: finalPath };
}

// ─── Remote Workspace-Confined Filesystem Ops (fs.ws*) ───────────────────────
const WS_MAX_READ_BYTES = 2 * 1024 * 1024;
const WS_MAX_BINARY_BYTES = 10 * 1024 * 1024;
const WS_SEARCH_MAX_FILE_BYTES = 1024 * 1024;
const WS_SEARCH_SNIFF_BYTES = 8192;
const WS_SEARCH_MAX_LINE_CHARS = 400;
const WS_SEARCH_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'out', 'build', 'coverage', '.next', '.nuxt',
  '.cache', '.turbo', '.parcel-cache', '__pycache__', '.venv', 'venv',
  '.mypy_cache', '.pytest_cache', 'target', 'vendor', 'Pods', '.gradle', '.dart_tool'
]);
const WS_IMAGE_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif'
};

function wsBadName(rel) {
  if (typeof rel !== 'string' || !rel || !rel.trim()) return 'name is empty';
  if (rel.includes('\0')) return 'name contains a null byte';
  if (rel.length > 1024) return 'name is too long';
  const parts = rel.split(/[\\/]/).filter(Boolean);
  if (!parts.length) return 'name is empty';
  for (const p of parts) {
    if (p === '.' || p === '..') return 'name contains a path segment that is not a name';
    if (p.trim() !== p) return 'name starts or ends with a space';
  }
  return null;
}

function wsSafeResolve(rawRoot, rawRel) {
  if (typeof rawRoot !== 'string' || !rawRoot.trim() || rawRoot.includes('\0')) return null;
  if (typeof rawRel !== 'string' || rawRel.includes('\0')) return null;
  const expandedRoot = expandTilde(rawRoot.trim());
  const absRoot = path.resolve(expandedRoot);
  const relClean = rawRel.replace(/\\/g, '/');
  const absPath = path.isAbsolute(relClean) ? path.normalize(relClean) : path.resolve(absRoot, relClean);
  const relLex = path.relative(absRoot, absPath);
  if (relLex.startsWith('..') || path.isAbsolute(relLex)) return null;
  let realRoot;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch {
    return null;
  }
  let probe = absPath;
  const tail = [];
  let canonical = null;
  for (;;) {
    try {
      const real = fs.realpathSync(probe);
      const full = tail.length ? path.resolve(real, ...tail) : real;
      const r = path.relative(realRoot, full);
      if (r.startsWith('..') || path.isAbsolute(r)) return null;
      canonical = full;
      break;
    } catch (e) {
      if (!e || e.code !== 'ENOENT') return null;
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      tail.unshift(path.basename(probe));
      probe = parent;
    }
  }
  if (!canonical) return null;
  // Refuse dangling/unexpanded symlink components below realRoot
  let cur = realRoot;
  for (const part of path.relative(realRoot, canonical).split(path.sep).filter(Boolean)) {
    cur = path.resolve(cur, part);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return null;
    } catch (e) {
      if (e && e.code === 'ENOENT') break;
      return null;
    }
  }
  return { realRoot, abs: canonical };
}

function handleWorkspaceFsOp(op, p) {
  const payload = p && typeof p === 'object' ? p : {};

  if (op === 'fs.wsStatAbs') {
    const raw = typeof payload.path === 'string' ? payload.path : '';
    if (!raw || raw.length > 4096 || raw.includes('\0')) {
      return { exists: false, isFile: false, path: '' };
    }
    const expanded = expandTilde(raw.trim());
    if (!path.isAbsolute(expanded)) return { exists: false, isFile: false, path: raw };
    const abs = path.resolve(expanded);
    try {
      const st = fs.statSync(abs);
      return { exists: true, isFile: st.isFile(), path: abs };
    } catch {
      return { exists: false, isFile: false, path: abs };
    }
  }

  const root = typeof payload.root === 'string' ? payload.root : '';
  const rel = typeof payload.rel === 'string' ? payload.rel : '';

  if (op === 'fs.wsListDir') {
    const res = wsSafeResolve(root, rel);
    if (!res) return { ok: false, error: 'path escapes root' };
    try {
      const names = fs.readdirSync(res.abs);
      const entries = names.map((name) => {
        try {
          const s = fs.statSync(path.join(res.abs, name));
          return { name, isDir: s.isDirectory(), size: s.size, mtime: s.mtimeMs };
        } catch {
          return { name, isDir: false, size: 0, mtime: 0 };
        }
      });
      entries.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)));
      return { ok: true, entries, path: res.abs };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  if (op === 'fs.wsReadFile') {
    const res = wsSafeResolve(root, rel);
    if (!res) return { ok: false, error: 'path escapes root' };
    try {
      const s = fs.statSync(res.abs);
      if (!s.isFile()) return { ok: false, error: 'not a regular file' };
      if (s.size > WS_MAX_READ_BYTES) {
        return { ok: false, error: `file too large (${(s.size / 1024 / 1024).toFixed(1)} MB)` };
      }
      const buf = fs.readFileSync(res.abs);
      if (buf.includes(0)) return { ok: false, error: 'binary file (not displayable)' };
      return { ok: true, content: buf.toString('utf8'), path: res.abs, size: s.size };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  if (op === 'fs.wsReadBinary') {
    const res = wsSafeResolve(root, rel);
    if (!res) return { ok: false, error: 'path escapes root' };
    try {
      const s = fs.statSync(res.abs);
      if (!s.isFile()) return { ok: false, error: 'not a regular file' };
      if (s.size > WS_MAX_BINARY_BYTES) {
        return { ok: false, error: `file too large (${(s.size / 1024 / 1024).toFixed(1)} MB)` };
      }
      const buf = fs.readFileSync(res.abs);
      if (buf.byteLength > WS_MAX_BINARY_BYTES) {
        return { ok: false, error: 'file grew past the size limit while reading' };
      }
      const ext = path.extname(res.abs).toLowerCase();
      return {
        ok: true,
        base64: buf.toString('base64'),
        mime: WS_IMAGE_MIMES[ext] || 'application/octet-stream',
        path: res.abs,
        size: s.size
      };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  if (op === 'fs.wsWriteFile') {
    if (typeof payload.content !== 'string') return { ok: false, error: 'invalid content' };
    const res = wsSafeResolve(root, rel);
    if (!res) return { ok: false, error: 'path escapes root' };
    try {
      fs.writeFileSync(res.abs, payload.content, 'utf8');
      return { ok: true, path: res.abs };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  if (op === 'fs.wsMkdir') {
    const bad = wsBadName(rel);
    if (bad) return { ok: false, error: bad };
    const res = wsSafeResolve(root, rel);
    if (!res) return { ok: false, error: 'path escapes root' };
    try {
      fs.mkdirSync(res.abs, { recursive: false });
      return { ok: true, path: res.abs, rel };
    } catch (e) {
      if (e && e.code === 'EEXIST') return { ok: false, error: 'already exists' };
      if (e && e.code === 'ENOENT') return { ok: false, error: 'the folder above it does not exist' };
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  if (op === 'fs.wsCreateFile') {
    const bad = wsBadName(rel);
    if (bad) return { ok: false, error: bad };
    const res = wsSafeResolve(root, rel);
    if (!res) return { ok: false, error: 'path escapes root' };
    try {
      const fd = fs.openSync(res.abs, 'wx');
      fs.closeSync(fd);
      return { ok: true, path: res.abs, rel };
    } catch (e) {
      if (e && e.code === 'EEXIST') return { ok: false, error: 'already exists' };
      if (e && e.code === 'ENOENT') return { ok: false, error: 'the folder above it does not exist' };
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  if (op === 'fs.wsRename') {
    const fromRel = typeof payload.from === 'string' ? payload.from : '';
    const toRel = typeof payload.to === 'string' ? payload.to : '';
    const bad = wsBadName(fromRel) || wsBadName(toRel);
    if (bad) return { ok: false, error: bad };
    const fromRes = wsSafeResolve(root, fromRel);
    const toRes = wsSafeResolve(root, toRel);
    if (!fromRes || !toRes) return { ok: false, error: 'path escapes root' };
    if (fromRes.abs === toRes.abs) return { ok: true, path: toRes.abs, rel: toRel };
    try {
      fs.statSync(toRes.abs);
      return { ok: false, error: 'already exists' };
    } catch { /* free */ }
    try {
      fs.statSync(path.dirname(toRes.abs));
    } catch {
      return { ok: false, error: 'the folder above it does not exist' };
    }
    try {
      fs.renameSync(fromRes.abs, toRes.abs);
      return { ok: true, path: toRes.abs, rel: toRel };
    } catch (e) {
      if (e && e.code === 'ENOENT') return { ok: false, error: 'not found' };
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  if (op === 'fs.wsDelete') {
    if (!rel.trim() || rel.includes('\0')) return { ok: false, error: 'invalid args' };
    const res = wsSafeResolve(root, rel);
    if (!res) return { ok: false, error: 'path escapes root' };
    if (res.abs === res.realRoot) return { ok: false, error: 'that is the workspace itself' };
    try {
      fs.rmSync(res.abs, { recursive: true, force: false });
      return { ok: true, path: res.abs };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  if (op === 'fs.wsSearch') {
    const query = typeof payload.query === 'string' ? payload.query : '';
    const opts = payload.opts && typeof payload.opts === 'object' ? payload.opts : {};
    const rootRes = wsSafeResolve(root, '');
    if (!rootRes) return { ok: false, error: 'path escapes root' };
    if (!query) return { ok: true, hits: [], truncated: false, filesScanned: 0 };
    const flags = opts.caseSensitive ? 'g' : 'gi';
    let source = opts.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (opts.wholeWord) source = `\\b(?:${source})\\b`;
    let matcher;
    try {
      matcher = new RegExp(source, flags);
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : 'bad pattern' };
    }
    const maxHits = Math.min(Math.max(Number(opts.maxHits) || 500, 1), 5000);
    const deadline = Date.now() + Math.min(Math.max(Number(opts.timeBudgetMs) || 5000, 250), 30_000);
    const hits = [];
    let filesScanned = 0;
    let truncated = false;
    const walk = (dirAbs, dirRel) => {
      if (truncated) return;
      let dirents;
      try {
        dirents = fs.readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of dirents) {
        if (truncated) return;
        if (Date.now() > deadline) { truncated = true; return; }
        const childRel = dirRel ? `${dirRel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (WS_SEARCH_SKIP_DIRS.has(e.name)) continue;
          walk(path.join(dirAbs, e.name), childRel);
          continue;
        }
        if (!e.isFile()) continue;
        let buf;
        try {
          const st = fs.statSync(path.join(dirAbs, e.name));
          if (st.size > WS_SEARCH_MAX_FILE_BYTES) continue;
          buf = fs.readFileSync(path.join(dirAbs, e.name));
        } catch {
          continue;
        }
        if (buf.subarray(0, WS_SEARCH_SNIFF_BYTES).includes(0)) continue;
        filesScanned += 1;
        const lines = buf.toString('utf8').split('\n');
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i];
          matcher.lastIndex = 0;
          let m;
          while ((m = matcher.exec(line)) !== null) {
            hits.push({
              rel: childRel,
              line: i + 1,
              col: m.index + 1,
              text: line.length > WS_SEARCH_MAX_LINE_CHARS ? `${line.slice(0, WS_SEARCH_MAX_LINE_CHARS)}…` : line,
              length: m[0].length
            });
            if (hits.length >= maxHits) { truncated = true; return; }
            if (m[0].length === 0) matcher.lastIndex += 1;
          }
        }
      }
    };
    walk(rootRes.abs, '');
    return { ok: true, hits, truncated, filesScanned };
  }

  return { ok: false, error: `unsupported workspace fs op: ${op}` };
}

function runGitReadOnly(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true
  });
  if (res.error) return { ok: false, stdout: '', error: res.error.message || String(res.error) };
  if (res.status !== 0) {
    return { ok: false, stdout: String(res.stdout || ''), error: String(res.stderr || '').trim() || `git exited ${res.status}` };
  }
  return { ok: true, stdout: String(res.stdout || '') };
}

function handleWorkspaceGitOp(op, p) {
  const payload = p && typeof p === 'object' ? p : {};
  const rawCwd = typeof payload.cwd === 'string' ? payload.cwd.trim() : '';
  if (!rawCwd || rawCwd.includes('\0')) return { ok: false, error: 'invalid cwd' };
  const cwd = path.resolve(expandTilde(rawCwd));
  if (!fs.existsSync(cwd)) {
    return op === 'git.wsIsRepo' ? { ok: true, isRepo: false } : { ok: false, error: `directory not found: ${cwd}` };
  }

  if (op === 'git.wsIsRepo') {
    const r = runGitReadOnly(cwd, ['rev-parse', '--is-inside-work-tree']);
    return { ok: true, isRepo: r.ok && r.stdout.trim() === 'true' };
  }

  if (op === 'git.wsBranch') {
    const r = runGitReadOnly(cwd, ['symbolic-ref', '--short', 'HEAD']);
    if (r.ok) return { ok: true, current: r.stdout.trim() || null, detached: false };
    const sha = runGitReadOnly(cwd, ['rev-parse', '--short', 'HEAD']);
    if (sha.ok) return { ok: true, current: sha.stdout.trim() || null, detached: true };
    return { ok: false, error: sha.error || r.error || 'git branch failed' };
  }

  if (op === 'git.wsStatus') {
    const r = runGitReadOnly(cwd, ['status', '--porcelain=v1', '-uall']);
    if (!r.ok) return { ok: false, error: r.error || 'git status failed' };
    const staged = [];
    const unstaged = [];
    const untracked = [];
    for (const line of r.stdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const x = line[0];
      const y = line[1];
      let file = line.slice(3);
      if (file.includes(' -> ')) file = file.split(' -> ').pop() || file;
      if (x === '?' && y === '?') {
        untracked.push(file);
        continue;
      }
      if (x !== ' ' && x !== '?') staged.push({ path: file, index: x, worktree: y });
      if (y !== ' ' && y !== '?') unstaged.push({ path: file, index: x, worktree: y });
    }
    return { ok: true, staged, unstaged, untracked };
  }

  if (op === 'git.wsLog') {
    const count = Math.min(500, Math.max(1, Number(payload.n) || 50));
    const fmt = '%H%x1f%h%x1f%P%x1f%s%x1f%an%x1f%at%x1f%D%x1e';
    const r = runGitReadOnly(cwd, ['log', '--all', `--max-count=${count}`, '--topo-order', `--format=${fmt}`]);
    if (!r.ok) {
      if (/does not have any commits/i.test(r.error || '')) return { ok: true, commits: [] };
      return { ok: false, error: r.error || 'git log failed' };
    }
    const commits = r.stdout
      .split('\x1e')
      .map((rec) => rec.trim())
      .filter(Boolean)
      .map((rec) => {
        const [sha, shortSha, parentsStr, subject, author, timeStr, refsStr] = rec.split('\x1f');
        const parents = parentsStr ? parentsStr.split(' ').filter(Boolean) : [];
        const refs = refsStr
          ? refsStr.split(',').map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/^HEAD -> /, ''))
          : [];
        return { sha, shortSha, parents, subject, author, time: Number(timeStr) || 0, refs };
      });
    return { ok: true, commits };
  }

  if (op === 'git.wsBranches') {
    const r = runGitReadOnly(cwd, ['branch', '-a', '--format=%(HEAD)%09%(refname:short)%09%(refname)']);
    if (!r.ok) return { ok: false, error: r.error || 'git branches failed' };
    const local = [];
    const remote = [];
    let current = null;
    for (const line of r.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [head, shortName, fullRef] = line.split('\t');
      if (!shortName) continue;
      if (head === '*') current = shortName;
      if (fullRef && fullRef.startsWith('refs/remotes/')) {
        if (!shortName.endsWith('/HEAD')) remote.push(shortName);
      } else {
        local.push(shortName);
      }
    }
    return { ok: true, local, remote, current };
  }

  if (op === 'git.wsAheadBehind') {
    const up = runGitReadOnly(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (!up.ok) return { ok: true, ahead: 0, behind: 0, upstream: null };
    const upstream = up.stdout.trim() || null;
    const lr = runGitReadOnly(cwd, ['rev-list', '--left-right', '--count', 'HEAD...@{u}']);
    if (!lr.ok) return { ok: true, ahead: 0, behind: 0, upstream };
    const [aStr, bStr] = lr.stdout.trim().split(/\s+/);
    return { ok: true, ahead: Number(aStr) || 0, behind: Number(bStr) || 0, upstream };
  }

  return { ok: false, error: `unsupported workspace git op: ${op}` };
}

// ─── Main Daemon Runtime ────────────────────────────────────────────────────
async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const wsUrl = cli.url || process.env.MD_REMOTE_URL || '';
  const token = cli.token || process.env.MD_REMOTE_TOKEN || '';
  const pinArg = cli.pin || process.env.MD_REMOTE_PIN || '';
  const tlsPinArg = cli['tls-pin'] || process.env.MD_REMOTE_TLS_PIN || '';
  const machineArg = cli.machine || process.env.MD_REMOTE_MACHINE || '';
  const credFile = cli['cred-file']
    ? expandTilde(cli['cred-file'])
    : (process.env.MD_REMOTE_CRED_FILE ? expandTilde(process.env.MD_REMOTE_CRED_FILE) : (wsUrl ? defaultCredFilePath(wsUrl) : ''));
  const plainMode = cli.plain === 'true';
  const strictPin = cli['strict-pin'] === 'true';
  const defaultCwd = expandTilde(cli.cwd || process.env.MD_REMOTE_CWD || process.cwd());
  const once = cli.once === 'true';

  const savedDeviceCred = !plainMode && credFile ? loadDeviceCredential(credFile) : null;
  const cliTokenHash = token ? slSha256Hex(token.trim()) : '';
  let activeDeviceCred = null;
  if (savedDeviceCred && (!token || (savedDeviceCred.enrolledFromTokenHash && savedDeviceCred.enrolledFromTokenHash === cliTokenHash))) {
    activeDeviceCred = savedDeviceCred;
  }

  if (!wsUrl || (!token && !activeDeviceCred)) {
    console.error('Usage: node md-remote-worker.cjs --url ws://<host>:17891/remote/ws --token <token> [--pin SHA256:<fp>] [--tls-pin SHA256:<fp>] [--cred-file <path>] [--cwd <dir>]');
    process.exit(2);
  }
  if (!plainMode && strictPin && !pinArg && !activeDeviceCred?.gatewayFingerprint) {
    console.error('[munder-remote-worker] ERROR: --pin is required when --strict-pin is enabled');
    process.exit(2);
  }

  const ptyTokens = new Map(); // ptyToken -> { ptyId, agentId }
  const pendingRpc = new Map();
  const sessions = new Map(); // ptyId -> { handle, seq, ring: [], ptyToken }
  const agentsRootDir = path.join(os.homedir(), '.munder-worker', 'agents');
  let activeWs = null;
  let stopping = false;
  let flushingOutbox = false;
  let backoffIdx = 0;
  const BACKOFF_MS = [1000, 2000, 5000, 10000];

  function sendInternalWorkRpc(ws, pathname, body, timeoutMs = 15_000) {
    return new Promise((resolve) => {
      const reqId = `obx-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const timer = setTimeout(() => {
        pendingRpc.delete(reqId);
        resolve({ status: 504, body: { ok: false, error: 'Outbox RPC timeout' } });
      }, timeoutMs);
      pendingRpc.set(reqId, {
        timer,
        onRes: (status, resBody) => resolve({ status, body: resBody })
      });
      const sent = ws.sendJson({
        type: 'work.rpc',
        reqId,
        method: 'POST',
        path: pathname,
        body
      });
      if (!sent) {
        clearTimeout(timer);
        pendingRpc.delete(reqId);
        resolve({ status: 503, body: { ok: false, error: 'WebSocket not open' } });
      }
    });
  }

  async function flushRemoteOutboxes() {
    if (flushingOutbox || !activeWs || stopping) return;
    flushingOutbox = true;
    try {
      if (!fs.existsSync(agentsRootDir)) return;
      const agentDirs = fs.readdirSync(agentsRootDir, { withFileTypes: true }).filter((d) => d.isDirectory());
      for (const d of agentDirs) {
        if (!activeWs || stopping) break;
        const outboxDir = path.join(agentsRootDir, d.name, 'outbox');
        if (!fs.existsSync(outboxDir)) continue;
        const files = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json')).sort();
        if (files.length === 0) continue;
        const sentDir = path.join(outboxDir, '.sent');
        for (const f of files) {
          if (!activeWs || stopping) break;
          const full = path.join(outboxDir, f);
          let parsed;
          try {
            parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
          } catch {
            continue;
          }
          const rawRoute = typeof parsed.mdWorkRoute === 'string' && parsed.mdWorkRoute.startsWith('/work/')
            ? parsed.mdWorkRoute
            : '/work/hive-mail';
          // Remote outbox flush is strictly for mail/report/memory fallback — never privileged hire/skill/org writes.
          if (
            rawRoute === '/work/hire'
            || rawRoute === '/work/skill/write'
            || rawRoute === '/work/org/departments'
            || rawRoute === '/work/org/assign'
          ) continue;
          const route = rawRoute;
          const rpcBody = parsed.mdWorkPayload && typeof parsed.mdWorkPayload === 'object'
            ? parsed.mdWorkPayload
            : {
                from: parsed.from || d.name,
                to: parsed.to || 'god',
                act: parsed.act || 'inform',
                subject: parsed.subject || '',
                body: parsed.body || '',
                conversation: parsed.conversation || undefined,
                requires_reply: Boolean(parsed.requires_reply)
              };
          const out = await sendInternalWorkRpc(activeWs, route, rpcBody, route === '/work/report' ? 60_000 : 15_000);
          if (out.status >= 200 && out.status < 300) {
            try {
              fs.mkdirSync(sentDir, { recursive: true });
              fs.renameSync(full, path.join(sentDir, f));
            } catch { /* ignore */ }
          }
        }
      }
    } catch { /* best-effort flush */ } finally {
      flushingOutbox = false;
    }
  }
  const outboxFlushTimer = setInterval(() => { void flushRemoteOutboxes(); }, 15_000);
  if (typeof outboxFlushTimer.unref === 'function') outboxFlushTimer.unref();

  // Local loopback HTTP proxy so remote child CLIs' `md-work.cjs` & hooks tunnel over WebSocket.
  // Each PTY receives a distinct bearer token bound to its `{ ptyId, agentId }` so no remote
  // child process can impersonate another agent or `god`.
  const localProxy = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const tokenMeta = bearer ? ptyTokens.get(bearer) : null;
    if (!tokenMeta) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (!activeWs) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Control plane WebSocket disconnected' }));
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
      const reqPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      const rpcTimeout = reqPath === '/work/report' ? 120_000 : (reqPath === '/work/hire' ? 60_000 : 15_000);
      const reqId = `rpc-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const timer = setTimeout(() => {
        pendingRpc.delete(reqId);
        res.writeHead(504, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Control plane RPC timeout' }));
      }, rpcTimeout);
      pendingRpc.set(reqId, { res, timer });
      activeWs.sendJson({
        type: 'work.rpc',
        reqId,
        method: req.method || 'POST',
        path: reqPath,
        body,
        ptyId: tokenMeta.ptyId,
        callerId: tokenMeta.agentId
      });
    });
  });

  await new Promise((resolve, reject) => {
    localProxy.once('error', reject);
    localProxy.listen(0, '127.0.0.1', resolve);
  });
  const localPort = localProxy.address().port;
  const localEndpoint = `http://127.0.0.1:${localPort}`;

  function handleControlMessage(msg, ws) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'enc.enrolled') {
      if (
        pendingEnrollKeypair
        && typeof msg.deviceId === 'string'
        && typeof msg.deviceSecret === 'string'
      ) {
        const nextCred = {
          machineId: typeof msg.machineId === 'string' ? msg.machineId : machineArg,
          deviceId: msg.deviceId,
          deviceSecret: msg.deviceSecret,
          devicePrivateKeyDerB64: pendingEnrollKeypair.privateKeyDerB64,
          devicePublicKeyDerB64: pendingEnrollKeypair.publicKeyDerB64,
          gatewayFingerprint: typeof msg.gatewayFingerprint === 'string' ? msg.gatewayFingerprint : '',
          enrolledFromTokenHash: cliTokenHash,
          wsUrl,
          privateKey: pendingEnrollKeypair.privateKey
        };
        activeDeviceCred = nextCred;
        pendingEnrollKeypair = null;
        if (credFile) {
          try {
            saveDeviceCredential(credFile, nextCred);
            console.log(`[munder-remote-worker] enrolled persistent device credential (${nextCred.deviceId}) saved to ${credFile}`);
          } catch (err) {
            console.error(`[munder-remote-worker] warning: failed to save device credential: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      return;
    }

    if (msg.type === 'work.rpc.res' && msg.reqId) {
      const entry = pendingRpc.get(msg.reqId);
      if (entry) {
        clearTimeout(entry.timer);
        pendingRpc.delete(msg.reqId);
        if (typeof entry.onRes === 'function') {
          entry.onRes(msg.status || 200, msg.body ?? {});
        } else if (entry.res) {
          const buf = Buffer.from(JSON.stringify(msg.body ?? {}), 'utf8');
          entry.res.writeHead(msg.status || 200, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(buf.length)
          });
          entry.res.end(buf);
        }
      }
      return;
    }

    if (msg.type === 'node.probe') {
      ws.sendJson({
        type: 'rpc.res',
        reqId: msg.reqId,
        ok: true,
        data: {
          platform: process.platform,
          arch: process.arch,
          hostname: os.hostname(),
          defaultCwd,
          detectedClis: detectInstalledClis(),
          activePtyIds: [...sessions.keys()]
        }
      });
      return;
    }

    if (msg.type === 'pty.spawn') {
      const p = msg.payload || {};
      const ptyId = String(p.ptyId || '');
      const agentId = String(p.agentId || ptyId || 'remote-agent');
      const sessionId = typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : null;
      const replace = p.replace === true;
      if (!ptyId) {
        ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: false, error: 'ptyId required' });
        return;
      }
      if (sessions.has(ptyId) && !replace) {
        ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: false, error: `pty already exists: ${ptyId}` });
        return;
      }
      let sess = null;
      try {
        const targetCwd = expandTilde(p.remoteCwd || defaultCwd);
        if (!fs.existsSync(targetCwd)) {
          ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: false, error: `remote cwd does not exist: ${targetCwd}` });
          return;
        }
        // Validate cwd BEFORE replacing any existing session under the same ptyId.
        if (sessions.has(ptyId)) {
          const prev = sessions.get(ptyId);
          sessions.delete(ptyId);
          if (prev) {
            prev.killed = true;
            if (prev.ptyToken) ptyTokens.delete(prev.ptyToken);
            try { prev.handle?.kill(); } catch { /* ignore */ }
          }
        }
        const isolatedRsi = p.isolatedRsi === true;
        const safeAgent = agentId.replace(/[^A-Za-z0-9._-]/g, '-');
        const agentWorkDir = path.join(agentsRootDir, safeAgent);
        const outboxDir = path.join(agentWorkDir, 'outbox');
        if (!isolatedRsi) fs.mkdirSync(outboxDir, { recursive: true });
        const mdWorkPath = path.join(agentWorkDir, 'md-work.cjs');
        if (!isolatedRsi && typeof p.mdWorkSource === 'string' && p.mdWorkSource.length > 0) {
          fs.writeFileSync(mdWorkPath, p.mdWorkSource, 'utf8');
        }
        const extraArgs = [];
        const hookEnv = {};
        if (!isolatedRsi && Array.isArray(p.hookFiles)) {
          for (const hf of p.hookFiles) {
            if (!hf || typeof hf.relPath !== 'string' || typeof hf.content !== 'string') continue;
            const cleanRel = hf.relPath
              .replace(/^[\\/]+/, '')
              .split(/[\\/]+/)
              .filter((s) => s && s !== '.' && s !== '..')
              .join(path.sep);
            if (!cleanRel) continue;
            const dest = path.join(agentWorkDir, cleanRel);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            const rendered = hf.content
              .replace(/\{\{MD_WORK_CLI\}\}/g, mdWorkPath.replace(/\\/g, '/'))
              .replace(/\{\{NODE_BIN\}\}/g, process.execPath.replace(/\\/g, '/'))
              .replace(/\{\{AGENT_WORK_DIR\}\}/g, agentWorkDir.replace(/\\/g, '/'));
            fs.writeFileSync(dest, rendered, 'utf8');
            if (hf.argFlag) extraArgs.push(hf.argFlag, dest);
            if (typeof hf.envVar === 'string' && hf.envVar) hookEnv[hf.envVar] = dest;
            if (typeof hf.envDirVar === 'string' && hf.envDirVar) {
              let dirTarget = path.dirname(dest);
              const hops = typeof hf.envDirUp === 'number' && hf.envDirUp > 0 ? Math.floor(hf.envDirUp) : 0;
              for (let i = 0; i < hops; i += 1) dirTarget = path.dirname(dirTarget);
              hookEnv[hf.envDirVar] = dirTarget;
              if (hf.envDirVar === 'CODEX_HOME') {
                try {
                  const srcAuth = path.join(os.homedir(), '.codex', 'auth.json');
                  const dstAuth = path.join(dirTarget, 'auth.json');
                  if (fs.existsSync(srcAuth) && !fs.existsSync(dstAuth)) fs.copyFileSync(srcAuth, dstAuth);
                } catch { /* best-effort auth preservation */ }
              }
            }
          }
        }
        const baseArgs = Array.isArray(p.args) ? p.args : [];
        const finalArgs = [...extraArgs, ...baseArgs];
        const noProxy = [process.env.NO_PROXY || process.env.no_proxy || '', '127.0.0.1', 'localhost', '::1']
          .filter(Boolean).join(',');
        const incomingEnv = {};
        if (p.env && typeof p.env === 'object') {
          for (const [k, v] of Object.entries(p.env)) {
            if (typeof v !== 'string') continue;
            // Never allow an empty or control-plane host path to clobber remote ~/.pi/agent
            if (k === 'PI_CODING_AGENT_DIR' && (!v.trim() || /^[A-Za-z]:[\\/]/.test(v))) continue;
            if (isolatedRsi && /^MD_WORK_|^MD_HIVE_OUTBOX$/i.test(k)) continue;
            incomingEnv[k] = v;
          }
        }
        const ptyToken = isolatedRsi ? null : crypto.randomBytes(20).toString('hex');
        const enrichedPath = [...new Set([...(process.env.PATH || '').split(path.delimiter), ...extraBinDirs()].filter(Boolean))].join(path.delimiter);
        const childEnv = isolatedRsi
          ? {
              ...process.env,
              PATH: enrichedPath,
              ...incomingEnv,
              MD_WORKER_ID: agentId,
              AGENT_ID: agentId,
              NO_PROXY: noProxy,
              no_proxy: noProxy
            }
          : {
              ...process.env,
              PATH: enrichedPath,
              ...incomingEnv,
              ...hookEnv,
              MD_WORK_ENDPOINT: localEndpoint,
              MD_WORK_TOKEN: ptyToken,
              MD_WORK_CLI: mdWorkPath,
              MD_WORKER_ID: agentId,
              AGENT_ID: agentId,
              MD_HIVE_OUTBOX: outboxDir,
              NO_PROXY: noProxy,
              no_proxy: noProxy
            };
        if (isolatedRsi) {
          delete childEnv.MD_WORK_ENDPOINT;
          delete childEnv.MD_WORK_TOKEN;
          delete childEnv.MD_WORK_CLI;
          delete childEnv.MD_HIVE_OUTBOX;
        }

        sess = { handle: null, seq: 0, ring: [], sessionId, killed: false, ptyToken };
        sessions.set(ptyId, sess);
        if (ptyToken) ptyTokens.set(ptyToken, { ptyId, agentId });

        const handle = spawnRemoteProcess(
          {
            command: p.command,
            args: finalArgs,
            cwd: targetCwd,
            env: childEnv,
            cols: p.cols || 100,
            rows: p.rows || 30
          },
          (chunk) => {
            if (sess.killed || sessions.get(ptyId) !== sess) return;
            sess.seq += 1;
            const item = { seq: sess.seq, data: chunk };
            sess.ring.push(item);
            if (sess.ring.length > 64) sess.ring.shift();
            activeWs?.sendJson({
              type: 'pty.data',
              ptyId,
              ...(sessionId ? { sessionId } : {}),
              seq: sess.seq,
              data: chunk
            });
          },
          (exitCode, signal) => {
            if (sess.killed || sessions.get(ptyId) !== sess) return;
            sessions.delete(ptyId);
            if (sess.ptyToken) ptyTokens.delete(sess.ptyToken);
            activeWs?.sendJson({
              type: 'pty.exit',
              ptyId,
              ...(sessionId ? { sessionId } : {}),
              exitCode,
              signal
            });
          }
        );
        sess.handle = handle;
        ws.sendJson({
          type: 'rpc.res',
          reqId: msg.reqId,
          ok: true,
          data: { pid: handle.pid, resolvedCwd: targetCwd, mdWorkPath, ...(sessionId ? { sessionId } : {}) }
        });
      } catch (err) {
        if (sess && sessions.get(ptyId) === sess) sessions.delete(ptyId);
        if (sess?.ptyToken) ptyTokens.delete(sess.ptyToken);
        ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (msg.type === 'pty.input') {
      const s = sessions.get(msg.ptyId);
      if (s && s.handle && (!msg.sessionId || !s.sessionId || s.sessionId === msg.sessionId) && typeof msg.data === 'string') {
        s.handle.write(msg.data);
      }
      return;
    }

    if (msg.type === 'pty.resize') {
      const s = sessions.get(msg.ptyId);
      if (s && s.handle && (!msg.sessionId || !s.sessionId || s.sessionId === msg.sessionId)) {
        s.handle.resize(Number(msg.cols) || 100, Number(msg.rows) || 30);
      }
      return;
    }

    if (msg.type === 'pty.kill') {
      const s = sessions.get(msg.ptyId);
      if (s && s.handle && (!msg.sessionId || !s.sessionId || s.sessionId === msg.sessionId)) {
        s.killed = true;
        sessions.delete(msg.ptyId);
        if (s.ptyToken) ptyTokens.delete(s.ptyToken);
        s.handle.kill();
      }
      if (msg.reqId) ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: true });
      return;
    }

    if (msg.type === 'repo.verify') {
      const p = msg.payload || {};
      const targetCwd = expandTilde(p.cwd || defaultCwd);
      const rawCmds = Array.isArray(p.commands) ? p.commands.filter((x) => typeof x === 'string') : [];
      const timeoutMs = typeof p.timeoutMs === 'number' && p.timeoutMs > 0 ? p.timeoutMs : 90_000;
      runRemoteRepoVerify(targetCwd, rawCmds, timeoutMs)
        .then((results) => {
          ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: true, data: { results } });
        })
        .catch((err) => {
          ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
        });
      return;
    }

    if (msg.type === 'repo.diff') {
      const p = msg.payload || {};
      const targetCwd = expandTilde(p.cwd || defaultCwd);
      collectRemoteRepoDiff(targetCwd)
        .then((snapshot) => {
          ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: true, data: { snapshot } });
        })
        .catch((err) => {
          ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
        });
      return;
    }

    if (msg.type === 'fs.listDir') {
      const p = msg.payload || {};
      try {
        const data = listRemoteDir(p.path, p.showHidden === true, defaultCwd);
        ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: true, data });
      } catch (err) {
        ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (msg.type === 'fs.mkdir') {
      const p = msg.payload || {};
      try {
        const data = mkdirRemoteDir(p.path);
        ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: true, data });
      } catch (err) {
        ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (typeof msg.type === 'string' && msg.type.startsWith('fs.ws')) {
      try {
        const data = handleWorkspaceFsOp(msg.type, msg.payload || {});
        ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: true, data });
      } catch (err) {
        ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

function handleRsiSyncOp(op, p) {
  const payload = p && typeof p === 'object' ? p : {};
  const cryptoMod = require('node:crypto');
  const { execFileSync } = require('node:child_process');
  const expand = (raw) => expandTilde(String(raw || '').trim());

  const RSI_SAFE_SHA_RE = /^(?:genesis|[0-9a-f]{8,64})$/i;
  const RSI_SAFE_GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
  const RSI_SAFE_BRANCH_RE = /^rsi\/[a-zA-Z0-9._/-]{1,120}$/;
  const RSI_SAFE_REF_RE = /^(?:HEAD|refs\/[a-zA-Z0-9._/-]{1,160})$/;
  const RSI_SAFE_SEG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,63}$/;

  const isValidBranch = (b) => RSI_SAFE_BRANCH_RE.test(b) && !b.includes('..') && !b.includes('@{') && !b.includes(':');
  const isValidRef = (r) => RSI_SAFE_REF_RE.test(r) && !r.includes('..') && !r.includes('@{') && !r.includes(':');

  const confineUnder = (rootDir, candidate) => {
    fs.mkdirSync(rootDir, { recursive: true });
    const absRoot = path.resolve(rootDir);
    const realRoot = fs.realpathSync(absRoot);
    const absCand = path.resolve(candidate);
    const normCase = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
    let rel = path.relative(normCase(absRoot), normCase(absCand));
    let useOrigRel = path.relative(absRoot, absCand);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      rel = path.relative(normCase(realRoot), normCase(absCand));
      useOrigRel = path.relative(realRoot, absCand);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    }
    // Walk every relative segment starting from realRoot and reject symlink/junction components
    let cur = realRoot;
    for (const seg of useOrigRel.split(/[\\/]+/).filter(Boolean)) {
      cur = path.join(cur, seg);
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) return null;
      } catch (e) {
        if (e && e.code === 'ENOENT') break;
        return null;
      }
    }
    return { realRoot, abs: path.join(realRoot, useOrigRel) };
  };

  if (op === 'rsi.pushBundle') {
    const sha = String(payload.sha || '').trim();
    if (!RSI_SAFE_SHA_RE.test(sha)) return { ok: false, error: `Invalid bundle sha: ${sha}` };
    const bundlesBase = path.resolve(expand('~/.munder-difflin/rsi-canary/cache/bundles'));
    const confined = confineUnder(bundlesBase, path.join(bundlesBase, sha));
    if (!confined) return { ok: false, error: 'Bundle target escapes confined cache root' };
    const targetDir = confined.abs;
    const files = payload.files && typeof payload.files === 'object' ? payload.files : {};
    fs.mkdirSync(targetDir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      if (typeof content !== 'string') continue;
      const cleanRel = String(rel).replace(/\\/g, '/').replace(/^\/+/, '');
      if (!cleanRel || cleanRel.includes('..') || /^[a-zA-Z]:/.test(cleanRel) || path.isAbsolute(cleanRel)) {
        return { ok: false, error: `Refused unsafe bundle file path: ${rel}` };
      }
      const fileConf = confineUnder(targetDir, path.join(targetDir, cleanRel));
      if (!fileConf) return { ok: false, error: `Bundle file escapes target dir: ${rel}` };
      fs.mkdirSync(path.dirname(fileConf.abs), { recursive: true });
      fs.writeFileSync(fileConf.abs, content, 'utf8');
    }
    return { ok: true, cachedDir: targetDir };
  }

  if (op === 'rsi.renderWorkerWorkspace') {
    const deptId = String(payload.departmentId || '').trim();
    const workerId = String(payload.workerId || '').trim();
    if (!RSI_SAFE_SEG_RE.test(deptId) || !RSI_SAFE_SEG_RE.test(workerId)) {
      return { ok: false, error: 'Invalid departmentId or workerId' };
    }
    const deptsBase = path.resolve(expand('~/.munder-difflin/rsi-canary/departments'));
    const wsConf = confineUnder(deptsBase, path.join(deptsBase, deptId, 'workers', workerId, 'workspace'));
    if (!wsConf) return { ok: false, error: 'Worker workspace escapes confined departments root' };
    const wsDir = wsConf.abs;
    const repoDirConf = confineUnder(wsDir, path.join(wsDir, 'repo'));
    if (!repoDirConf) return { ok: false, error: 'Worker workspace repo directory is symlinked or escapes workspace' };
    for (const sub of ['repo', '.claude', '.claude/hooks', '.codex', '.agents']) {
      const subConf = confineUnder(wsDir, path.join(wsDir, sub));
      if (!subConf) return { ok: false, error: `Managed workspace subdir is unsafe: ${sub}` };
      fs.mkdirSync(subConf.abs, { recursive: true });
    }
    // Safely wipe stale managed asset subdirs so pruned/rolled-back skills & tools never linger on remotes
    for (const resetSub of ['.claude/skills', '.agents/skills', 'rsi/tools', 'rsi/memory']) {
      const rConf = confineUnder(wsDir, path.join(wsDir, resetSub));
      if (!rConf) return { ok: false, error: `Managed asset subdir is unsafe: ${resetSub}` };
      try { fs.rmSync(rConf.abs, { recursive: true, force: true }); } catch { /* ignore */ }
      fs.mkdirSync(rConf.abs, { recursive: true });
    }
    const files = payload.files && typeof payload.files === 'object' ? payload.files : {};
    for (const [rel, content] of Object.entries(files)) {
      if (typeof content !== 'string') continue;
      const cleanRel = String(rel).replace(/\\/g, '/').replace(/^\/+/, '');
      if (!cleanRel || cleanRel.includes('..') || /^[a-zA-Z]:/.test(cleanRel) || path.isAbsolute(cleanRel)) {
        return { ok: false, error: `Refused unsafe workspace file path: ${rel}` };
      }
      const fConf = confineUnder(wsDir, path.join(wsDir, cleanRel));
      if (!fConf) return { ok: false, error: `Workspace file escapes confined workspace: ${rel}` };
      fs.mkdirSync(path.dirname(fConf.abs), { recursive: true });
      fs.writeFileSync(fConf.abs, content, 'utf8');
    }
    const wtBase = path.resolve(expand('~/.munder-difflin/rsi-canary/worktrees'));
    const mounts = Array.isArray(payload.mounts) ? payload.mounts : [];
    const rwRoots = [];
    const roRoots = [];
    const roAliases = [];
    for (const m of mounts) {
      if (!m || typeof m !== 'object') continue;
      const alias = String(m.alias || '').trim();
      const targetWt = expand(String(m.physicalPath || ''));
      if (!RSI_SAFE_SEG_RE.test(alias) || !targetWt) {
        return { ok: false, error: `Invalid mount specification for alias "${alias}"` };
      }
      const wtConf = confineUnder(wtBase, targetWt);
      if (!wtConf || !fs.existsSync(wtConf.abs)) {
        return { ok: false, error: `Remote worktree missing or outside confined root: ${targetWt}` };
      }
      const linkPath = path.join(repoDirConf.abs, alias);
      try {
        const st = fs.lstatSync(linkPath);
        if (st.isSymbolicLink()) {
          try { fs.unlinkSync(linkPath); } catch { fs.rmdirSync(linkPath); }
        } else {
          return { ok: false, error: `Refusing to overwrite non-symlink at mount target: ${linkPath}` };
        }
      } catch (e) {
        if (e && e.code !== 'ENOENT') return { ok: false, error: String(e.message || e) };
      }
      fs.symlinkSync(wtConf.abs, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      if (m.access === 'rw') {
        rwRoots.push(linkPath, wtConf.abs);
      } else {
        roRoots.push(linkPath, wtConf.abs);
        roAliases.push(alias);
      }
    }
    // Rewrite remote-local harness configs so Windows controller paths never leak onto remote nodes
    const remoteHookPath = path.join(wsDir, '.claude', 'hooks', 'pre-tool-guard.mjs');
    const remotePostHookPath = path.join(wsDir, '.claude', 'hooks', 'post-tool-advisor.mjs');
    const remoteSettingsPath = path.join(wsDir, '.claude', 'settings.json');
    const remoteManifestsBase = path.resolve(expand('~/.munder-difflin/rsi-canary/manifests'));
    const remoteTelConf = confineUnder(remoteManifestsBase, path.join(remoteManifestsBase, deptId, `${workerId}.telemetry.jsonl`));
    if (fs.existsSync(remotePostHookPath) && remoteTelConf) {
      try {
        fs.mkdirSync(path.dirname(remoteTelConf.abs), { recursive: true });
        const advisorSrc = fs.readFileSync(remotePostHookPath, 'utf8');
        const nextAdvisorCfg = JSON.stringify({
          shortcutsJsonPath: path.join(wsDir, 'rsi', 'shortcuts.json'),
          toolsJsonPath: path.join(wsDir, 'rsi', 'tools.json'),
          telemetryPath: remoteTelConf.abs
        }, null, 2);
        const patchedAdvisor = advisorSrc.replace(/const ADVISOR_CFG = \{[\s\S]*?\n\};/, `const ADVISOR_CFG = ${nextAdvisorCfg};`);
        fs.writeFileSync(remotePostHookPath, patchedAdvisor, 'utf8');
      } catch { /* ignore */ }
    }
    // Load remote rsi/tools.json to regenerate remote-path MCP servers cleanly (zero Windows host paths!)
    let remoteMcpTools = [];
    try {
      const toolsJsonFp = path.join(wsDir, 'rsi', 'tools.json');
      if (fs.existsSync(toolsJsonFp)) {
        const parsedTools = JSON.parse(fs.readFileSync(toolsJsonFp, 'utf8'));
        if (Array.isArray(parsedTools)) remoteMcpTools = parsedTools.filter((t) => t && t.kind === 'mcp_stdio');
      }
    } catch { /* ignore */ }
    if (fs.existsSync(remoteHookPath)) {
      const remoteBaselines = Array.isArray(payload.remoteBaselinePaths)
        ? payload.remoteBaselinePaths.filter((x) => typeof x === 'string' && x.trim()).map((x) => path.resolve(expand(x)))
        : [];
      const scratchPath = path.join(path.dirname(wsDir), 'scratch-memory.md');
      try {
        const hookSrc = fs.readFileSync(remoteHookPath, 'utf8');
        const nextPolicy = JSON.stringify({
          baselinePaths: remoteBaselines,
          rwRoots,
          roRoots,
          roAliases,
          scratchMemoryPath: scratchPath
        }, null, 2);
        const patchedHook = hookSrc.replace(/const POLICY = \{[\s\S]*?\n\};/, `const POLICY = ${nextPolicy};`);
        fs.writeFileSync(remoteHookPath, patchedHook, 'utf8');
      } catch { /* ignore */ }
      try {
        const mcpServers = {};
        for (const t of remoteMcpTools) {
          mcpServers[t.name] = {
            command: 'node',
            args: [path.join(wsDir, 'rsi', 'tools', `${t.id}@v${t.version}`, t.entryFile || 'run.mjs')]
          };
        }
        const settingsObj = {
          hooks: {
            PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `node "${remoteHookPath.replace(/\\/g, '/')}"` }] }],
            ...(fs.existsSync(remotePostHookPath)
              ? { PostToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `node "${remotePostHookPath.replace(/\\/g, '/')}"` }] }] }
              : {})
          },
          ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {})
        };
        fs.writeFileSync(remoteSettingsPath, JSON.stringify(settingsObj, null, 2) + '\n', 'utf8');
      } catch { /* ignore */ }
    }
    const remoteCodexPath = path.join(wsDir, '.codex', 'config.toml');
    const codexLines = [
      '# Auto-generated by Munder Difflin RSI Canary Remote Worker',
      'approval_policy = "never"',
      'sandbox_mode = "workspace-write"',
      '',
      '[sandbox_workspace_write]',
      `writable_roots = [${rwRoots.map((r) => JSON.stringify(r)).join(', ')}]`,
      ''
    ];
    for (const t of remoteMcpTools) {
      const safeKey = String(t.name || t.id).replace(/[^a-zA-Z0-9_-]/g, '_');
      const entry = path.join(wsDir, 'rsi', 'tools', `${t.id}@v${t.version}`, t.entryFile || 'run.mjs');
      codexLines.push(`[mcp_servers.${safeKey}]`, 'command = "node"', `args = [${JSON.stringify(entry)}]`, '');
    }
    if (process.platform === 'win32') {
      codexLines.push('[windows]', 'sandbox = "unelevated"', '');
    }
    fs.writeFileSync(remoteCodexPath, codexLines.join('\n'), 'utf8');
    return { ok: true, workspaceDir: wsDir };
  }

  if (op === 'rsi.pullWorkerTelemetry') {
    const deptId = String(payload.departmentId || '').trim();
    const workerId = String(payload.workerId || '').trim();
    if (!RSI_SAFE_SEG_RE.test(deptId) || !RSI_SAFE_SEG_RE.test(workerId)) {
      return { ok: false, error: 'Invalid departmentId or workerId' };
    }
    const manifestsBase = path.resolve(expand('~/.munder-difflin/rsi-canary/manifests'));
    const telConf = confineUnder(manifestsBase, path.join(manifestsBase, deptId, `${workerId}.telemetry.jsonl`));
    if (!telConf) return { ok: false, error: 'Telemetry path escapes confined manifests root' };
    if (!fs.existsSync(telConf.abs)) return { ok: true, lines: [] };
    const lines = fs.readFileSync(telConf.abs, 'utf8').split(/\r?\n/).filter(Boolean);
    fs.writeFileSync(telConf.abs, '', 'utf8');
    return { ok: true, lines };
  }

  if (op === 'rsi.pushGitBundle') {
    const b64 = typeof payload.bundleBase64 === 'string' ? payload.bundleBase64 : '';
    const expectedSha = typeof payload.sha256 === 'string' ? payload.sha256 : '';
    const rawBaseline = String(payload.remoteBaselinePath || '').trim();
    const rawWt = String(payload.remoteWorktreePath || '').trim();
    const branch = String(payload.branch || '').trim();
    const baseSha = String(payload.baseSha || '').trim();
    if (!b64 || !rawBaseline || !rawWt || !isValidBranch(branch) || !RSI_SAFE_GIT_SHA_RE.test(baseSha)) {
      return { ok: false, error: 'Invalid or missing pushGitBundle parameters (branch must start with rsi/ and baseSha must be hex)' };
    }
    const baseline = path.resolve(expand(rawBaseline));
    const homeAbs = path.resolve(os.homedir());
    if (!fs.existsSync(baseline) || baseline === homeAbs) {
      return { ok: false, error: `Invalid remoteBaselinePath (must be an existing Git repo, never $HOME): ${baseline}` };
    }
    try {
      const topLevel = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: baseline, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      if (fs.realpathSync(topLevel) !== fs.realpathSync(baseline)) {
        return { ok: false, error: `remoteBaselinePath must be a Git repository root: ${baseline}` };
      }
    } catch {
      return { ok: false, error: `remoteBaselinePath is not a valid Git repository: ${baseline}` };
    }
    const wtBase = path.resolve(expand('~/.munder-difflin/rsi-canary/worktrees'));
    const wtConf = confineUnder(wtBase, expand(rawWt));
    if (!wtConf) return { ok: false, error: 'remoteWorktreePath escapes confined worktrees directory' };
    const wtPath = wtConf.abs;

    const buf = Buffer.from(b64, 'base64');
    const actualSha = cryptoMod.createHash('sha256').update(buf).digest('hex');
    if (expectedSha && actualSha !== expectedSha) {
      return { ok: false, error: `Bundle sha256 mismatch (${expectedSha} != ${actualSha})` };
    }
    const tmpDir = path.resolve(expand('~/.munder-difflin/rsi-canary/git-bundles/in'));
    fs.mkdirSync(tmpDir, { recursive: true });
    const bundleFile = path.join(tmpDir, `${Date.now().toString(36)}-${cryptoMod.randomBytes(4).toString('hex')}-${actualSha.slice(0, 12)}.bundle`);
    fs.writeFileSync(bundleFile, buf);
    const longPathsArgs = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
    try {
      execFileSync('git', ['bundle', 'verify', bundleFile], { cwd: baseline, stdio: 'pipe' });
      const heads = execFileSync('git', ['bundle', 'list-heads', bundleFile], { cwd: baseline, encoding: 'utf8' }).trim();
      const firstRef = (heads.split(/\r?\n/).find(Boolean) || '').trim().split(/\s+/)[1] || 'HEAD';
      if (!isValidRef(firstRef)) {
        return { ok: false, error: `Refused unsafe ref in git bundle: ${firstRef}` };
      }
      execFileSync('git', ['fetch', '--force', '--', bundleFile, `${firstRef}:refs/heads/${branch}`], { cwd: baseline, stdio: 'pipe' });
      fs.mkdirSync(path.dirname(wtPath), { recursive: true });
      if (!fs.existsSync(wtPath)) {
        execFileSync('git', [...longPathsArgs, 'worktree', 'add', '-B', branch, wtPath, baseSha], { cwd: baseline, stdio: 'pipe' });
      } else {
        const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: wtPath, encoding: 'utf8' }).trim();
        if (dirty) {
          return { ok: false, error: `Existing remote worktree has uncommitted changes: ${wtPath}` };
        }
        execFileSync('git', [...longPathsArgs, 'checkout', '-B', branch, baseSha], { cwd: wtPath, stdio: 'pipe' });
      }
      const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtPath, encoding: 'utf8' }).trim();
      return { ok: true, worktreePath: wtPath, headSha };
    } finally {
      try { fs.unlinkSync(bundleFile); } catch { /* ignore */ }
    }
  }

  if (op === 'rsi.pullGitBundle') {
    const rawWt = String(payload.remoteWorktreePath || '').trim();
    const branch = String(payload.branch || 'HEAD').trim();
    const baseSha = typeof payload.baseSha === 'string' && payload.baseSha.trim() ? payload.baseSha.trim() : '';
    if (!rawWt) return { ok: false, error: 'Missing remoteWorktreePath' };
    if (baseSha && !RSI_SAFE_GIT_SHA_RE.test(baseSha)) {
      return { ok: false, error: `Invalid baseSha: ${baseSha}` };
    }
    if (branch !== 'HEAD' && !isValidBranch(branch)) {
      return { ok: false, error: `Invalid branch: ${branch}` };
    }
    const wtBase = path.resolve(expand('~/.munder-difflin/rsi-canary/worktrees'));
    const wtConf = confineUnder(wtBase, expand(rawWt));
    if (!wtConf || !fs.existsSync(wtConf.abs)) {
      return { ok: false, error: `Remote worktree missing or outside confined root: ${rawWt}` };
    }
    const wtPath = wtConf.abs;
    const targetRef = branch === 'HEAD' ? 'HEAD' : `refs/heads/${branch}`;
    const headSha = execFileSync('git', ['rev-parse', '--verify', targetRef], { cwd: wtPath, encoding: 'utf8' }).trim();
    if (baseSha) {
      const cntStr = execFileSync('git', ['rev-list', '--count', `${baseSha}..${targetRef}`], { cwd: wtPath, encoding: 'utf8' }).trim();
      if (Number(cntStr) === 0) {
        return { ok: true, noNewCommits: true, headSha };
      }
    }
    const outDir = path.resolve(expand('~/.munder-difflin/rsi-canary/git-bundles/out'));
    fs.mkdirSync(outDir, { recursive: true });
    const bundleFile = path.join(outDir, `${Date.now().toString(36)}-${cryptoMod.randomBytes(4).toString('hex')}.bundle`);
    const revSpec = baseSha ? `${baseSha}..${targetRef}` : targetRef;
    try {
      execFileSync('git', ['bundle', 'create', bundleFile, revSpec], { cwd: wtPath, stdio: 'pipe' });
      const buf = fs.readFileSync(bundleFile);
      const sha256 = cryptoMod.createHash('sha256').update(buf).digest('hex');
      return { ok: true, bundleBase64: buf.toString('base64'), sha256, headSha };
    } finally {
      try { fs.unlinkSync(bundleFile); } catch { /* ignore */ }
    }
  }

  return { ok: false, error: `Unknown RSI sync op: ${op}` };
}

    if (typeof msg.type === 'string' && msg.type.startsWith('git.ws')) {
      try {
        const data = handleWorkspaceGitOp(msg.type, msg.payload || {});
        ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: true, data });
      } catch (err) {
        ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (typeof msg.type === 'string' && msg.type.startsWith('rsi.')) {
      try {
        const data = handleRsiSyncOp(msg.type, msg.payload || {});
        ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: true, data });
      } catch (err) {
        ws.sendJson({ type: 'rpc.res', reqId: msg.reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
  }

  let pendingEnrollKeypair = null;

  function dial() {
    if (stopping) return;
    if (plainMode) {
      let openedWs = null;
      connectWebSocket(wsUrl, { plain: true, token, tlsPin: tlsPinArg }, {
        onOpen(ws) {
          openedWs = ws;
          activeWs = ws;
          backoffIdx = 0;
          const clis = detectInstalledClis();
          console.log(`[munder-remote-worker] connected (PLAINTEXT debug) to ${wsUrl} (${os.hostname()} · ${process.platform}/${process.arch} · CLIs: ${clis.join(', ') || 'none'})`);
          ws.sendJson({
            type: 'hello',
            version: WORKER_VERSION,
            capabilities: WORKER_CAPABILITIES,
            platform: process.platform,
            arch: process.arch,
            hostname: os.hostname(),
            defaultCwd,
            detectedClis: clis,
            activePtyIds: [...sessions.keys()]
          });
          setTimeout(() => { void flushRemoteOutboxes(); }, 150).unref?.();
        },
        onMessage(msg, ws) {
          handleControlMessage(msg, ws);
        },
        onTlsPinMismatch(errMsg) {
          console.error(`[munder-remote-worker] ERROR: ${errMsg}`);
          shutdown(3);
        },
        onClose(reason) {
          if (activeWs === openedWs) activeWs = null;
          if (stopping) return;
          console.error(`[munder-remote-worker] disconnected: ${reason}`);
          if (once) {
            shutdown(1);
            return;
          }
          const delay = BACKOFF_MS[Math.min(backoffIdx, BACKOFF_MS.length - 1)];
          backoffIdx += 1;
          setTimeout(dial, delay);
        }
      });
      return;
    }

    // Default: MD-SecureLink v1 encrypted Noise-lite handshake (device / bootstrap / static)
    let hsState = 'await_hello';
    let eph = null;
    let wHello = null;
    let channel = null;
    let secureWs = null;
    let peerFingerprint = '';
    let usedTofu = false;
    let fatalExitCode = null;

    const useDevice = Boolean(activeDeviceCred);
    const trimmedToken = token.trim();
    const authKind = useDevice
      ? 'device'
      : (trimmedToken.startsWith('mdb_') ? 'bootstrap' : (trimmedToken.startsWith('mdd_') ? 'device' : 'static'));
    const secretMaterial = useDevice ? activeDeviceCred.deviceSecret : trimmedToken;
    const tokenHashHex = slSha256Hex(secretMaterial);
    const keyId = slCredentialKeyId(tokenHashHex);
    const effectivePin = pinArg || (useDevice ? activeDeviceCred.gatewayFingerprint : '');
    const enrollKeypair = authKind === 'bootstrap' ? slGenerateStaticX25519() : null;
    pendingEnrollKeypair = enrollKeypair;

    connectWebSocket(wsUrl, { plain: false, tlsPin: tlsPinArg }, {
      onOpen(rawWs) {
        eph = slGenerateEphemeralX25519();
        wHello = {
          type: 'enc.hello',
          v: 1,
          authKind,
          keyId,
          ...(useDevice && activeDeviceCred.machineId ? { machine: activeDeviceCred.machineId } : (machineArg ? { machine: machineArg } : {})),
          ...(useDevice && activeDeviceCred.deviceId ? { deviceId: activeDeviceCred.deviceId } : {}),
          eph: eph.publicKeyB64,
          nonce: crypto.randomBytes(16).toString('base64')
        };
        rawWs.sendJson(wHello);
      },
      onTlsPinMismatch(errMsg) {
        console.error(`[munder-remote-worker] ERROR: ${errMsg}`);
        fatalExitCode = 3;
      },
      onMessage(msg, rawWs) {
        if (!msg || typeof msg !== 'object') return;
        if (hsState === 'await_hello') {
          if (msg.type === 'enc.refuse') {
            console.error(`[munder-remote-worker] gateway refused handshake: ${msg.reason || 'unknown'}`);
            if (once || msg.reason === 'ticket-expired' || msg.reason === 'encryption-required') fatalExitCode = 1;
            rawWs.close();
            return;
          }
          if (msg.type !== 'enc.hello' || msg.v !== 1 || typeof msg.eph !== 'string' || typeof msg.static !== 'string' || typeof msg.nonce !== 'string') {
            console.error('[munder-remote-worker] invalid gateway enc.hello; refusing downgrade');
            rawWs.close();
            return;
          }
          try {
            const gwStatic = slImportX25519Pub(msg.static);
            const gwEph = slImportX25519Pub(msg.eph);
            peerFingerprint = slFormatFingerprint(gwStatic.der);
            if (effectivePin) {
              if (!slVerifyPin(gwStatic.der, effectivePin)) {
                console.error(`[munder-remote-worker] ERROR: Gateway fingerprint mismatch (possible MITM or gateway identity reset). Expected ${slNormalizePin(effectivePin)}, got ${peerFingerprint}`);
                fatalExitCode = 3;
                rawWs.close();
                return;
              }
            } else {
              const known = readKnownGatewayPin(wsUrl);
              if (known) {
                if (!slVerifyPin(gwStatic.der, known)) {
                  console.error(`[munder-remote-worker] ERROR: Gateway fingerprint changed for ${wsUrl} (possible MITM or gateway identity reset). Expected ${known}, got ${peerFingerprint}`);
                  fatalExitCode = 3;
                  rawWs.close();
                  return;
                }
              } else {
                usedTofu = true;
              }
            }

            const gHello = { type: 'enc.hello', v: 1, eph: msg.eph, static: msg.static, nonce: msg.nonce };
            const dh1 = slDh(eph.privateKey, gwStatic.publicKey);
            const dh2 = slDh(eph.privateKey, gwEph.publicKey);
            const dh3 = useDevice && activeDeviceCred?.privateKey
              ? slDh(activeDeviceCred.privateKey, gwEph.publicKey)
              : undefined;
            channel = slDeriveWorkerChannel({ wHello, gHello, tokenHashHex, dh1, dh2, dh3 });
            hsState = 'await_ready';
          } catch (err) {
            console.error(`[munder-remote-worker] handshake key derivation failed: ${err instanceof Error ? err.message : String(err)}`);
            rawWs.close();
          }
          return;
        }

        if (hsState === 'await_ready') {
          if (msg.type === 'enc.refuse') {
            console.error(`[munder-remote-worker] gateway refused handshake: ${msg.reason || 'unknown'}`);
            if (once) fatalExitCode = 1;
            rawWs.close();
            return;
          }
          if (msg.type !== 'enc' || !channel) {
            console.error('[munder-remote-worker] expected encrypted enc.ready frame');
            rawWs.close();
            return;
          }
          let ready;
          try {
            ready = channel.open(msg);
          } catch (err) {
            console.error(`[munder-remote-worker] gateway authentication failed (invalid token or MITM): ${err instanceof Error ? err.message : String(err)}`);
            if (once) fatalExitCode = 1;
            rawWs.close();
            return;
          }
          if (ready.type !== 'enc.ready') {
            console.error('[munder-remote-worker] unexpected handshake frame type');
            rawWs.close();
            return;
          }
          if (usedTofu && peerFingerprint) {
            writeKnownGatewayPin(wsUrl, peerFingerprint);
          }
          hsState = 'ready';
          backoffIdx = 0;
          secureWs = {
            sendJson(obj) {
              return rawWs.sendJson(channel.seal(obj));
            },
            close() {
              rawWs.close();
            }
          };
          activeWs = secureWs;
          const clis = detectInstalledClis();
          console.log(`[munder-remote-worker] encrypted tunnel connected to ${wsUrl} (mode: ${authKind} · SAS: ${channel.sasCode} · ${os.hostname()} · ${process.platform}/${process.arch} · CLIs: ${clis.join(', ') || 'none'})`);
          secureWs.sendJson({
            type: 'enc.auth',
            proto: 1,
            worker: 'md-remote-worker',
            version: WORKER_VERSION,
            capabilities: WORKER_CAPABILITIES,
            ...(enrollKeypair ? { devicePubKey: enrollKeypair.publicKeyDerB64 } : {}),
            platform: process.platform,
            arch: process.arch,
            hostname: os.hostname(),
            defaultCwd,
            detectedClis: clis,
            activePtyIds: [...sessions.keys()]
          });
          setTimeout(() => { void flushRemoteOutboxes(); }, 150).unref?.();
          return;
        }

        if (hsState === 'ready' && channel && secureWs) {
          if (msg.type !== 'enc') {
            console.error('[munder-remote-worker] rejected unencrypted frame on encrypted tunnel');
            rawWs.close();
            return;
          }
          let inner;
          try {
            inner = channel.open(msg);
          } catch (err) {
            console.error(`[munder-remote-worker] encrypted frame verification failed: ${err instanceof Error ? err.message : String(err)}`);
            rawWs.close();
            return;
          }
          handleControlMessage(inner, secureWs);
        }
      },
      onClose(reason) {
        if (activeWs === secureWs) activeWs = null;
        if (stopping) return;
        console.error(`[munder-remote-worker] disconnected: ${reason}`);
        if (fatalExitCode !== null) {
          shutdown(fatalExitCode);
          return;
        }
        if (once) {
          shutdown(1);
          return;
        }
        const delay = BACKOFF_MS[Math.min(backoffIdx, BACKOFF_MS.length - 1)];
        backoffIdx += 1;
        setTimeout(dial, delay);
      }
    });
  }

  function shutdown(code = 0) {
    if (stopping) return;
    stopping = true;
    const handles = [];
    for (const s of sessions.values()) {
      if (s.handle?.pid) handles.push(s.handle);
      try { s.handle?.kill(); } catch { /* ignore */ }
    }
    sessions.clear();
    try { activeWs?.close(); } catch { /* ignore */ }
    try { localProxy.close(); } catch { /* ignore */ }
    if (process.platform !== 'win32' && handles.length > 0) {
      // Allow detached POSIX child helpers a brief grace window to clean up their
      // process groups before SIGKILL fallback for any survivor and process.exit().
      setTimeout(() => {
        for (const h of handles) {
          if (typeof h.exited === 'function' && h.exited()) continue;
          try { process.kill(-h.pid, 'SIGKILL'); } catch {
            try { process.kill(h.pid, 'SIGKILL'); } catch { /* gone */ }
          }
        }
        process.exit(code);
      }, 600);
      return;
    }
    process.exit(code);
  }

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  dial();
}

main().catch((err) => {
  console.error('[munder-remote-worker] fatal:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
