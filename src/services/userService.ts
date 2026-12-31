import type { PoolClient } from "pg";
import { pool, withTransaction } from "../db/pool.js";
import { hashShortSecret } from "../lib/crypto.js";
import { Errors } from "../lib/errors.js";
import { env } from "../config/env.js";
import { grantPlan } from "./entitlementService.js";
import { upsertDevice, type DeviceInput } from "./deviceService.js";
import { createSession, type SessionTokens } from "./sessionService.js";
import { logSecurityEvent } from "./securityEventService.js";

export interface UserRow {
  id: string;
  phone_e164: string;
  status: "active" | "suspended" | "deleted";
  pin_hash: string | null;
  pin_failed_attempts: number;
  pin_locked_until: Date | null;
  created_at: Date;
}

export interface PublicUser {
  id: string;
  phone: string;
  firstName: string;
  lastName: string;
  displayName: string | null;
  email: string | null;
  profileType: string;
  locale: string;
  currency: string;
  /** AAAA-MM-JJ, facultative. */
  birthDate: string | null;
  /** 1 à 31 (31 = dernier jour du mois), facultatif. */
  payDay: number | null;
  createdAt: string;
}

// Codes ISO 4217 acceptés comme devise de compte — doit rester synchronisé
// avec le CHECK de migrations/027_user_currency.sql et avec
// SUPPORTED_CURRENCIES côté frontend (public/app/index.html).
export const SUPPORTED_CURRENCIES = ["XAF", "XOF", "EUR", "USD", "GBP", "CAD"] as const;
export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

