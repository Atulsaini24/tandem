import { DecodeError, Reader, Writer } from "./codec.js";

/**
 * Client-side End-to-End Encryption (E2EE) for opt-in "Private Board" mode.
 *
 * Wire envelope:
 *   [MAGIC "TE2E" (4 B)] [clientSeq (varint)] [96-bit random IV (12 B)] [AES-GCM ciphertext + 128-bit tag]
 *
 * Security properties:
 *  - Every delta uses a fresh random 96-bit IV (never reused under the same key).
 *  - Additional Authenticated Data (AAD) binds `${docId}:${clientSeq}`, preventing
 *    cross-board delta swapping or clientSeq replay/tampering.
 *  - The 256-bit key lives solely in the URL `#k=` fragment, never sent to the server.
 */

export const E2EE_MAGIC = new Uint8Array([0x54, 0x45, 0x32, 0x45]); // "TE2E"
const IV_BYTES = 12;
const MIN_TAG_BYTES = 16;

const utf8 = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export type PrivateCryptoKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;

export function generatePrivateKey(): string {
  const raw = new Uint8Array(32);
  globalThis.crypto.getRandomValues(raw);
  return toBase64Url(raw);
}

export async function importPrivateKey(base64Url: string): Promise<PrivateCryptoKey> {
  const raw = fromBase64Url(base64Url);
  if (raw.length !== 32) throw new DecodeError("private key must be 256 bits");
  return globalThis.crypto.subtle.importKey("raw", raw as Uint8Array<ArrayBuffer>, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export function isEncryptedDelta(bytes: Uint8Array): boolean {
  if (bytes.length < E2EE_MAGIC.length + 1 + IV_BYTES + MIN_TAG_BYTES) return false;
  for (let i = 0; i < E2EE_MAGIC.length; i++) {
    if (bytes[i] !== E2EE_MAGIC[i]) return false;
  }
  return true;
}

export async function encryptDelta(
  key: PrivateCryptoKey,
  docId: string,
  clientSeq: number,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const iv = new Uint8Array(IV_BYTES);
  globalThis.crypto.getRandomValues(iv);
  const aad = utf8.encode(`${docId}:${clientSeq}`);
  const cipherBuf = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    key,
    plaintext as Uint8Array<ArrayBuffer>,
  );

  const w = new Writer();
  w.bytes(E2EE_MAGIC);
  w.uint(clientSeq);
  w.bytes(iv);
  w.bytes(new Uint8Array(cipherBuf));
  return w.finish();
}

export async function decryptDelta(key: PrivateCryptoKey, docId: string, bytes: Uint8Array): Promise<Uint8Array> {
  if (!isEncryptedDelta(bytes)) throw new DecodeError("not an encrypted TE2E delta");
  const r = new Reader(bytes.subarray(E2EE_MAGIC.length));
  const clientSeq = r.uint();
  const rest = r.rest();
  if (rest.length < IV_BYTES + MIN_TAG_BYTES) throw new DecodeError("encrypted delta truncated");
  const iv = rest.subarray(0, IV_BYTES);
  const ciphertext = rest.subarray(IV_BYTES);
  const aad = utf8.encode(`${docId}:${clientSeq}`);
  try {
    const plainBuf = await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as Uint8Array<ArrayBuffer>, additionalData: aad },
      key,
      ciphertext as Uint8Array<ArrayBuffer>,
    );
    return new Uint8Array(plainBuf);
  } catch {
    throw new DecodeError("AES-GCM authentication failed (wrong key, docId, or tampered delta)");
  }
}
