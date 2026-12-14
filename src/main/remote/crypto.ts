/**
 * MD-SecureLink v1 — Pure Node.js (`node:crypto`) application-layer E2E encryption
 * for Scheme B Remote Machines (Outbound WebSocket tunnel).
 *
 * Protocol: Noise-lite (X25519 ephemeral + gateway static [+ optional worker static])
 * + Token-as-PSK mixed into HKDF-SHA256 (raw tokens never cross the wire)
 * + Bidirectional authentication confirmation + monotonic-nonce AES-256-GCM record layer.
 *
 * Zero external dependencies, zero `electron` imports, zero external `openssl` binary.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  type KeyObject
} from 'node:crypto';

export const SECURE_LINK_PROTOCOL_VERSION = 1;
export const MAX_HELLO_BYTES = 4096;

export type SecureAuthKind = 'device' | 'bootstrap' | 'static';

export interface GatewayIdentityRecord {
  version: 1;
  privateKeyDerB64: string;
  publicKeyDerB64: string;
  fingerprint: string;
  fingerprintHex: string;
  createdAt: number;
}

export interface GatewayIdentityRuntime extends GatewayIdentityRecord {
  privateKey: KeyObject;
  publicKey: KeyObject;
  publicKeyDer: Buffer;
}

export interface ClientEncHello {
  type: 'enc.hello';
  v: 1;
  authKind: SecureAuthKind;
  keyId: string;
  machine?: string;
  deviceId?: string;
  eph: string;
  nonce: string;
}

export interface ServerEncHello {
  type: 'enc.hello';
  v: 1;
  eph: string;
  static: string;
  nonce: string;
}

export interface EncryptedEnvelope {
  type: 'enc';
  seq: number;
  ct: string;
}

/** SHA-256 digest of a DER-encoded public key formatted as `SHA256:<base64url>`. */
export function formatFingerprint(spkiDer: Buffer): string {
  const digest = createHash('sha256').update(spkiDer).digest();
  return `SHA256:${digest.toString('base64url')}`;
}

/** First 20 bytes of SHA-256(spkiDer) as 10 space-separated 4-char uppercase hex groups (Pen style). */
export function formatFingerprintHex(spkiDer: Buffer): string {
  const hex = createHash('sha256').update(spkiDer).digest().subarray(0, 20).toString('hex').toUpperCase();
  const groups: string[] = [];
  for (let i = 0; i < hex.length; i += 4) {
    groups.push(hex.slice(i, i + 4));
  }
  return groups.join(' ');
}

/** Normalize a user/CLI fingerprint pin (`SHA256:...` or bare base64url). */
export function normalizePin(pin: string): string {
  const trimmed = String(pin ?? '').trim();
  if (!trimmed) return '';
  if (/^sha256:/i.test(trimmed)) {
    return `SHA256:${trimmed.slice(7).trim()}`;
  }
  return `SHA256:${trimmed}`;
}