// Langues du compte — synchronisé avec le CHECK de migrations/004_user_profiles.sql.
export const SUPPORTED_LOCALES = ["fr", "en"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export async function findUserByPhone(phoneE164: string): Promise<UserRow | null> {
  const { rows } = await pool.query<UserRow>(`SELECT * FROM users WHERE phone_e164 = $1`, [phoneE164]);
  return rows[0] ?? null;
}

export async function findUserById(userId: string): Promise<UserRow | null> {
  const { rows } = await pool.query<UserRow>(`SELECT * FROM users WHERE id = $1`, [userId]);
  return rows[0] ?? null;
}

export async function getPublicUser(
  userId: string,
  client: PoolClient | typeof pool = pool,
): Promise<PublicUser | null> {
  const { rows } = await client.query(
    `
    SELECT u.id, u.phone_e164, u.created_at,
           p.first_name, p.last_name, p.display_name, p.email, p.profile_type_code, p.locale, p.currency,
           to_char(p.birth_date, 'YYYY-MM-DD') AS birth_date, p.pay_day
    FROM users u
    JOIN user_profiles p ON p.user_id = u.id
    WHERE u.id = $1
    `,
    [userId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    phone: row.phone_e164,
    firstName: row.first_name,
    lastName: row.last_name,
    displayName: row.display_name,
    email: row.email,
    profileType: row.profile_type_code,
    locale: row.locale,
    currency: row.currency,
    birthDate: row.birth_date,
    payDay: row.pay_day,
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * Écran « Modifier mon profil » : prénom, nom, type de profil, date de naissance,
 * jour de paie (et devise, langue). `null` efface une information facultative.
 * Les montants déjà enregistrés ne sont jamais convertis quand la devise
 * change : POOSSER reste « devise unique par compte ».
 * Ne met à jour QUE les champs fournis, et uniquement sur la ligne de
 * l'utilisateur connecté (WHERE user_id). Le type de profil est vérifié
 * contre la liste active, comme à l'inscription.
 */
export interface ProfileUpdate {
  currency?: SupportedCurrency;
  locale?: SupportedLocale;
  firstName?: string;
  lastName?: string;
  profileTypeCode?: string;
  birthDate?: string | null;
  payDay?: number | null;
}

export async function updateUserProfile(
  userId: string,
  update: ProfileUpdate,
): Promise<PublicUser | null> {
  if (update.profileTypeCode !== undefined) {
    const check = await pool.query(
      `SELECT 1 FROM profile_types WHERE code = $1 AND is_active = true`,
      [update.profileTypeCode],
    );
    if (!check.rows[0]) throw Errors.validation({ field: "profileTypeCode" });
  }

  const columns: Record<keyof ProfileUpdate, string> = {
    currency: "currency",
    locale: "locale",
    firstName: "first_name",
    lastName: "last_name",
    profileTypeCode: "profile_type_code",
    birthDate: "birth_date",
    payDay: "pay_day",
  };
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const key of Object.keys(columns) as (keyof ProfileUpdate)[]) {
    const value = update[key];
    if (value === undefined) continue;
    values.push(value);
    sets.push(`${columns[key]} = $${values.length}`);
  }
  if (sets.length === 0) return getPublicUser(userId);

  values.push(userId);
  const { rowCount } = await pool.query(
    `UPDATE user_profiles SET ${sets.join(", ")}, updated_at = now() WHERE user_id = $${values.length}`,
    values,
  );
  if (!rowCount) return null;
  return getPublicUser(userId);
}

export interface RegisterInput {
  phoneE164: string;
  firstName: string;
  lastName: string;
  displayName?: string;
  email?: string;
  // false quand le code a été reçu par e-mail (maj42) : le numéro n'est alors
  // pas prouvé, phone_verified_at reste vide.
  phoneVerified?: boolean;
  profileTypeCode: string;
  pin: string;
  device: DeviceInput;
  ip: string | null;
}

export interface RegisterResult {
  user: PublicUser;
  tokens: SessionTokens;
}

/**
 * Toute la création de compte est une seule transaction SQL : soit tout est
 * créé (utilisateur, profil, appareil principal, session), soit rien ne l'est.
 */
export async function registerUser(input: RegisterInput): Promise<RegisterResult> {
  const existing = await findUserByPhone(input.phoneE164);
  if (existing) throw Errors.phoneAlreadyRegistered();

  if (input.email) {
    const emailTaken = await pool.query(`SELECT 1 FROM user_profiles WHERE email = $1`, [input.email]);
    if (emailTaken.rows[0]) throw Errors.emailAlreadyRegistered();
  }

  const profileTypeCheck = await pool.query<{ code: string }>(
    `SELECT code FROM profile_types WHERE code = $1 AND is_active = true`,
    [input.profileTypeCode],
  );
  if (!profileTypeCheck.rows[0]) {
    throw Errors.validation({ field: "profileTypeCode" });
  }

  const pinHash = await hashShortSecret(input.pin);

  return withTransaction(async (client: PoolClient) => {
    const userResult = await client.query<{ id: string }>(
      `
      INSERT INTO users (phone_e164, phone_verified_at, pin_hash, pin_algo, pin_updated_at)
      VALUES ($1, CASE WHEN $3 THEN now() END, $2, 'argon2id', now())
      RETURNING id
      `,
      [input.phoneE164, pinHash, input.phoneVerified !== false],
    );
    const userId = userResult.rows[0]!.id;

    await client.query(
      `
      INSERT INTO user_profiles (user_id, first_name, last_name, display_name, email, profile_type_code)
      VALUES ($1, $2, $3, $4, $5, $6)
      `,
      [
        userId,
        input.firstName,
        input.lastName,
        input.displayName ?? null,
        input.email ?? null,
        input.profileTypeCode,
      ],
    );

    // Essai Premium offert à l'inscription (PLAN_TRIAL_DAYS, 30 jours par
    // défaut ; 0 = pas d'essai), seulement une fois les formules allumées
    // (PLANS_ENFORCED) : l'essai démarre avec l'ouverture des ventes. Les
    // inscrits d'avant restent sans abonnement et reçoivent le Premium de
    // courtoisie (npm run grant:courtesy) au moment de l'allumage.
    // Dans la même transaction que le compte. À l'échéance, resolvePlan le
    // ramène seul au Gratuit.
    if (env.PLANS_ENFORCED && env.PLAN_TRIAL_DAYS > 0) {
      await grantPlan(
        userId,
        {
          planCode: "premium",
          status: "trialing",
          periodEnd: new Date(Date.now() + env.PLAN_TRIAL_DAYS * 24 * 60 * 60 * 1000),
        },
        client,
      );
    }

    const { device } = await upsertDevice(client, userId, input.device, input.ip, true);
    const tokens = await createSession(client, userId, device.id);

    await logSecurityEvent(
      {
        userId,
        deviceId: device.id,
        type: "account_created",
        ip: input.ip,
      },
      client,
    );
    await logSecurityEvent(
      {
        userId,
        deviceId: device.id,
        type: "login_success",
        ip: input.ip,
        metadata: { via: "registration" },
      },
      client,
    );

    const user = await getPublicUser(userId, client);
    if (!user) {
      // Ne devrait jamais arriver : on vient d'insérer user + profil dans la
      // même transaction. Si ça arrive quand même, on préfère un échec net
      // (et un rollback de toute la transaction) à un `!` silencieux.
      throw new Error("[registerUser] utilisateur introuvable juste après sa création");
    }
    return { user, tokens };
  });
}
