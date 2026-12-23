import type { PoolClient } from "pg";
import { pool, withTransaction } from "../db/pool.js";
import { env } from "../config/env.js";
import { generateOpaqueToken, hashOpaqueToken } from "../lib/crypto.js";
import { Errors } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { checkRateLimit } from "./rateLimiter.js";
import { emailProvider } from "./email/index.js";
import { asLocale } from "../i18n/index.js";
import { logSecurityEvent } from "./securityEventService.js";
import { recordSmsFailed, recordSmsSent } from "../lib/healthMonitor.js";

/**
 * PIN oublié par lien e-mail (maj43).
 *
 * 1. L'utilisateur tape son numéro. Si un compte actif existe ET a une adresse
 *    e-mail, on lui envoie un lien « Choisir un nouveau PIN ».
 * 2. Le lien porte un jeton aléatoire de 256 bits, dans la partie « # » de
 *    l'adresse : le navigateur ne l'envoie jamais au serveur en ouvrant la page
 *    (ni dans les journaux de Render, ni dans l'en-tête Referer).
 * 3. Le jeton vaut PIN_RESET_LINK_TTL_SECONDS (30 min) et ne sert qu'une fois.
 *    Seule son empreinte SHA-256 est gardée en base.
 *
 * La réponse à la demande est TOUJOURS la même, que le numéro ait un compte,
 * une adresse e-mail ou non, et même si l'envoi échoue : sinon ce formulaire
 * dirait à n'importe qui quels numéros sont clients de POOSSER.
 */

export interface PinResetLinkRequestResult {
  expiresInSeconds: number;
  retryAfterSeconds: number;
}

/** Adresse du lien : #nouveau-pin=<jeton>, lue par l'application au chargement. */
export function buildPinResetLink(token: string): string {
  const base = env.APP_PUBLIC_URL.replace(/\/+$/, "");
  return `${base}/app/#nouveau-pin=${token}`;
}

export async function requestPinResetLink(phoneE164: string, ip: string | null): Promise<PinResetLinkRequestResult> {
  // Mêmes plafonds que la demande de code : par numéro, délai entre deux
  // demandes, par adresse IP.
  const perPhone = await checkRateLimit(
    `pin_reset_link:phone:${phoneE164}`,
    env.RATE_LIMIT_OTP_REQUEST_PER_PHONE,
    env.RATE_LIMIT_OTP_REQUEST_PER_PHONE_WINDOW_SECONDS,
  );
  const cooldown = await checkRateLimit(`pin_reset_link_cooldown:${phoneE164}`, 1, env.RATE_LIMIT_OTP_RESEND_COOLDOWN_SECONDS);
  const perIp = ip
    ? await checkRateLimit(`pin_reset_link:ip:${ip}`, env.RATE_LIMIT_OTP_REQUEST_PER_IP, env.RATE_LIMIT_OTP_REQUEST_PER_IP_WINDOW_SECONDS)
    : { allowed: true, retryAfterSeconds: 0, remaining: 0 };
  if (!perPhone.allowed || !cooldown.allowed || !perIp.allowed) {
    throw Errors.rateLimited(Math.max(perPhone.retryAfterSeconds, cooldown.retryAfterSeconds, perIp.retryAfterSeconds));
  }

  const result: PinResetLinkRequestResult = {
    expiresInSeconds: env.PIN_RESET_LINK_TTL_SECONDS,
    retryAfterSeconds: env.RATE_LIMIT_OTP_RESEND_COOLDOWN_SECONDS,
  };

  const { rows } = await pool.query<{ id: string; status: string; email: string | null; locale: string | null }>(
    `SELECT u.id, u.status, p.email, p.locale FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.phone_e164 = $1`,
    [phoneE164],
  );
  const user = rows[0];
  // Pas de compte, compte suspendu/supprimé, ou compte sans adresse (créé avant
  // l'e-mail) : on ne fait rien de plus, et on répond exactement pareil.
  if (!user || user.status !== "active" || !user.email) return result;

  const token = generateOpaqueToken();
  const expiresAt = new Date(Date.now() + env.PIN_RESET_LINK_TTL_SECONDS * 1000);
  await withTransaction(async (client) => {
    // Un seul lien valable à la fois : le dernier demandé.
    await client.query(`UPDATE pin_reset_links SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL`, [user.id]);
    await client.query(
      `INSERT INTO pin_reset_links (user_id, token_hash, email, expires_at, request_ip) VALUES ($1, $2, $3, $4, $5)`,
      [user.id, hashOpaqueToken(token), user.email, expiresAt, ip],
    );
  });

  const minutes = Math.max(1, Math.round(env.PIN_RESET_LINK_TTL_SECONDS / 60));
  try {
    await emailProvider.sendPinResetLink(user.email, buildPinResetLink(token), minutes, asLocale(user.locale));
    recordSmsSent();
    await logSecurityEvent({ userId: user.id, type: "otp_requested", ip, metadata: { via: "pin_reset_link" } });
  } catch (err) {
    // Volontairement silencieux pour le demandeur (voir plus haut) : on
    // journalise, il pourra redemander un lien.
    recordSmsFailed((err as { code?: string }).code);
    logger.error({ code: (err as { code?: string }).code }, "[pinResetLink] envoi de l'e-mail échoué");
  }
  return result;
}

interface ValidLinkRow {
  id: string;
  user_id: string;
}

async function findValidLink(token: string): Promise<ValidLinkRow | null> {
  const { rows } = await pool.query<ValidLinkRow>(
    `SELECT l.id, l.user_id FROM pin_reset_links l JOIN users u ON u.id = l.user_id
      WHERE l.token_hash = $1 AND l.consumed_at IS NULL AND l.expires_at > now() AND u.status = 'active'`,
    [hashOpaqueToken(token)],
  );
  return rows[0] ?? null;
}

/** L'application vérifie le lien à l'ouverture, pour dire tout de suite s'il a expiré. */
export async function isPinResetLinkValid(token: string): Promise<boolean> {
  return (await findValidLink(token)) !== null;
}

/**
 * Consomme le lien (une seule fois, même si deux demandes arrivent en même
 * temps : la mise à jour conditionnelle ne réussit qu'une fois) et renvoie le
 * compte concerné. Tous les autres liens encore ouverts du compte sont fermés.
 */
export async function consumePinResetLink(token: string): Promise<string> {
  const tokenHash = hashOpaqueToken(token);
  const { rows } = await pool.query<{ user_id: string }>(
    `UPDATE pin_reset_links l SET consumed_at = now()
       FROM users u
      WHERE l.token_hash = $1 AND l.consumed_at IS NULL AND l.expires_at > now()
        AND u.id = l.user_id AND u.status = 'active'
      RETURNING l.user_id`,
    [tokenHash],
  );
  const userId = rows[0]?.user_id;
  if (!userId) throw Errors.pinResetLinkInvalid();
  await pool.query(`UPDATE pin_reset_links SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL`, [userId]);
  return userId;
}

/** Annule les liens encore ouverts d'un compte (PIN ou adresse e-mail changés entre-temps). */
export async function cancelPinResetLinks(client: PoolClient, userId: string): Promise<void> {
  await client.query(`UPDATE pin_reset_links SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL`, [userId]);
}
