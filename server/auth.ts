import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Host } from "./db.ts";

export const SESSION_COOKIE = "cadence_session";
export const SESSION_DAYS = 30;

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const newToken = () => randomBytes(32).toString("base64url");

export function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${scryptSync(password, salt, 64).toString("hex")}`;
}

export function verifyPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  const actual = scryptSync(password, Buffer.from(salt, "hex"), expected.length);
  return timingSafeEqual(actual, expected);
}

export function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Returns the raw token for the cookie; only its hash is stored. */
export function createSession(db: DatabaseSync, hostId: number) {
  const token = newToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
  db.prepare("DELETE FROM sessions WHERE expires < ?").run(new Date().toISOString());
  db.prepare("INSERT INTO sessions (token_hash, host_id, expires) VALUES (?, ?, ?)").run(sha256(token), hostId, expires);
  return token;
}

export function hostForSession(db: DatabaseSync, token: string) {
  if (!token) return undefined;
  return db
    .prepare("SELECT h.* FROM sessions s JOIN hosts h ON h.id = s.host_id WHERE s.token_hash = ? AND s.expires > ?")
    .get(sha256(token), new Date().toISOString()) as Host | undefined;
}

export function readCookie(header: string | undefined, name: string) {
  for (const part of (header ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return "";
}

/** Upgrades from the single-host version: the existing account keeps ADMIN_PASSWORD as its first password. */
export function adoptAdminPassword(db: DatabaseSync, password: string) {
  if (!password) return;
  db.prepare("UPDATE hosts SET password_hash = ? WHERE id = 1 AND password_hash = ''").run(hashPassword(password));
}

/** Failed logins per key (IP) in a sliding window, so passwords can't be guessed at speed. */
export function createRateLimit(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return {
    blocked(key: string) {
      const now = Date.now();
      const recent = (hits.get(key) ?? []).filter((t) => t > now - windowMs);
      hits.set(key, recent);
      return recent.length >= max;
    },
    fail(key: string) {
      hits.set(key, [...(hits.get(key) ?? []), Date.now()]);
    },
  };
}