/** Constant-time verification of a peer SPKI DER public key against an expected `SHA256:<b64url>` pin. */
export function verifyPin(spkiDer: Buffer, expectedPin: string): boolean {
  const normalized = normalizePin(expectedPin);
  if (!normalized) return false;
  const actual = formatFingerprint(spkiDer);
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(normalized, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Derive a non-secret, non-reversible lookup identifier from a hex SHA-256 token hash.
 * Safe to send in `enc.hello` so the gateway can locate the machine/credential without
 * ever transmitting the raw token or its hash over the network.
 */
export function credentialKeyId(tokenHashHex: string): string {
  return createHash('sha256')
    .update(`md-remote/1 key-id:${String(tokenHashHex).trim().toLowerCase()}`, 'utf8')
    .digest('base64url')
    .slice(0, 24);
}

/** Compute SHA-256 hex digest of UTF-8 text (used for token hashing & worker script integrity). */
export function sha256HexBytes(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** Generate a long-term X25519 gateway identity keypair using pure Node built-in crypto. */
export function generateGatewayIdentity(now = Date.now()): GatewayIdentityRuntime {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const privateKeyDer = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
  const publicKeyDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const fingerprint = formatFingerprint(publicKeyDer);
  const fingerprintHex = formatFingerprintHex(publicKeyDer);
  return {
    version: 1,
    privateKeyDerB64: privateKeyDer.toString('base64'),
    publicKeyDerB64: publicKeyDer.toString('base64'),
    fingerprint,
    fingerprintHex,
    createdAt: now,
    privateKey,
    publicKey,
    publicKeyDer
  };
}

/** Hydrate a persisted GatewayIdentityRecord into live KeyObjects, validating key type & fingerprint. */
export function hydrateGatewayIdentity(raw: unknown): GatewayIdentityRuntime | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Partial<GatewayIdentityRecord>;
  if (typeof rec.privateKeyDerB64 !== 'string' || typeof rec.publicKeyDerB64 !== 'string') return null;
  try {
    const privDer = Buffer.from(rec.privateKeyDerB64, 'base64');
    const pubDer = Buffer.from(rec.publicKeyDerB64, 'base64');
    const privateKey = createPrivateKey({ key: privDer, format: 'der', type: 'pkcs8' });
    const publicKey = createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
    if (privateKey.asymmetricKeyType !== 'x25519' || publicKey.asymmetricKeyType !== 'x25519') {
      return null;
    }
    const fingerprint = formatFingerprint(pubDer);
    const fingerprintHex = formatFingerprintHex(pubDer);
    return {
      version: 1,
      privateKeyDerB64: rec.privateKeyDerB64,
      publicKeyDerB64: rec.publicKeyDerB64,
      fingerprint,
      fingerprintHex,
      createdAt: typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now(),
      privateKey,
      publicKey,
      publicKeyDer: pubDer
    };
  } catch {
    return null;
  }
}

export function serializeGatewayIdentity(id: GatewayIdentityRuntime): GatewayIdentityRecord {
  return {
    version: 1,
    privateKeyDerB64: id.privateKeyDerB64,
    publicKeyDerB64: id.publicKeyDerB64,
    fingerprint: id.fingerprint,
    fingerprintHex: id.fingerprintHex,
    createdAt: id.createdAt
  };
}

export function generateEphemeralX25519(): {
  privateKey: KeyObject;
  publicKey: KeyObject;
  publicKeyDer: Buffer;
  publicKeyB64: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const publicKeyDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return {
    privateKey,
    publicKey,
    publicKeyDer,
    publicKeyB64: publicKeyDer.toString('base64')
  };
}

export function importX25519PublicKey(spkiB64: string): { publicKey: KeyObject; der: Buffer } {
  if (typeof spkiB64 !== 'string' || spkiB64.length < 20 || spkiB64.length > 256) {
    throw new Error('Invalid X25519 public key encoding');
  }
  const der = Buffer.from(spkiB64, 'base64');
  if (der.length < 32 || der.length > 128) {
    throw new Error('Invalid X25519 public key length');
  }
  const publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' });
  if (publicKey.asymmetricKeyType !== 'x25519') {
    throw new Error('Public key is not X25519');
  }
  return { publicKey, der };
}

export function computeX25519Shared(privateKey: KeyObject, publicKey: KeyObject): Buffer {
  const shared = diffieHellman({ privateKey, publicKey });
  if (shared.length !== 32) {
    throw new Error('Unexpected X25519 shared secret length');
  }
  // RFC 7748 contributory behavior check: reject low-order all-zero output.
  let acc = 0;
  for (let i = 0; i < shared.length; i += 1) acc |= shared[i];
  if (acc === 0) {
    throw new Error('Invalid X25519 shared secret (all-zero)');
  }
  return shared;
}

export function computeTranscriptHash(wHello: ClientEncHello, gHello: ServerEncHello): Buffer {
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
  return createHash('sha256').update(canonical, 'utf8').digest();
}

export function deriveSasCode(transcriptHash: Buffer): string {
  const digest = createHash('sha256')
    .update(Buffer.concat([Buffer.from('md-remote/1 sas', 'utf8'), transcriptHash]))
    .digest();
  const num = digest.readUInt32BE(0) % 1_000_000;
  const s = String(num).padStart(6, '0');
  return `${s.slice(0, 3)}-${s.slice(3)}`;
}

export interface DerivedSessionMaterial {
  sendKey: Buffer;
  recvKey: Buffer;
  sendSalt: Buffer;
  recvSalt: Buffer;
  sendDir: 'w2g' | 'g2w';
  recvDir: 'w2g' | 'g2w';
  transcriptHash: Buffer;
  sasCode: string;
}

export function deriveSessionKeys(args: {
  role: 'gateway' | 'worker';
  wHello: ClientEncHello;
  gHello: ServerEncHello;
  tokenHashHex: string;
  dh1: Buffer;
  dh2: Buffer;
  dh3?: Buffer;
}): DerivedSessionMaterial {
  const tokenHashBytes = Buffer.from(args.tokenHashHex, 'hex');
  if (tokenHashBytes.length !== 32) {
    throw new Error('Invalid token hash length');
  }
  const psk = Buffer.from(
    hkdfSync('sha256', tokenHashBytes, Buffer.alloc(0), Buffer.from(`md-remote/1 psk:${args.wHello.keyId}`, 'utf8'), 32)
  );
  const transcriptHash = computeTranscriptHash(args.wHello, args.gHello);
  const ikm = args.dh3
    ? Buffer.concat([args.dh1, args.dh2, args.dh3, psk])
    : Buffer.concat([args.dh1, args.dh2, psk]);
  const material = Buffer.from(
    hkdfSync('sha256', ikm, transcriptHash, Buffer.from('md-remote/1 session', 'utf8'), 80)
  );
  const kW2g = material.subarray(0, 32);
  const kG2w = material.subarray(32, 64);
  const saltW2g = material.subarray(64, 72);
  const saltG2w = material.subarray(72, 80);
  const sasCode = deriveSasCode(transcriptHash);

  if (args.role === 'gateway') {
    return {
      sendKey: kG2w,
      recvKey: kW2g,
      sendSalt: saltG2w,
      recvSalt: saltW2g,
      sendDir: 'g2w',
      recvDir: 'w2g',
      transcriptHash,
      sasCode
    };
  }
  return {
    sendKey: kW2g,
    recvKey: kG2w,
    sendSalt: saltW2g,
    recvSalt: saltG2w,
    sendDir: 'w2g',
    recvDir: 'g2w',
    transcriptHash,
    sasCode
  };
}

function makeNonce12(salt8: Buffer, seq: number): Buffer {
  const nonce = Buffer.alloc(12);
  salt8.copy(nonce, 0, 0, 8);
  const seqBuf = Buffer.alloc(8);
  seqBuf.writeBigUInt64BE(BigInt(seq), 0);
  for (let i = 0; i < 8; i += 1) {
    nonce[4 + i] ^= seqBuf[i];
  }
  return nonce;
}

/**
 * Bidirectional authenticated-encryption record channel (AES-256-GCM).
 * Enforces strictly monotonic per-direction sequence numbers (no replay, no reorder).
 */
export class SecureChannel {
  private sendSeq = 0;
  private recvSeq = 0;

  constructor(private readonly keys: DerivedSessionMaterial) {}

  get sasCode(): string {
    return this.keys.sasCode;
  }

  get nextSendSeq(): number {
    return this.sendSeq;
  }

  get expectedRecvSeq(): number {
    return this.recvSeq;
  }

  seal(payload: Record<string, unknown>): EncryptedEnvelope {
    const seq = this.sendSeq;
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw new Error('Sequence number overflow');
    }
    const nonce = makeNonce12(this.keys.sendSalt, seq);
    const aad = Buffer.from(`md-remote/1 rec:${this.keys.sendDir}:${seq}`, 'utf8');
    const cipher = createCipheriv('aes-256-gcm', this.keys.sendKey, nonce);
    cipher.setAAD(aad);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    this.sendSeq = seq + 1;
    return {
      type: 'enc',
      seq,
      ct: Buffer.concat([ciphertext, tag]).toString('base64')
    };
  }

  open(envelope: Record<string, unknown>): Record<string, unknown> {
    if (!envelope || envelope.type !== 'enc') {
      throw new Error('Expected encrypted envelope');
    }
    const seq = envelope.seq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
      throw new Error('Invalid encrypted envelope sequence number');
    }
    if (seq !== this.recvSeq) {
      throw new Error(`Replay or out-of-order frame (expected seq ${this.recvSeq}, got ${seq})`);
    }
    if (typeof envelope.ct !== 'string' || envelope.ct.length === 0) {
      throw new Error('Missing encrypted ciphertext');
    }
    const raw = Buffer.from(envelope.ct, 'base64');
    if (raw.length < 16) {
      throw new Error('Ciphertext shorter than GCM auth tag');
    }
    const ciphertext = raw.subarray(0, raw.length - 16);
    const tag = raw.subarray(raw.length - 16);
    const nonce = makeNonce12(this.keys.recvSalt, seq);
    const aad = Buffer.from(`md-remote/1 rec:${this.keys.recvDir}:${seq}`, 'utf8');
    const decipher = createDecipheriv('aes-256-gcm', this.keys.recvKey, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const parsed = JSON.parse(plaintext.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Decrypted payload is not a JSON object');
    }
    this.recvSeq = seq + 1;
    return parsed as Record<string, unknown>;
  }
}

export function generateNonceB64(): string {
  return randomBytes(16).toString('base64');
}

export function isValidNonceB64(nonce: unknown): nonce is string {
  if (typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 64) return false;
  const buf = Buffer.from(nonce, 'base64');
  return buf.length === 16;
}

// ─── Pure-Node X.509 v3 Self-Signed TLS Certificate Generator (No openssl) ───

export interface GatewayTlsCertRecord {
  version: 1;
  keyPem: string;
  certPem: string;
  fingerprint: string;
  createdAt: number;
}

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(items: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(items));
}

