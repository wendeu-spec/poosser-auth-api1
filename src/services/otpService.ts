import { randomUUID } from "node:crypto";
import { recordSmsFailed, recordSmsSent } from "../lib/healthMonitor.js";
import { pool } from "../db/pool.js";
import { env } from "../config/env.js";
import { constantTimeEqual, generateOtpCode, hashShortSecret, isWeakPin, verifyShortSecret } from "../lib/crypto.js";
import { signOtpTicket, verifyOtpTicket, type OtpTicketClaims } from "../lib/jwt.js";
import { checkRateLimit, reserveCodeAttempt } from "./rateLimiter.js";
import { smsProvider } from "./sms/index.js";
import { emailProvider } from "./email/index.js";
import { asLocale, type Locale } from "../i18n/index.js";
import { logSecurityEvent } from "./securityEventService.js";
import { Errors } from "../lib/errors.js";
import { logger } from "../lib/logger.js";

export type OtpPurpose = "registration" | "account_recovery";

/**
 * Code d'invitation de la période de test (voir PILOT_INVITE_CODE dans
 * src/config/env.ts). Ne vaut QUE pour l'inscription. Refusé s'il est trivial
 * (123456, 000000...), si la date de fin est absente ou dépassée.
 */
export function isPilotInviteActive(now: Date = new Date()): boolean {
  const invite = env.PILOT_INVITE_CODE;
  const until = env.PILOT_INVITE_UNTIL;
  if (!invite || !until || isWeakPin(invite)) return false;
  const end = Date.parse(`${until}T23:59:59+01:00`);
  return !Number.isNaN(end) && now.getTime() <= end;
}

export function isPilotInviteCode(purpose: OtpPurpose, code: string, now: Date = new Date()): boolean {
  if (purpose !== "registration" || !isPilotInviteActive(now)) return false;
  return constantTimeEqual(code, env.PILOT_INVITE_CODE);
}

export interface RequestOtpResult {
  expiresInSeconds: number;
  retryAfterSeconds: number;
}

/**
 * Demande l'envoi d'un OTP. La réponse retournée est TOUJOURS de la même forme,
 * que le numéro soit déjà enregistré ou non, et qu'un SMS ait été effectivement
 * envoyé ou non — c'est la contre-mesure principale contre l'énumération de
 * comptes sur ce endpoint (§2 et §18 du cahier des charges).
 */
