import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import argon2 from "argon2";
import { Pool } from "pg";
import type { NextRequest } from "next/server";
import { transaction } from "../../server/db";

export const ACCOUNT_COOKIE = "wb_prospect_session";
const SESSION_SECONDS = 7 * 24 * 60 * 60;
let pool: Pool | undefined;

export function accountDatabase(): Pool {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error("DATABASE_URL is not configured");
  if (!pool) {
    pool = new Pool({ connectionString, max: 5, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000 });
    pool.on("error", (error) => console.error(JSON.stringify({ event: "account_database_error", error: error.message })));
  }
  return pool;
}

export function accountsRequired(): boolean {
  return true;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function issueRegistrationChallenge(): Promise<string> {
  const nonce = randomBytes(32).toString("base64url");
  const db = accountDatabase();
  await db.query("DELETE FROM registration_challenges WHERE expires_at<now()");
  await db.query("INSERT INTO registration_challenges(nonce_hash,expires_at) VALUES($1,now()+interval '5 minutes')", [digest(nonce)]);
  return nonce;
}

export async function consumeRegistrationProof(nonce: string, proof: string): Promise<boolean> {
  const secret = process.env.REGISTRATION_SECRET?.trim();
  if (!secret || secret.length < 32 || !/^[A-Za-z0-9_-]{43}$/.test(nonce) || !/^[0-9a-f]{64}$/i.test(proof)) return false;
  const consumed = await accountDatabase().query(
    "DELETE FROM registration_challenges WHERE nonce_hash=$1 AND expires_at>now() RETURNING nonce_hash", [digest(nonce)]
  );
  if (!consumed.rowCount) return false;
  const expected = createHmac("sha256", secret).update(nonce).digest();
  return timingSafeEqual(expected, Buffer.from(proof, "hex"));
}

export function normalizeUsername(input: string): string {
  return input.trim().toLowerCase();
}

export async function reserveAuthAttempt(bucket: "login" | "register" | "challenge", ip: string, username = ""): Promise<boolean> {
  const db = accountDatabase();
  const entries: Array<[string, number]> = bucket === "challenge"
    ? [[digest(`challenge:ip:${ip}`), 15], [digest("challenge:global"), 150]]
    : bucket === "register"
    ? [[digest(`register:ip:${ip}`), 5], [digest("register:global"), 50]]
    : [[digest(`login:ip:${ip}`), 30], [digest(`login:user:${normalizeUsername(username)}`), 10], [digest("login:global"), 300]];
  return transaction(db, async (client) => {
    for (const [key, limit] of entries.sort(([a], [b]) => a.localeCompare(b))) {
      const result = await client.query(
        `INSERT INTO auth_rate_windows(bucket,key_hash,window_start,attempts)
         VALUES($1,$2,to_timestamp(floor(extract(epoch from now())/900)*900),1)
         ON CONFLICT(bucket,key_hash,window_start) DO UPDATE SET attempts=auth_rate_windows.attempts+1
         WHERE auth_rate_windows.attempts<$3 RETURNING attempts`,
        [bucket, key, limit]
      );
      if (!result.rowCount) return false;
    }
    return true;
  });
}

export async function registerAccount(username: string, password: string): Promise<{ id: string; username: string } | null> {
  const db = accountDatabase();
  const normalized = normalizeUsername(username);
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 });
  const result = await db.query<{ id: string; username: string }>(
    `INSERT INTO prospect_users(username,username_normalized,password_hash) VALUES($1,$2,$3)
     ON CONFLICT(username_normalized) DO NOTHING RETURNING id,username`,
    [username.trim(), normalized, passwordHash]
  );
  return result.rows[0] ?? null;
}

export async function verifyAccount(username: string, password: string): Promise<{ id: string; username: string } | null> {
  const db = accountDatabase();
  const result = await db.query<{ id: string; username: string; password_hash: string }>(
    "SELECT id,username,password_hash FROM prospect_users WHERE username_normalized=$1",
    [normalizeUsername(username)]
  );
  const account = result.rows[0];
  if (!account || !(await argon2.verify(account.password_hash, password))) return null;
  return { id: account.id, username: account.username };
}

export async function createAccountSession(userId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await accountDatabase().query(
    "INSERT INTO prospect_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '7 days')",
    [digest(token), userId]
  );
  return token;
}

export async function accountFromToken(token?: string): Promise<{ id: string; username: string } | null> {
  if (!token) return null;
  const result = await accountDatabase().query<{ id: string; username: string }>(
    `SELECT u.id,u.username FROM prospect_sessions s JOIN prospect_users u ON u.id=s.user_id
     WHERE s.token_hash=$1 AND s.expires_at>now()`, [digest(token)]
  );
  return result.rows[0] ?? null;
}

export async function accountFromRequest(req: NextRequest): Promise<{ id: string; username: string } | null> {
  return accountFromToken(req.cookies.get(ACCOUNT_COOKIE)?.value);
}

export async function deleteAccountSession(req: NextRequest): Promise<void> {
  const token = req.cookies.get(ACCOUNT_COOKIE)?.value;
  if (token) await accountDatabase().query("DELETE FROM prospect_sessions WHERE token_hash=$1", [digest(token)]);
}

export function accountCookieOptions() {
  return { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/", maxAge: SESSION_SECONDS };
}