function derInt(bufOrNum: Buffer | number): Buffer {
  let buf: Buffer;
  if (typeof bufOrNum === 'number') {
    if (bufOrNum === 0) buf = Buffer.from([0]);
    else {
      const bytes: number[] = [];
      let n = bufOrNum;
      while (n > 0) {
        bytes.unshift(n & 0xff);
        n >>= 8;
      }
      buf = Buffer.from(bytes);
    }
  } else {
    let start = 0;
    while (start < bufOrNum.length - 1 && bufOrNum[start] === 0) start += 1;
    buf = bufOrNum.subarray(start);
  }
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTlv(0x02, buf);
}

function derBitString(content: Buffer): Buffer {
  return derTlv(0x03, Buffer.concat([Buffer.from([0x00]), content]));
}

function derOctetString(content: Buffer): Buffer {
  return derTlv(0x04, content);
}

function derOid(dotOid: string): Buffer {
  const parts = dotOid.split('.').map((p) => Number(p));
  const out: number[] = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let v = parts[i];
    const enc: number[] = [v & 0x7f];
    v >>= 7;
    while (v > 0) {
      enc.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...enc);
  }
  return derTlv(0x06, Buffer.from(out));
}

function derUtf8(s: string): Buffer {
  return derTlv(0x0c, Buffer.from(s, 'utf8'));
}

