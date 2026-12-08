import { gcm } from "@noble/ciphers/aes";
import { pbkdf2 } from "@noble/hashes/pbkdf2";
import { sha256 } from "@noble/hashes/sha256";

const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const SALT = "allinone-sync-v1";
const ITERATIONS = 150000;
const keyCache = new Map<string, Uint8Array>();

function utf8(s: string) {
  return new TextEncoder().encode(s);
}

function toHex(bytes: Uint8Array) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

function toB64(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function fromB64(text: string) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function normalizeCode(input: string) {
  return (input || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
}

export function randomSyncCode() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < 12; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out.slice(0, 4) + "-" + out.slice(4, 8) + "-" + out.slice(8, 12);
}

export function syncStorageId(code: string) {
  return toHex(sha256(utf8("allinone-sync-id:" + normalizeCode(code)))).slice(0, 32);
}

function keyFor(code: string) {
  const id = normalizeCode(code);
  const cached = keyCache.get(id);
  if (cached) return cached;
  const key = pbkdf2(sha256, utf8("allinone-sync-key:" + id), utf8(SALT), { c: ITERATIONS, dkLen: 32 });
  keyCache.set(id, key);
  return key;
}

export function encryptJson(code: string, value: unknown): string {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipher = gcm(keyFor(code), iv);
  const ct = cipher.encrypt(utf8(JSON.stringify(value)));
  return toB64(iv) + "." + toB64(ct);
}

export function decryptJson<T>(code: string, payload: string): T {
  const parts = payload.split(".");
  if (parts.length !== 2) throw new Error("同步数据格式不对");
  const plain = gcm(keyFor(code), fromB64(parts[0])).decrypt(fromB64(parts[1]));
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}

export function hashText(text: string) {
  return toHex(sha256(utf8(text)));
}
