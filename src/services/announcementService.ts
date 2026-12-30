import { pool } from "../db/pool.js";

/**
 * Annonces de l'administrateur à tous les utilisateurs. Un simple texte court,
 * affiché en bandeau dans l'application. Rien de personnel, rien de ciblé.
 *
 * Une annonce peut être programmée : starts_at est alors dans le futur. Aucune
 * tâche planifiée : l'annonce devient visible d'elle-même, parce que la lecture
 * compare starts_at à l'heure du serveur de base de données.
 */
export type AnnouncementLevel = "info" | "maintenance" | "fete";
export const ANNOUNCEMENT_DECORS = ["fleurs", "feux", "guirlande"] as const;
export type AnnouncementDecor = (typeof ANNOUNCEMENT_DECORS)[number];

interface Row {
  id: string;
  message: string;
  level: AnnouncementLevel;
  title: string | null;
  decor: AnnouncementDecor | null;
  starts_at: Date;
  ends_at: Date;
  stopped_at: Date | null;
  created_at: Date;
}

function toApi(r: Row, now = new Date()) {
  const active = !r.stopped_at && r.starts_at <= now && r.ends_at > now;
  const scheduled = !r.stopped_at && r.starts_at > now;
  return {
    id: r.id,
    message: r.message,
    level: r.level,
    ...(r.title ? { title: r.title } : {}),
    // Annonce de fête seulement.
    ...(r.decor ? { decor: r.decor } : {}),
    startsAt: r.starts_at.toISOString(),
    endsAt: r.ends_at.toISOString(),
    stoppedAt: r.stopped_at?.toISOString() ?? null,
    days: Math.round((r.ends_at.getTime() - r.starts_at.getTime()) / 86_400_000),
    active,
    scheduled,
  };
}

/** Pour l'application : annonces visibles maintenant, les plus récentes d'abord. */
export async function listActiveAnnouncements() {
  const { rows } = await pool.query<Row>(
    `SELECT * FROM announcements
     WHERE stopped_at IS NULL AND starts_at <= now() AND ends_at > now()
     ORDER BY starts_at DESC LIMIT 3`,
  );
  return rows.map((r) => {
    const a = toApi(r);
    return { id: a.id, message: a.message, level: a.level, ...(a.title ? { title: a.title } : {}), ...(a.decor ? { decor: a.decor } : {}) };
  });
}

/** Pour l'admin : celles qui attendent d'abord (la plus proche en tête), puis les plus récentes. */
export async function listAnnouncementsForAdmin() {
  const { rows } = await pool.query<Row>(
    `SELECT * FROM announcements
     ORDER BY CASE WHEN stopped_at IS NULL AND starts_at > now() THEN starts_at END ASC NULLS LAST,
              LEAST(starts_at, stopped_at) DESC
     LIMIT 50`,
  );
  const now = new Date();
  return rows.map((r) => toApi(r, now));
}

export interface AnnouncementInput {
  message: string;
  level: AnnouncementLevel;
  days: number;
  /** Absent = titre par défaut dans l'application. Obligatoire pour une fête. */
  title?: string | undefined;
  /** Annonce de fête seulement. */
  decor?: AnnouncementDecor | undefined;
  /** Date de publication ; absente = maintenant. */
  startsAt?: Date | undefined;
}

export async function createAnnouncement(input: AnnouncementInput) {
  const { rows } = await pool.query<Row>(
    `INSERT INTO announcements (message, level, starts_at, ends_at, title, decor)
     VALUES ($1, $2, COALESCE($4::timestamptz, now()), COALESCE($4::timestamptz, now()) + make_interval(days => $3), $5, $6)
     RETURNING *`,
    [input.message, input.level, input.days, input.startsAt ?? null, input.title ?? null, input.decor ?? null],
  );
  return toApi(rows[0]!);
}

/**
 * Modifie une annonce qui n'est pas encore publiée. Renvoie null si elle
 * n'existe pas, est déjà publiée ou annulée : ce que des utilisateurs ont déjà
 * lu ne change plus. La condition est dans l'UPDATE, donc vérifiée à l'instant même.
 */
export async function updateScheduledAnnouncement(id: string, input: AnnouncementInput) {
  const { rows } = await pool.query<Row>(
    `UPDATE announcements
     SET message = $2, level = $3, starts_at = COALESCE($5::timestamptz, now()),
         ends_at = COALESCE($5::timestamptz, now()) + make_interval(days => $4),
         title = $6, decor = $7
     WHERE id = $1 AND stopped_at IS NULL AND starts_at > now()
     RETURNING *`,
    [id, input.message, input.level, input.days, input.startsAt ?? null, input.title ?? null, input.decor ?? null],
  );
  return rows[0] ? toApi(rows[0]) : null;
}

/** Arrête une annonce publiée, ou annule une annonce programmée. Renvoie false si elle n'existe pas ou était déjà arrêtée. */
export async function stopAnnouncement(id: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE announcements SET stopped_at = now() WHERE id = $1 AND stopped_at IS NULL`,
    [id],
  );
  return (rowCount ?? 0) > 0;
}