function derTime(date: Date): Buffer {
  const year = date.getUTCFullYear();
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const mm = pad2(date.getUTCMonth() + 1);
  const dd = pad2(date.getUTCDate());
  const hh = pad2(date.getUTCHours());
  const mi = pad2(date.getUTCMinutes());
  const ss = pad2(date.getUTCSeconds());
  if (year >= 1950 && year <= 2049) {
    const yy = pad2(year % 100);
    return derTlv(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
  }
  return derTlv(0x18, Buffer.from(`${year}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function buildSanExtension(hosts: string[]): Buffer {
  const names: Buffer[] = [];
  const seen = new Set<string>();
  const all = ['localhost', '127.0.0.1', ...hosts];
  for (const raw of all) {
    const h = String(raw || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
    if (!h || seen.has(h)) continue;
    seen.add(h);
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (ipv4) {
      const octets = [Number(ipv4[1]), Number(ipv4[2]), Number(ipv4[3]), Number(ipv4[4])];
      if (octets.every((o) => o >= 0 && o <= 255)) {
        names.push(derTlv(0x87, Buffer.from(octets)));
        continue;
      }
    }
    if (/^[A-Za-z0-9.-]+$/.test(h)) {
      names.push(derTlv(0x82, Buffer.from(h, 'ascii')));
    }
  }
  return derSeq([derOid('2.5.29.17'), derOctetString(derSeq(names))]);
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export function parseCertPemToDer(certPem: string): Buffer | null {
  const m = /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/.exec(String(certPem || ''));
  if (!m) return null;
  try {
    return Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
  } catch {
    return null;
  }
}

/**
 * Generate an RFC-5280 X.509 v3 self-signed ECDSA P-256 certificate using pure `node:crypto`.
 * Zero external `openssl` binary, zero third-party dependencies — works identically on
 * packaged Windows, macOS, and Linux builds.
 */
export function generateSelfSignedTlsCert(hosts: string[] = [], now = Date.now()): GatewayTlsCertRecord {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const keyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;

  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const sigAlg = derSeq([derOid('1.2.840.10045.4.3.2')]); // ecdsa-with-SHA256
  const cnAttr = derSeq([derOid('2.5.4.3'), derUtf8('Munder Difflin Remote Gateway')]);
  const name = derSeq([derSet([cnAttr])]);

  const notBefore = new Date(now - 5 * 60 * 1000);
  const notAfter = new Date(now + 3650 * 24 * 60 * 60 * 1000);
  const validity = derSeq([derTime(notBefore), derTime(notAfter)]);

  const extBasicConstraints = derSeq([
    derOid('2.5.29.19'),
    Buffer.from([0x01, 0x01, 0xff]), // critical = TRUE
    derOctetString(derSeq([]))
  ]);
  const extKeyUsage = derSeq([
    derOid('2.5.29.15'),
    Buffer.from([0x01, 0x01, 0xff]), // critical = TRUE
    derOctetString(derTlv(0x03, Buffer.from([0x07, 0x80]))) // digitalSignature
  ]);
  const extServerAuth = derSeq([
    derOid('2.5.29.37'),
    derOctetString(derSeq([derOid('1.3.6.1.5.5.7.3.1')])) // id-kp-serverAuth
  ]);
  const extSan = buildSanExtension(hosts);
  const extensions = derTlv(0xa3, derSeq([extBasicConstraints, extKeyUsage, extServerAuth, extSan]));

  const tbs = derSeq([
    derTlv(0xa0, derInt(2)), // v3
    derInt(serial),
    sigAlg,
    name,
    validity,
    name,
    spkiDer,
    extensions
  ]);

  const signature = cryptoSign('sha256', tbs, privateKey);
  const certDer = derSeq([tbs, sigAlg, derBitString(signature)]);
  const certPem = derToPem('CERTIFICATE', certDer);
  const fingerprint = formatFingerprint(certDer);

  return {
    version: 1,
    keyPem,
    certPem,
    fingerprint,
    createdAt: now
  };
}

export function hydrateGatewayTlsCert(raw: unknown): GatewayTlsCertRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Partial<GatewayTlsCertRecord>;
  if (typeof rec.keyPem !== 'string' || typeof rec.certPem !== 'string') return null;
  const certDer = parseCertPemToDer(rec.certPem);
  if (!certDer) return null;
  try {
    createPrivateKey(rec.keyPem);
    return {
      version: 1,
      keyPem: rec.keyPem,
      certPem: rec.certPem,
      fingerprint: formatFingerprint(certDer),
      createdAt: typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now()
    };
  } catch {
    return null;
  }
}