export async function requestOtp(
  phoneE164: string,
  purpose: OtpPurpose,
  ip: string | null,
  userAgent: string | null,
  email?: string | null,
  // Langue de l'écran d'où part la demande ; pour une récupération, celle du compte.
  locale: Locale = "fr",
): Promise<RequestOtpResult> {
  // Canal e-mail (maj42) : à l'inscription, l'adresse est obligatoire ; elle
  // est fournie par le formulaire. Pour la récupération, on prend celle du
  // compte (jamais une adresse fournie par le demandeur).
  const viaEmail = env.OTP_CHANNEL === "email";
  const registrationEmail = viaEmail && purpose === "registration" ? (email ?? "").trim().toLowerCase() : null;
  if (viaEmail && purpose === "registration" && !registrationEmail) {
    throw Errors.validation({ field: "email" });
  }

  const perPhone = await checkRateLimit(
    `otp_request:phone:${purpose}:${phoneE164}`,
    env.RATE_LIMIT_OTP_REQUEST_PER_PHONE,
    env.RATE_LIMIT_OTP_REQUEST_PER_PHONE_WINDOW_SECONDS,
  );
  const cooldown = await checkRateLimit(
    `otp_resend_cooldown:${purpose}:${phoneE164}`,
    1,
    env.RATE_LIMIT_OTP_RESEND_COOLDOWN_SECONDS,
  );
  const perIp = ip
    ? await checkRateLimit(
        `otp_request:ip:${ip}`,
        env.RATE_LIMIT_OTP_REQUEST_PER_IP,
        env.RATE_LIMIT_OTP_REQUEST_PER_IP_WINDOW_SECONDS,
      )
    : { allowed: true, retryAfterSeconds: 0, remaining: 0 };

  // Même plafond par adresse que par numéro : sans lui, on pourrait inonder
  // une boîte e-mail en changeant de numéro à chaque demande.
  const perEmail = registrationEmail
    ? await checkRateLimit(
        `otp_request:email:${registrationEmail}`,
        env.RATE_LIMIT_OTP_REQUEST_PER_PHONE,
        env.RATE_LIMIT_OTP_REQUEST_PER_PHONE_WINDOW_SECONDS,
      )
    : { allowed: true, retryAfterSeconds: 0, remaining: 0 };

  if (!perPhone.allowed || !cooldown.allowed || !perIp.allowed || !perEmail.allowed) {
    const retryAfterSeconds = Math.max(
      perPhone.retryAfterSeconds,
      cooldown.retryAfterSeconds,
      perIp.retryAfterSeconds,
      perEmail.retryAfterSeconds,
    );
    throw Errors.rateLimited(retryAfterSeconds);
  }

  let shouldActuallySend = true;
  // Adresse à laquelle le code partira ; null = par SMS.
  let targetEmail: string | null = registrationEmail;
  let targetLocale = locale;
  if (purpose === "account_recovery") {
    const { rows } = await pool.query<{ id: string; email: string | null; locale: string | null }>(
      `SELECT u.id, p.email, p.locale FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.phone_e164 = $1`,
      [phoneE164],
    );
    shouldActuallySend = rows.length > 0;
    // Compte sans e-mail (créé avant maj42) : repli sur le SMS.
    if (viaEmail && rows[0]?.email) targetEmail = rows[0].email;
    if (rows[0]) targetLocale = asLocale(rows[0].locale);
    // Si le compte n'existe pas, on ne fait RIEN d'observable de plus : pas de SMS,
    // pas de ligne otp_challenges, mais une réponse strictement identique plus bas.
  }

  if (shouldActuallySend) {
    // Invalide tout challenge encore actif pour ce couple (téléphone, motif) : un
    // seul OTP valable à la fois.
    await pool.query(
      `UPDATE otp_challenges SET consumed_at = now() WHERE phone_e164 = $1 AND purpose = $2 AND consumed_at IS NULL`,
      [phoneE164, purpose],
    );

    const code = generateOtpCode();
    const codeHash = await hashShortSecret(code);
    const expiresAt = new Date(Date.now() + env.OTP_TTL_SECONDS * 1000);

    await pool.query(
      `
      INSERT INTO otp_challenges (phone_e164, purpose, code_hash, max_attempts, expires_at, request_ip, request_user_agent, email)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `,
      [phoneE164, purpose, codeHash, env.OTP_MAX_ATTEMPTS, expiresAt, ip, userAgent, targetEmail],
    );

    // Un échec d'envoi doit remonter à l'utilisateur : sans cela il reste
    // devant l'écran « saisissez votre code » à attendre un SMS qui ne
    // viendra pas (maj36).
    //
    // SAUF pour la récupération de compte. Ce chemin répond volontairement la
    // MÊME chose que le compte existe ou non (voir shouldActuallySend
    // au-dessus) : faire remonter l'erreur ici révélerait, pendant une panne
    // d'envoi, quels numéros ont un compte chez POOSSER. On journalise, et
    // l'utilisateur redemande un code.
    try {
      if (targetEmail) await emailProvider.sendOtp(targetEmail, code, purpose, targetLocale);
      else await smsProvider.sendOtp(phoneE164, code, purpose);
      recordSmsSent();
    } catch (err) {
      recordSmsFailed((err as { code?: string }).code);
      // Pendant la période de test, une panne d'envoi ne doit pas bloquer
      // l'inscription : le testeur passe à l'écran du code et tape son code
      // d'invitation. Hors période de test, l'échec remonte (maj36).
      if (purpose === "registration" && !isPilotInviteActive()) throw err;
      if (purpose === "registration") {
        logger.error(
          { purpose, code: (err as { code?: string }).code },
          "[otpService] envoi du code d'inscription échoué — code d'invitation actif, on continue",
        );
      } else {
        logger.error(
          { purpose, code: (err as { code?: string }).code },
          "[otpService] envoi du code de récupération échoué — réponse volontairement identique",
        );
      }
    }
    await logSecurityEvent({
      type: "otp_requested",
      ip,
      userAgent,
      metadata: { purpose, channel: targetEmail ? "email" : "sms" },
    });
  }

  return {
    expiresInSeconds: env.OTP_TTL_SECONDS,
    retryAfterSeconds: env.RATE_LIMIT_OTP_RESEND_COOLDOWN_SECONDS,
  };
}

export interface VerifyOtpResult {
  otpVerificationTicket: string;
  expiresInSeconds: number;
}

