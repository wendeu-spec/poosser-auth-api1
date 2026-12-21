import { pool, withTransaction } from "../db/pool.js";
import { env } from "../config/env.js";
import { generateOtpCode, hashShortSecret, verifyShortSecret } from "../lib/crypto.js";
import { Errors } from "../lib/errors.js";
import { checkRateLimit } from "./rateLimiter.js";
import { emailProvider } from "./email/index.js";
import { recordSmsFailed, recordSmsSent } from "../lib/healthMonitor.js";

/**
 * Ajout d'une adresse e-mail à un compte qui n'en a pas (maj44).
 *
 * Les comptes créés avant l'e-mail (maj42) ne peuvent pas recevoir le lien
 * « PIN oublié ». À la connexion, l'application leur demande une adresse ;
 * un code est envoyé à CETTE adresse, et elle n'est enregistrée qu'une fois le
 * code tapé : on ne rattache jamais au compte une boîte que la personne ne lit pas.
 *
 * Réservé aux comptes SANS adresse : changer une adresse existante est un autre
 * sujet (il faudrait alors prévenir l'ancienne adresse), volontairement exclu ici.
 */

export interface EmailCodeRequestResult {
  expiresInSeconds: number;
  retryAfterSeconds: number;
}

async function currentEmail(userId: string): Promise<string | null> {
  const { rows } = await pool.query<{ email: string | null }>(`SELECT email FROM user_profiles WHERE user_id = $1`, [userId]);
  return rows[0]?.email ?? null;
}

async function emailTakenByOther(email: string, userId: string): Promise<boolean> {
  const { rows } = await pool.query(`SELECT 1 FROM user_profiles WHERE email = $1 AND user_id <> $2`, [email, userId]);
  return rows.length > 0;
}

export async function requestEmailCode(userId: string, rawEmail: string): Promise<EmailCodeRequestResult> {
  const email = rawEmail.trim().toLowerCase();
  if (await currentEmail(userId)) throw Errors.emailAlreadySet();

  const perUser = await checkRateLimit(
    `email_verif:user:${userId}`,
    env.RATE_LIMIT_OTP_REQUEST_PER_PHONE,
    env.RATE_LIMIT_OTP_REQUEST_PER_PHONE_WINDOW_SECONDS,
  );
  const cooldown = await checkRateLimit(`email_verif_cooldown:${userId}`, 1, env.RATE_LIMIT_OTP_RESEND_COOLDOWN_SECONDS);
  const perEmail = await checkRateLimit(
    `email_verif:email:${email}`,
    env.RATE_LIMIT_OTP_REQUEST_PER_PHONE,
    env.RATE_LIMIT_OTP_REQUEST_PER_PHONE_WINDOW_SECONDS,
  );
  if (!perUser.allowed || !cooldown.allowed || !perEmail.allowed) {
    throw Errors.rateLimited(Math.max(perUser.retryAfterSeconds, cooldown.retryAfterSeconds, perEmail.retryAfterSeconds));
  }

  // La personne est connectée : lui dire que l'adresse est déjà prise ne
  // révèle rien à un inconnu, et lui évite d'attendre un code inutile.
  if (await emailTakenByOther(email, userId)) throw Errors.emailAlreadyRegistered();

  const code = generateOtpCode();
  const codeHash = await hashShortSecret(code);
  const expiresAt = new Date(Date.now() + env.OTP_TTL_SECONDS * 1000);
  await withTransaction(async (client) => {
    await client.query(`UPDATE email_verifications SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL`, [userId]);
    await client.query(
      `INSERT INTO email_verifications (user_id, email, code_hash, max_attempts, expires_at) VALUES ($1, $2, $3, $4, $5)`,
      [userId, email, codeHash, env.OTP_MAX_ATTEMPTS, expiresAt],
    );
  });

  try {
    await emailProvider.sendOtp(email, code, "email_verification");
    recordSmsSent();
  } catch (err) {
    recordSmsFailed((err as { code?: string }).code);
    throw err;
  }
  return { expiresInSeconds: env.OTP_TTL_SECONDS, retryAfterSeconds: env.RATE_LIMIT_OTP_RESEND_COOLDOWN_SECONDS };
}

/** Vérifie le code ; s'il est bon, enregistre l'adresse sur le compte et la renvoie. */
export async function confirmEmailCode(userId: string, code: string): Promise<string> {
  const { rows } = await pool.query<{ id: string; email: string; code_hash: string; attempts: number; max_attempts: number }>(
    `SELECT id, email, code_hash, attempts, max_attempts FROM email_verifications
      WHERE user_id = $1 AND purpose = 'email_add' AND consumed_at IS NULL AND expires_at > now()
      ORDER BY created_at DESC LIMIT 1`,
    [userId],
  );
  const challenge = rows[0];
  if (!challenge || challenge.attempts >= challenge.max_attempts) throw Errors.otpInvalid();

  if (!(await verifyShortSecret(challenge.code_hash, code))) {
    await pool.query(`UPDATE email_verifications SET attempts = attempts + 1 WHERE id = $1`, [challenge.id]);
    throw Errors.otpInvalid();
  }

  // Consommation atomique : un même code ne sert qu'une fois.
  const consumed = await pool.query(
    `UPDATE email_verifications SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL RETURNING id`,
    [challenge.id],
  );
  if (!consumed.rows[0]) throw Errors.otpInvalid();

  try {
    const updated = await pool.query(
      `UPDATE user_profiles SET email = $2 WHERE user_id = $1 AND email IS NULL RETURNING email`,
      [userId, challenge.email],
    );
    if (!updated.rows[0]) throw Errors.emailAlreadySet();
  } catch (err) {
    // Index unique user_profiles_email_key : l'adresse a été prise entre-temps.
    if ((err as { code?: string }).code === "23505") throw Errors.emailAlreadyRegistered();
    throw err;
  }
  return challenge.email;
}
