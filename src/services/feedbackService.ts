import { pool } from "../db/pool.js";
import { maskPhone } from "./adminActionsService.js";

/**
 * Retours des utilisateurs : bug, question ou idée, envoyés depuis l'app.
 *
 * Côté utilisateur : on ne peut qu'ENVOYER un retour, rattaché à son propre
 * compte (user_id vient du jeton, jamais du corps de la requête).
 * Côté admin : liste des retours avec le prénom et le numéro MASQUÉ, sauf si
 * la personne a accepté d'être recontactée — alors le numéro entier.
 */
export type FeedbackKind = "bug" | "question" | "idee";
export type FeedbackStatus = "nouveau" | "traite";

export async function createFeedback(userId: string, input: { kind: FeedbackKind; message: string; contactOk: boolean; appVersion?: string | undefined }) {
  const { rows } = await pool.query<{ id: string; created_at: Date }>(
    `INSERT INTO feedback (user_id, kind, message, contact_ok, app_version) VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at`,
    [userId, input.kind, input.message, input.contactOk, input.appVersion ?? null],
  );
  return { id: rows[0]!.id, createdAt: rows[0]!.created_at.toISOString() };
}

export interface AdminFeedbackItem {
  id: string;
  kind: FeedbackKind;
  message: string;
  status: FeedbackStatus;
  createdAt: string;
  handledAt: string | null;
  firstName: string | null;
  contactOk: boolean;
  /** Numéro entier si la personne accepte d'être recontactée, masqué sinon. */
  phone: string;
  /** Version de l'application à l'envoi ; null si elle n'était pas connue. */
  appVersion: string | null;
}

export async function listFeedbackForAdmin(status?: FeedbackStatus) {
  const { rows } = await pool.query<{
    id: string; kind: FeedbackKind; message: string; status: FeedbackStatus;
    created_at: Date; handled_at: Date | null; contact_ok: boolean;
    phone_e164: string; first_name: string | null; app_version: string | null;
  }>(
    `
    SELECT f.id, f.kind, f.message, f.status, f.created_at, f.handled_at, f.contact_ok, f.app_version,
           u.phone_e164, p.first_name
    FROM feedback f
    JOIN users u ON u.id = f.user_id
    LEFT JOIN user_profiles p ON p.user_id = f.user_id
    WHERE ($1::text IS NULL OR f.status = $1)
    ORDER BY (f.status = 'nouveau') DESC, f.created_at DESC
    LIMIT 200
    `,
    [status ?? null],
  );
  const counts = await pool.query<{ kind: FeedbackKind; status: FeedbackStatus; n: number }>(
    `SELECT kind, status, count(*)::int AS n FROM feedback GROUP BY kind, status`,
  );
  const summary = { nouveau: 0, traite: 0, bug: 0, question: 0, idee: 0 };
  for (const c of counts.rows) {
    summary[c.status] += c.n;
    if (c.status === "nouveau") summary[c.kind] += c.n;
  }
  const items: AdminFeedbackItem[] = rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    message: r.message,
    status: r.status,
    createdAt: r.created_at.toISOString(),
    handledAt: r.handled_at?.toISOString() ?? null,
    firstName: r.first_name,
    contactOk: r.contact_ok,
    phone: r.contact_ok ? r.phone_e164 : maskPhone(r.phone_e164),
    appVersion: r.app_version,
  }));
  /** summary.bug / question / idee = retours NON traités de ce type. */
  return { summary, items };
}

/** Change le statut ; renvoie le numéro masqué pour le journal, ou null si introuvable. */
export async function setFeedbackStatus(id: string, status: FeedbackStatus) {
  const { rows } = await pool.query<{ user_id: string; phone_e164: string }>(
    `
    UPDATE feedback f
    SET status = $2, handled_at = CASE WHEN $2 = 'traite' THEN now() ELSE NULL END
    FROM users u
    WHERE f.id = $1 AND u.id = f.user_id
    RETURNING f.user_id, u.phone_e164
    `,
    [id, status],
  );
  const r = rows[0];
  return r ? { userId: r.user_id, phoneMasked: maskPhone(r.phone_e164) } : null;
}
