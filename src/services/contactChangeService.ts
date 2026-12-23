import { pool, withTransaction } from "../db/pool.js";
import { env } from "../config/env.js";
import { generateOtpCode, hashShortSecret, verifyShortSecret } from "../lib/crypto.js";
import { Errors } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { checkRateLimit, reserveCodeAttempt } from "./rateLimiter.js";
import { cancelPinResetLinks } from "./pinResetLinkService.js";
import { emailProvider } from "./email/index.js";
import { asLocale, type Locale } from "../i18n/index.js";
import { recordSmsFailed, recordSmsSent } from "../lib/healthMonitor.js";

/**
 * Écran « Modifier mon profil », étape 2 : changer l'adresse e-mail ou le
 * numéro de téléphone d'un compte.
 *
 * Ces deux informations servent à se connecter (téléphone) et à récupérer le
 * compte (e-mail, lien « PIN oublié »). La route vérifie donc d'abord le PIN de
 * connexion (mêmes compteurs et même blocage qu'à la connexion), puis on envoie
 * un code :
 *   - nouvel e-mail : le code part vers la NOUVELLE adresse, ce qui prouve
 *     qu'elle est bien lue ; l'ancienne adresse est prévenue après coup ;
 *   - nouveau numéro : le code part vers l'adresse e-mail du compte (plus de
 *     SMS : le numéro lui-même n'est pas prouvé, comme à l'inscription).
 * Rien ne change sur le compte tant que le code n'a pas été tapé.
 */

type ChangePurpose = "email_change" | "phone_change";

export interface ChangeCodeRequestResult {
  expiresInSeconds: number;
  retryAfterSeconds: number;
  /** Adresse qui reçoit le code, masquée (ex. « je***@gmail.com »). */
  sentTo: string;
}

export function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  const visible = local.slice(0, Math.min(2, Math.max(1, local.length - 1)));
  return `${visible}***@${domain}`;
}

async function accountContact(userId: string): Promise<{ email: string | null; phone: string; locale: Locale } | null> {
  const { rows } = await pool.query<{ email: string | null; phone_e164: string; locale: string }>(
    `SELECT p.email, p.locale, u.phone_e164 FROM users u JOIN user_profiles p ON p.user_id = u.id WHERE u.id = $1`,
    [userId],
  );
  return rows[0] ? { email: rows[0].email, phone: rows[0].phone_e164, locale: asLocale(rows[0].locale) } : null;
}

async function assertNotRateLimited(userId: string, target: string): Promise<void> {
  const perUser = await checkRateLimit(
    `contact_change:user:${userId}`,
    env.RATE_LIMIT_OTP_REQUEST_PER_PHONE,
    env.RATE_LIMIT_OTP_REQUEST_PER_PHONE_WINDOW_SECONDS,
  );
  const cooldown = await checkRateLimit(`contact_change_cooldown:${userId}`, 1, env.RATE_LIMIT_OTP_RESEND_COOLDOWN_SECONDS);
  const perTarget = await checkRateLimit(
    `contact_change:target:${target}`,
    env.RATE_LIMIT_OTP_REQUEST_PER_PHONE,
    env.RATE_LIMIT_OTP_REQUEST_PER_PHONE_WINDOW_SECONDS,
  );
  if (!perUser.allowed || !cooldown.allowed || !perTarget.allowed) {
    throw Errors.rateLimited(Math.max(perUser.retryAfterSeconds, cooldown.retryAfterSeconds, perTarget.retryAfterSeconds));
  }
}

