import { pool } from "../db/pool.js";
import { env } from "../config/env.js";
import { hashShortSecret, verifyShortSecret, getDummyHash, isWeakPin } from "../lib/crypto.js";
import { Errors } from "../lib/errors.js";
import { isVisitorIp } from "../lib/clientIp.js";
import { checkRateLimit, refundRateLimit } from "./rateLimiter.js";
import { logSecurityEvent } from "./securityEventService.js";

export function assertPinStrength(pin: string, confirmation: string): void {
  if (pin !== confirmation) throw Errors.validation({ field: "pin", reason: "mismatch" });
  if (isWeakPin(pin)) throw Errors.pinTooWeak();
}

/**
 * Réserve un essai AVANT de vérifier le PIN, en une seule instruction SQL.
 *
 * Lire le compteur, vérifier, puis l'écrire laissait des essais simultanés lire
 * tous la même valeur : ils n'en comptaient qu'un. Ici PostgreSQL traite les
 * essais d'un même compte l'un après l'autre : le N-ième pose le blocage, et
 * les suivants ne trouvent plus de ligne à modifier.
 */
async function reserveAttempt(
  table: "users" | "transaction_credentials",
  userId: string,
): Promise<{ locksAccount: boolean }> {
  const c =
    table === "users"
      ? { id: "id", attempts: "pin_failed_attempts", lockedUntil: "pin_locked_until" }
      : { id: "user_id", attempts: "failed_attempts", lockedUntil: "locked_until" };
  const { rows } = await pool.query<{ attempts: number }>(
    `UPDATE ${table} SET
       ${c.attempts} = CASE WHEN ${c.attempts} + 1 >= $2::int THEN 0 ELSE ${c.attempts} + 1 END,
       ${c.lockedUntil} = CASE WHEN ${c.attempts} + 1 >= $2::int THEN now() + make_interval(secs => $3::int) END
     WHERE ${c.id} = $1 AND (${c.lockedUntil} IS NULL OR ${c.lockedUntil} <= now())
     RETURNING ${c.attempts} AS attempts`,
    [userId, env.RATE_LIMIT_LOGIN_PER_PHONE, env.ACCOUNT_LOCK_DURATION_SECONDS],
  );
  if (rows[0]) return { locksAccount: rows[0].attempts === 0 };

  const locked = await pool.query<{ until: Date | null }>(
    `SELECT ${c.lockedUntil} AS until FROM ${table} WHERE ${c.id} = $1`,
    [userId],
  );
  const until = locked.rows[0]?.until?.getTime() ?? Date.now();
  throw Errors.accountLocked(Math.max(1, Math.ceil((until - Date.now()) / 1000)));
}

/**
 * Vérifie le PIN de connexion, avec verrouillage temporaire après plusieurs
 * échecs (§4 et §5 du cahier des charges).
 *
 * Deux plafonds : par compte (reserveAttempt), et par adresse IP, pour qu'une
 * même source ne puisse pas essayer un PIN courant sur beaucoup de comptes. Le
 * second ne compte que les échecs : chaque réussite rend son unité.
 */
export async function verifyLoginPin(
  userId: string | null,
  pinHash: string | null,
  pin: string,
  ip: string | null,
): Promise<boolean> {
  const ipKey = isVisitorIp(ip) ? `login_failed:ip:${ip}` : null;
  if (ipKey) {
    const perIp = await checkRateLimit(ipKey, env.RATE_LIMIT_LOGIN_PER_IP, env.RATE_LIMIT_LOGIN_PER_IP_WINDOW_SECONDS);
    if (!perIp.allowed) throw Errors.rateLimited(perIp.retryAfterSeconds);
  }

  if (!userId) {
    // Même temps de calcul que pour un vrai compte (voir getDummyHash).
    await verifyShortSecret(await getDummyHash(), pin);
    return false;
  }

  const { locksAccount } = await reserveAttempt("users", userId);
  const isValid = pinHash ? await verifyShortSecret(pinHash, pin) : false;

  if (isValid) {
    await pool.query(`UPDATE users SET pin_failed_attempts = 0, pin_locked_until = NULL WHERE id = $1`, [
      userId,
    ]);
    if (ipKey) await refundRateLimit(ipKey, env.RATE_LIMIT_LOGIN_PER_IP_WINDOW_SECONDS);
    return true;
  }

  if (locksAccount) {
    await logSecurityEvent({
      userId,
      type: "account_locked_temporarily",
      severity: "warning",
      ip,
      metadata: { durationSeconds: env.ACCOUNT_LOCK_DURATION_SECONDS },
    });
  }
  await logSecurityEvent({ userId, type: "pin_incorrect", severity: "warning", ip });
  return false;
}

export async function setLoginPin(userId: string, pin: string): Promise<void> {
  const hash = await hashShortSecret(pin);
  await pool.query(
    `UPDATE users SET pin_hash = $2, pin_algo = 'argon2id', pin_updated_at = now(),
       pin_failed_attempts = 0, pin_locked_until = NULL WHERE id = $1`,
    [userId, hash],
  );
}

// ---------------------------------------------------------------------------
// PIN transactionnel — table et cycle de vie DISTINCTS du PIN de connexion.
// ---------------------------------------------------------------------------

interface TransactionCredentialsRow {
  pin_hash: string;
  failed_attempts: number;
  locked_until: Date | null;
}

export async function getTransactionCredentials(userId: string): Promise<TransactionCredentialsRow | null> {
  const { rows } = await pool.query<TransactionCredentialsRow>(
    `SELECT pin_hash, failed_attempts, locked_until FROM transaction_credentials WHERE user_id = $1`,
    [userId],
  );
  return rows[0] ?? null;
}

export async function setTransactionPin(userId: string, pin: string): Promise<void> {
  const hash = await hashShortSecret(pin);
  await pool.query(
    `
    INSERT INTO transaction_credentials (user_id, pin_hash)
    VALUES ($1, $2)
    ON CONFLICT (user_id)
    DO UPDATE SET pin_hash = $2, updated_at = now(), failed_attempts = 0, locked_until = NULL
    `,
    [userId, hash],
  );
  await logSecurityEvent({ userId, type: "transaction_pin_set" });
}

export async function verifyTransactionPin(userId: string, pin: string, ip: string | null): Promise<boolean> {
  const creds = await getTransactionCredentials(userId);
  if (!creds) throw Errors.transactionPinNotSet();

  await reserveAttempt("transaction_credentials", userId);
  const isValid = await verifyShortSecret(creds.pin_hash, pin);
  if (isValid) {
    await pool.query(
      `UPDATE transaction_credentials SET failed_attempts = 0, locked_until = NULL WHERE user_id = $1`,
      [userId],
    );
    await logSecurityEvent({ userId, type: "step_up_granted", ip, metadata: { amr: "transaction_pin" } });
    return true;
  }

  await logSecurityEvent({ userId, type: "step_up_denied", severity: "warning", ip });
  return false;
}