export async function verifyOtp(
  phoneE164: string,
  purpose: OtpPurpose,
  code: string,
  ip: string | null,
): Promise<VerifyOtpResult> {
  const perPhone = await checkRateLimit(
    `otp_verify:phone:${purpose}:${phoneE164}`,
    env.RATE_LIMIT_OTP_VERIFY_PER_PHONE,
    env.RATE_LIMIT_OTP_VERIFY_PER_PHONE_WINDOW_SECONDS,
  );
  if (!perPhone.allowed) {
    throw Errors.rateLimited(perPhone.retryAfterSeconds);
  }

  const { rows } = await pool.query<{
    id: string;
    code_hash: string;
    expires_at: Date;
    email: string | null;
  }>(
    `
    SELECT id, code_hash, expires_at, email
    FROM otp_challenges
    WHERE phone_e164 = $1 AND purpose = $2 AND consumed_at IS NULL
    ORDER BY created_at DESC
    LIMIT 1
    `,
    [phoneE164, purpose],
  );
  const challenge = rows[0];

  if (!challenge) {
    await logSecurityEvent({ type: "otp_invalid", ip, metadata: { purpose, reason: "no_active_challenge" } });
    throw Errors.otpInvalid();
  }

  if (challenge.expires_at.getTime() < Date.now()) {
    await logSecurityEvent({ type: "otp_expired", ip, metadata: { purpose } });
    throw Errors.otpInvalid();
  }

  if (!(await reserveCodeAttempt("otp_challenges", challenge.id))) {
    await logSecurityEvent({ type: "otp_invalid", ip, metadata: { purpose, reason: "max_attempts_reached" } });
    throw Errors.otpInvalid();
  }

  const viaInvite = isPilotInviteCode(purpose, code);
  const isValid = viaInvite || (await verifyShortSecret(challenge.code_hash, code));
  if (!isValid) {
    await logSecurityEvent({ type: "otp_invalid", ip, metadata: { purpose, reason: "wrong_code" } });
    throw Errors.otpInvalid();
  }

  const consumed = await pool.query(
    `UPDATE otp_challenges SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL`,
    [challenge.id],
  );
  if (!consumed.rowCount) throw Errors.otpInvalid();
  if (viaInvite) {
    logger.info({ phoneE164, purpose }, "[otp] inscription par code d'invitation (période de test)");
  }

  if (purpose === "registration") await assertNotAlreadyRegistered(phoneE164, viaInvite ? null : challenge.email);

  // L'adresse vérifiée voyage dans le ticket signé : c'est elle que
  // /auth/register enregistre, pas celle que le formulaire renverrait.
  const ticket = signOtpTicket({
    phone: phoneE164,
    purpose,
    jti: randomUUID(),
    ...(challenge.email ? { email: challenge.email } : {}),
  });
  return { otpVerificationTicket: ticket, expiresInSeconds: env.OTP_TICKET_TTL_SECONDS };
}

/**
 * Inscription : dit dès le bon code tapé, et pas après le choix du PIN, que le
 * numéro ou l'adresse a déjà un compte. Jamais avant le code (requestOtp répond
 * toujours pareil). `email` = adresse dont la personne vient de prouver qu'elle
 * lit la boîte, donc on peut lui rappeler la fin du numéro du compte ; null si
 * rien n'a été prouvé (SMS, code d'invitation). /auth/register revérifie.
 */
async function assertNotAlreadyRegistered(phoneE164: string, email: string | null): Promise<void> {
  const byPhone = await pool.query(`SELECT 1 FROM users WHERE phone_e164 = $1`, [phoneE164]);
  if (byPhone.rows[0]) throw Errors.phoneAlreadyRegistered();
  if (!email) return;
  const byEmail = await pool.query<{ phone_e164: string }>(
    `SELECT u.phone_e164 FROM user_profiles p JOIN users u ON u.id = p.user_id WHERE p.email = $1`,
    [email],
  );
  if (byEmail.rows[0]) throw Errors.emailAlreadyRegistered({ phoneEnding: byEmail.rows[0].phone_e164.slice(-3) });
}

/**
 * Valide un otpVerificationTicket ET le marque comme utilisé de façon atomique
 * (INSERT ... ON CONFLICT DO NOTHING dans used_otp_tickets). Un ticket ne peut
 * donc jamais servir deux fois, même s'il est encore dans sa fenêtre de validité
 * JWT — cf. migrations/013_used_otp_tickets.sql pour la justification.
 */
export async function consumeOtpTicket(
  ticket: string,
  expectedPurpose: OtpPurpose,
): Promise<OtpTicketClaims> {
  let claims: OtpTicketClaims;
  try {
    claims = verifyOtpTicket(ticket);
  } catch {
    throw Errors.otpTicketInvalid();
  }

  if (claims.purpose !== expectedPurpose) {
    throw Errors.otpTicketInvalid();
  }

  const expiresAt = new Date(Date.now() + env.OTP_TICKET_TTL_SECONDS * 1000);
  const { rowCount } = await pool.query(
    `INSERT INTO used_otp_tickets (jti, expires_at) VALUES ($1, $2) ON CONFLICT (jti) DO NOTHING`,
    [claims.jti, expiresAt],
  );
  if (rowCount === 0) {
    // jti déjà présent : ce ticket a déjà été consommé une première fois.
    throw Errors.otpTicketInvalid();
  }

  return claims;
}
