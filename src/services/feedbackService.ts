import { pool } from "../db/pool.js";
import { maskPhone } from "./adminActionsService.js";

/**
 * Aide : bug, question ou idée envoyés depuis l'app, et réponses de l'équipe.
 *
 * Côté utilisateur : chacun écrit et lit SES conversations seulement (user_id
 * vient du jeton, jamais du corps de la requête).
 * Côté admin : le prénom et le numéro MASQUÉ. Exception : les messages envoyés
 * avant la 0.9.5 avec la case « recontactez-moi » gardent le numéro entier.
 */
export type FeedbackKind = "bug" | "question" | "idee";
export type FeedbackStatus = "nouveau" | "traite";

export async function createFeedback(userId: string, input: { kind: FeedbackKind; message: string; contactOk: boolean; appVersion?: string | undefined; announcementId?: string | undefined }) {
  const { rows } = await pool.query<{ id: string; created_at: Date }>(
    // Annonce inconnue : on garde le message, sans le lien vers elle.
    `INSERT INTO feedback (user_id, kind, message, contact_ok, app_version, announcement_id)
     VALUES ($1, $2, $3, $4, $5, (SELECT id FROM announcements WHERE id = $6 AND starts_at <= now()))
     RETURNING id, created_at`,
    [userId, input.kind, input.message, input.contactOk, input.appVersion ?? null, input.announcementId ?? null],
  );
  return { id: rows[0]!.id, createdAt: rows[0]!.created_at.toISOString() };
}

/** Suite d'une conversation, après le premier message. */
export interface FeedbackMessage {
  author: "user" | "equipe";
  message: string;
  createdAt: string;
}

// Date en texte ISO, comme les autres dates de l'API.
const MESSAGES_SQL = `
  COALESCE((
    SELECT json_agg(json_build_object(
             'author', m.author, 'message', m.message,
             'createdAt', to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
           ORDER BY m.created_at, m.id)
    FROM feedback_messages m WHERE m.feedback_id = f.id
  ), '[]'::json) AS messages`;

interface UserRow {
  id: string; kind: FeedbackKind; message: string; status: FeedbackStatus; created_at: Date; unread: boolean;
  announcement_id: string | null; announcement_title: string | null; messages: FeedbackMessage[];
}

async function readForUser(userId: string, id?: string) {
  const { rows } = await pool.query<UserRow>(
    `
    SELECT f.id, f.kind, f.message, f.status, f.created_at, f.unread, f.announcement_id,
           a.title AS announcement_title, ${MESSAGES_SQL}
    FROM feedback f
    LEFT JOIN announcements a ON a.id = f.announcement_id
    WHERE f.user_id = $1 AND ($2::uuid IS NULL OR f.id = $2)
    ORDER BY f.unread DESC,
             COALESCE((SELECT max(m.created_at) FROM feedback_messages m WHERE m.feedback_id = f.id), f.created_at) DESC
    LIMIT 50
    `,
    [userId, id ?? null],
  );
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    message: r.message,
    createdAt: r.created_at.toISOString(),
    unread: r.unread,
    /** Lu par l'équipe (répondu ou classé). */
    handled: r.status === "traite",
    announcement: r.announcement_id ? { title: r.announcement_title } : null,
    messages: r.messages,
  }));
}

export async function listFeedbackForUser(userId: string) {
  return readForUser(userId);
}

/** Marque la réponse lue et renvoie la conversation à jour ; null si elle n'est pas à cette personne. */
export async function openFeedback(userId: string, id: string) {
  const { rowCount } = await pool.query(`UPDATE feedback SET unread = false WHERE id = $1 AND user_id = $2`, [id, userId]);
  return rowCount ? (await readForUser(userId, id))[0]! : null;
}

/** La personne écrit une suite : la conversation revient « à traiter ». */
export async function addUserMessage(userId: string, id: string, message: string) {
  const { rowCount } = await pool.query(
    `
    WITH f AS (
      UPDATE feedback SET status = 'nouveau', handled_at = NULL WHERE id = $1 AND user_id = $2 RETURNING id
    )
    INSERT INTO feedback_messages (feedback_id, author, message) SELECT id, 'user', $3 FROM f
    `,
    [id, userId, message],
  );
  return rowCount ? (await readForUser(userId, id))[0]! : null;
}

/**
 * Réponse de l'équipe. `seen` = nombre de suites de la personne affichées à
 * l'administrateur : si elle a écrit entre-temps, on refuse ("changed") pour
 * que son nouveau message ne soit pas classé sans avoir été lu.
 */
export async function replyToFeedback(id: string, message: string, seen: number) {
  const { rows } = await pool.query<{ user_id: string; phone_e164: string }>(
    `
    WITH f AS (
      UPDATE feedback SET status = 'traite', handled_at = now(), unread = true
      WHERE id = $1 AND (SELECT count(*) FROM feedback_messages WHERE feedback_id = $1 AND author = 'user') = $3
      RETURNING id, user_id
    ), m AS (
      INSERT INTO feedback_messages (feedback_id, author, message) SELECT id, 'equipe', $2 FROM f
    )
    SELECT f.user_id, u.phone_e164 FROM f JOIN users u ON u.id = f.user_id
    `,
    [id, message, seen],
  );
  const r = rows[0];
  if (r) return { userId: r.user_id, phoneMasked: maskPhone(r.phone_e164) };
  const { rowCount } = await pool.query(`SELECT 1 FROM feedback WHERE id = $1`, [id]);
  return rowCount ? ("changed" as const) : null;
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
  /** Annonce à laquelle la personne répond. */
  announcement: { title: string | null } | null;
  messages: FeedbackMessage[];
}

export async function listFeedbackForAdmin(status?: FeedbackStatus) {
  const { rows } = await pool.query<{
    id: string; kind: FeedbackKind; message: string; status: FeedbackStatus;
    created_at: Date; handled_at: Date | null; contact_ok: boolean;
    phone_e164: string; first_name: string | null; app_version: string | null;
    announcement_id: string | null; announcement_title: string | null; messages: FeedbackMessage[];
  }>(
    `
    SELECT f.id, f.kind, f.message, f.status, f.created_at, f.handled_at, f.contact_ok, f.app_version,
           u.phone_e164, p.first_name, f.announcement_id, a.title AS announcement_title, ${MESSAGES_SQL}
    FROM feedback f
    LEFT JOIN announcements a ON a.id = f.announcement_id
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
    announcement: r.announcement_id ? { title: r.announcement_title } : null,
    messages: r.messages,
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
