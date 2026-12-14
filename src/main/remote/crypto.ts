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
