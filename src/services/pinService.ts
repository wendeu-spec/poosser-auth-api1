import { pool, withTransaction } from "../db/pool.js";
import { env } from "../config/env.js";
import { hashShortSecret, verifyShortSecret, getDummyHash, isWeakPin } from "../lib/crypto.js";
import { Errors } from "../lib/errors.js";
import { isVisitorIp } from "../lib/clientIp.js";
import { checkRateLimit, refundRateLimit } from "./rateLimiter.js";
import { cancelPinResetLinks } from "./pinResetLinkService.js";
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
  table: "users" | "devices" | "transaction_credentials",
  rowId: string,
): Promise<{ locksAccount: boolean }> {
  const c =
    table === "transaction_credentials"
      ? { id: "user_id", attempts: "failed_attempts", lockedUntil: "locked_until" }
      : { id: "id", attempts: "pin_failed_attempts", lockedUntil: "pin_locked_until" };
  const { rows } = await pool.query<{ attempts: number }>(
    `UPDATE ${table} SET
       ${c.attempts} = CASE WHEN ${c.attempts} + 1 >= $2::int THEN 0 ELSE ${c.attempts} + 1 END,
       ${c.lockedUntil} = CASE WHEN ${c.attempts} + 1 >= $2::int THEN now() + make_interval(secs => $3::int) END
     WHERE ${c.id} = $1 AND (${c.lockedUntil} IS NULL OR ${c.lockedUntil} <= now())
     RETURNING ${c.attempts} AS attempts`,
    [rowId, env.RATE_LIMIT_LOGIN_PER_PHONE, env.ACCOUNT_LOCK_DURATION_SECONDS],
  );
  if (rows[0]) return { locksAccount: rows[0].attempts === 0 };

  const locked = await pool.query<{ until: Date | null }>(
    `SELECT ${c.lockedUntil} AS until FROM ${table} WHERE ${c.id} = $1`,
    [rowId],
  );
  const until = locked.rows[0]?.until?.getTime() ?? Date.now();
  throw Errors.accountLocked(Math.max(1, Math.ceil((until - Date.now()) / 1000)));
}

/** D'où vient l'essai : l'empreinte envoyée à la connexion, ou l'appareil de la session. */
export type PinDevice = { fingerprint: string } | { id: string };

async function knownDeviceId(userId: string, device: PinDevice): Promise<string | null> {
  const [column, value] = "id" in device ? ["id", device.id] : ["device_fingerprint", device.fingerprint];
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM devices WHERE user_id = $1 AND ${column} = $2 AND status = 'active'`,
    [userId, value],
  );
  return rows[0]?.id ?? null;
}

/**
 * Vérifie le PIN de connexion, avec verrouillage temporaire après plusieurs
 * échecs (§4 et §5 du cahier des charges).
 *
 * Deux plafonds : par compte (reserveAttempt), et par adresse IP, pour qu'une
 * même source ne puisse pas essayer un PIN courant sur beaucoup de comptes. Le
 * second ne compte que les échecs : chaque réussite rend son unité.
 *
 * Un appareil déjà connecté à ce compte a son propre compteur : quelqu'un qui
 * se trompe exprès depuis ailleurs bloque les appareils inconnus, pas le
 * téléphone du titulaire.
 */
export async function verifyLoginPin(
  userId: string | null,
  pinHash: string | null,
  pin: string,
  ip: string | null,
  device: PinDevice,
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

  const deviceId = await knownDeviceId(userId, device);
  const [table, rowId] = deviceId ? (["devices", deviceId] as const) : (["users", userId] as const);
  const { locksAccount } = await reserveAttempt(table, rowId);
  const isValid = pinHash ? await verifyShortSecret(pinHash, pin) : false;

  if (isValid) {
    await pool.query(`UPDATE ${table} SET pin_failed_attempts = 0, pin_locked_until = NULL WHERE id = $1`, [rowId]);
    if (ipKey) await refundRateLimit(ipKey, env.RATE_LIMIT_LOGIN_PER_IP_WINDOW_SECONDS);
    return true;
  }

  if (locksAccount) {
    await logSecurityEvent({
      userId,
      deviceId,
      type: "account_locked_temporarily",
      severity: "warning",
      ip,
      metadata: { durationSeconds: env.ACCOUNT_LOCK_DURATION_SECONDS },
    });
  }
  await logSecurityEvent({ userId, deviceId, type: "pin_incorrect", severity: "warning", ip });
  return false;
}

/** Nouveau PIN : lève les blocages et annule les liens « PIN oublié » encore ouverts. */
export async function setLoginPin(userId: string, pin: string): Promise<void> {
  const hash = await hashShortSecret(pin);
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE users SET pin_hash = $2, pin_algo = 'argon2id', pin_updated_at = now(),
         pin_failed_attempts = 0, pin_locked_until = NULL WHERE id = $1`,
      [userId, hash],
    );
    await client.query(`UPDATE devices SET pin_failed_attempts = 0, pin_locked_until = NULL WHERE user_id = $1`, [userId]);
    await cancelPinResetLinks(client, userId);
  });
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
