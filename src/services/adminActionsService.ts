import { parsePhoneNumberFromString } from "libphonenumber-js";
import { pool } from "../db/pool.js";
import { logger } from "../lib/logger.js";

/**
 * Journal des actions de l'administrateur, en ajout seul. Rien de secret n'y
 * entre : ni mot de passe, ni PIN, ni code, et le numéro seulement masqué.
 */
export type AdminAction = "login" | "login_failed" | "search" | "unlock" | "feedback_status" | "feedback_reply" | "announcement_create" | "announcement_update" | "announcement_stop" | "email_added";

/** +237670000012 → "+237 6•• ••• •12" : on garde l'indicatif, le 1er et les 2 derniers chiffres. */
export function maskPhone(e164: string): string {
  const parsed = parsePhoneNumberFromString(e164);
  const cc = parsed?.countryCallingCode ?? "";
  const national = parsed ? String(parsed.nationalNumber) : e164.replace(/\D/g, "");
  if (national.length < 4) return "•••";
  const hidden = national[0] + "•".repeat(national.length - 3) + national.slice(-2);
  const grouped = hidden.replace(/(.{3})(?=.)/g, "$1 ");
  return cc ? `+${cc} ${grouped}` : grouped;
}

export async function recordAdminAction(input: {
  action: AdminAction;
  userId?: string | null;
  phoneMasked?: string | null;
  outcome?: string | null;
  ip?: string | null;
}): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO admin_actions (action, user_id, phone_masked, outcome, ip) VALUES ($1, $2, $3, $4, $5)`,
      [input.action, input.userId ?? null, input.phoneMasked ?? null, input.outcome ?? null, input.ip ?? null],
    );
  } catch (err) {
    // Une adresse IP mal formée ne doit pas faire échouer l'action elle-même :
    // on réessaie sans IP, et on le signale dans les journaux du serveur.
    logger.error({ err, action: input.action }, "[admin] écriture du journal échouée, nouvel essai sans IP");
    await pool.query(
      `INSERT INTO admin_actions (action, user_id, phone_masked, outcome) VALUES ($1, $2, $3, $4)`,
      [input.action, input.userId ?? null, input.phoneMasked ?? null, input.outcome ?? null],
    );
  }
}

export interface AdminJournalEntry {
  at: string;
  action: AdminAction;
  phoneMasked: string | null;
  outcome: string | null;
}

export async function listAdminActions(limit = 100): Promise<AdminJournalEntry[]> {
  const { rows } = await pool.query<{
    created_at: Date;
    action: AdminAction;
    phone_masked: string | null;
    outcome: string | null;
  }>(
    `SELECT created_at, action, phone_masked, outcome FROM admin_actions ORDER BY created_at DESC LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({
    at: r.created_at.toISOString(),
    action: r.action,
    phoneMasked: r.phone_masked,
    outcome: r.outcome,
  }));
}

// ---------------------------------------------------------------------------
// Aide aux utilisateurs
// ---------------------------------------------------------------------------

/**
 * Fiche d'aide : le strict nécessaire pour aider quelqu'un au téléphone.
 * Prénom (pour vérifier qu'on parle à la bonne personne), date d'inscription,
 * forfait, état du compte et du blocage. JAMAIS de nom de famille, d'adresse
 * mail, de montant, de compte, de transaction ni de budget.
 */
export interface SupportCard {
  phoneMasked: string;
  firstName: string | null;
  registeredAt: string;
  status: "active" | "suspended";
  plan: string;
  locked: boolean;
  lockedUntil: string | null;
  lastActiveAt: string | null;
  // Le compte a-t-il une adresse e-mail ? (oui/non seulement : l'adresse
  // elle-même n'est pas montrée à l'admin)
  hasEmail: boolean;
}

export async function findSupportCard(phoneE164: string, planName: (userId: string) => Promise<string>) {
  const { rows } = await pool.query<{
    id: string;
    status: "active" | "suspended" | "deleted";
    created_at: Date;
    pin_locked_until: Date | null;
    first_name: string | null;
    last_active: Date | null;
    email: string | null;
  }>(
    `
    SELECT u.id, u.status, u.created_at, p.first_name, p.email,
           GREATEST(u.pin_locked_until, (SELECT max(d.pin_locked_until) FROM devices d WHERE d.user_id = u.id)) AS pin_locked_until,
           (SELECT max(s.created_at) FROM sessions s WHERE s.user_id = u.id) AS last_active
    FROM users u
    LEFT JOIN user_profiles p ON p.user_id = u.id
    WHERE u.phone_e164 = $1 AND u.status <> 'deleted' AND u.pin_hash IS NOT NULL
    `,
    [phoneE164],
  );
  const row = rows[0];
  if (!row) return null;
  const locked = !!row.pin_locked_until && row.pin_locked_until.getTime() > Date.now();
  const card: SupportCard = {
    phoneMasked: maskPhone(phoneE164),
    firstName: row.first_name,
    registeredAt: row.created_at.toISOString(),
    status: row.status === "suspended" ? "suspended" : "active",
    plan: await planName(row.id),
    locked,
    lockedUntil: locked ? row.pin_locked_until!.toISOString() : null,
    lastActiveAt: row.last_active ? row.last_active.toISOString() : null,
    hasEmail: !!row.email,
  };
  return { userId: row.id, card };
}

/** Lève le blocage temporaire du PIN, sur le compte et sur ses appareils. Renvoie false si le compte n'était pas bloqué. */
export async function unlockAccount(userId: string): Promise<boolean> {
  let unlocked = 0;
  for (const [table, column] of [["users", "id"], ["devices", "user_id"]]) {
    const { rowCount } = await pool.query(
      `UPDATE ${table} SET pin_failed_attempts = 0, pin_locked_until = NULL
       WHERE ${column} = $1 AND (pin_locked_until > now() OR pin_failed_attempts > 0)`,
      [userId],
    );
    unlocked += rowCount ?? 0;
  }
  return unlocked > 0;
}

/**
 * Ajout par l'admin d'une adresse e-mail à un compte qui n'en a pas (maj45).
 * Ne remplace JAMAIS une adresse existante : sinon l'admin, ou quiconque lui
 * volerait son accès, pourrait détourner le lien « PIN oublié » de n'importe
 * quel compte. Renvoie "added", "already_set" ou "taken" (adresse d'un autre compte).
 */
export async function addEmailByAdmin(userId: string, email: string): Promise<"added" | "already_set" | "taken"> {
  const taken = await pool.query(`SELECT 1 FROM user_profiles WHERE email = $1 AND user_id <> $2`, [email, userId]);
  if (taken.rows[0]) return "taken";
  try {
    const { rowCount } = await pool.query(`UPDATE user_profiles SET email = $2 WHERE user_id = $1 AND email IS NULL`, [userId, email]);
    return (rowCount ?? 0) > 0 ? "added" : "already_set";
  } catch (err) {
    if ((err as { code?: string }).code === "23505") return "taken";
    throw err;
  }
}