async function createAndSendCode(
  userId: string,
  purpose: ChangePurpose,
  sendTo: string,
  newPhone: string | null,
  locale: Locale,
): Promise<ChangeCodeRequestResult> {
  const code = generateOtpCode();
  const codeHash = await hashShortSecret(code);
  const expiresAt = new Date(Date.now() + env.OTP_TTL_SECONDS * 1000);
  await withTransaction(async (client) => {
    // Une nouvelle demande annule les codes encore en attente pour ce compte.
    await client.query(`UPDATE email_verifications SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL`, [userId]);
    await client.query(
      `INSERT INTO email_verifications (user_id, email, code_hash, max_attempts, expires_at, purpose, new_phone)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [userId, sendTo, codeHash, env.OTP_MAX_ATTEMPTS, expiresAt, purpose, newPhone],
    );
  });

  try {
    await emailProvider.sendOtp(sendTo, code, purpose, locale);
    recordSmsSent();
  } catch (err) {
    recordSmsFailed((err as { code?: string }).code);
    throw err;
  }
  return {
    expiresInSeconds: env.OTP_TTL_SECONDS,
    retryAfterSeconds: env.RATE_LIMIT_OTP_RESEND_COOLDOWN_SECONDS,
    sentTo: maskEmail(sendTo),
  };
}

/** Vérifie le code et le consomme (une seule fois). Renvoie la demande validée. */
async function consumeCode(
  userId: string,
  purpose: ChangePurpose,
  code: string,
): Promise<{ email: string; newPhone: string | null }> {
  const { rows } = await pool.query<{
    id: string;
    email: string;
    new_phone: string | null;
    code_hash: string;
  }>(
    `SELECT id, email, new_phone, code_hash FROM email_verifications
      WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now()
      ORDER BY created_at DESC LIMIT 1`,
    [userId, purpose],
  );
  const challenge = rows[0];
  if (!challenge || !(await reserveCodeAttempt("email_verifications", challenge.id))) throw Errors.otpInvalid();
  if (!(await verifyShortSecret(challenge.code_hash, code))) throw Errors.otpInvalid();

  const consumed = await pool.query(
    `UPDATE email_verifications SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL RETURNING id`,
    [challenge.id],
  );
  if (!consumed.rows[0]) throw Errors.otpInvalid();
  return { email: challenge.email, newPhone: challenge.new_phone };
}

/** Un e-mail d'information qui ne part pas ne doit jamais annuler le changement. */
async function notify(email: string, subject: string, paragraphs: string[]): Promise<void> {
  try {
    await emailProvider.sendNotice(email, subject, paragraphs);
  } catch (err) {
    logger.error({ code: (err as { code?: string }).code }, "[contactChangeService] e-mail d'information non envoyé");
  }
}

/** Avertissements envoyés après un changement, dans la langue du compte. */
const AVERTISSEMENTS: Record<Locale, {
  bonjour: string;
  siCeNestPasVous: string;
  emailSujet: string;
  emailChange: (nouvelle: string) => string;
  numeroSujet: string;
  numeroChange: (fin: string) => string;
}> = {
  fr: {
    bonjour: "Bonjour,",
    siCeNestPasVous:
      "Si ce n'est pas vous, changez tout de suite votre code PIN dans POOSSER (Paramètres, Sécurité) " +
      "et prévenez l'équipe POOSSER depuis Paramètres, « Votre avis ».",
    emailSujet: "L'adresse e-mail de votre compte POOSSER a changé",
    emailChange: (nouvelle) =>
      `L'adresse e-mail de votre compte POOSSER vient d'être remplacée par ${nouvelle}. ` +
      "Cette adresse-ci ne recevra plus les messages de POOSSER.",
    numeroSujet: "Le numéro de votre compte POOSSER a changé",
    numeroChange: (fin) =>
      `Le numéro de téléphone de votre compte POOSSER a été changé. Pour vous connecter, utilisez désormais le numéro se terminant par ${fin}.`,
  },
  en: {
    bonjour: "Hello,",
    siCeNestPasVous:
      "If this was not you, change your PIN in POOSSER right away (Settings, Security) " +
      "and tell the POOSSER team under Settings, “Your feedback”.",
    emailSujet: "The email address of your POOSSER account has changed",
    emailChange: (nouvelle) =>
      `The email address of your POOSSER account has just been replaced by ${nouvelle}. ` +
      "This address will no longer receive messages from POOSSER.",
    numeroSujet: "The phone number of your POOSSER account has changed",
    numeroChange: (fin) =>
      `The phone number of your POOSSER account has been changed. From now on, sign in with the number ending in ${fin}.`,
  },
};

// ---------------------------------------------------------------------------
// Adresse e-mail
// ---------------------------------------------------------------------------

export async function requestEmailChange(userId: string, rawEmail: string): Promise<ChangeCodeRequestResult> {
  const email = rawEmail.trim().toLowerCase();
  const contact = await accountContact(userId);
  if (!contact) throw Errors.unauthorized();
  if (contact.email && contact.email.toLowerCase() === email) throw Errors.validation({ field: "newEmail" });

  await assertNotRateLimited(userId, `email:${email}`);

  const { rows } = await pool.query(`SELECT 1 FROM user_profiles WHERE email = $1 AND user_id <> $2`, [email, userId]);
  if (rows[0]) throw Errors.emailAlreadyRegistered();

  return createAndSendCode(userId, "email_change", email, null, contact.locale);
}

export async function confirmEmailChange(userId: string, code: string): Promise<{ oldEmail: string | null; newEmail: string }> {
  const { email: newEmail } = await consumeCode(userId, "email_change", code);
  const before = await accountContact(userId);
  if (!before) throw Errors.unauthorized();

  try {
    await withTransaction(async (client) => {
      await client.query(`UPDATE user_profiles SET email = $2, updated_at = now() WHERE user_id = $1`, [userId, newEmail]);
      // Un lien « PIN oublié » déjà parti vers l'ancienne adresse ne vaut plus rien.
      await cancelPinResetLinks(client, userId);
    });
  } catch (err) {
    // Index unique user_profiles_email_key : l'adresse a été prise entre-temps.
    if ((err as { code?: string }).code === "23505") throw Errors.emailAlreadyRegistered();
    throw err;
  }

  if (before.email && before.email.toLowerCase() !== newEmail.toLowerCase()) {
    const textes = AVERTISSEMENTS[before.locale];
    await notify(before.email, textes.emailSujet, [textes.bonjour, textes.emailChange(maskEmail(newEmail)), textes.siCeNestPasVous]);
  }
  return { oldEmail: before.email, newEmail };
}

// ---------------------------------------------------------------------------
// Numéro de téléphone
// ---------------------------------------------------------------------------

export async function requestPhoneChange(userId: string, newPhoneE164: string): Promise<ChangeCodeRequestResult> {
  const contact = await accountContact(userId);
  if (!contact) throw Errors.unauthorized();
  // Le code part vers l'adresse du compte : sans adresse, il faut d'abord en ajouter une.
  if (!contact.email) throw Errors.emailRequired();
  if (contact.phone === newPhoneE164) throw Errors.validation({ field: "newPhone" });

  await assertNotRateLimited(userId, `phone:${newPhoneE164}`);

  const { rows } = await pool.query(`SELECT 1 FROM users WHERE phone_e164 = $1 AND id <> $2`, [newPhoneE164, userId]);
  if (rows[0]) throw Errors.phoneAlreadyRegistered();

  return createAndSendCode(userId, "phone_change", contact.email, newPhoneE164, contact.locale);
}

export async function confirmPhoneChange(userId: string, code: string): Promise<{ oldPhone: string; newPhone: string }> {
  const { email, newPhone } = await consumeCode(userId, "phone_change", code);
  if (!newPhone) throw Errors.otpInvalid();
  const before = await accountContact(userId);
  if (!before) throw Errors.unauthorized();

  try {
    // Le nouveau numéro n'est pas prouvé (aucun SMS) : phone_verified_at est vidé,
    // comme pour une inscription faite avec un code reçu par e-mail.
    await pool.query(
      `UPDATE users SET phone_e164 = $2, phone_verified_at = NULL, updated_at = now() WHERE id = $1`,
      [userId, newPhone],
    );
  } catch (err) {
    if ((err as { code?: string }).code === "23505") throw Errors.phoneAlreadyRegistered();
    throw err;
  }

  const textes = AVERTISSEMENTS[before.locale];
  await notify(email, textes.numeroSujet, [textes.bonjour, textes.numeroChange(newPhone.slice(-3)), textes.siCeNestPasVous]);
  return { oldPhone: before.phone, newPhone };
}
