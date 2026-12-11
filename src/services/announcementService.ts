import { pool } from "../db/pool.js";

/**
 * Annonces de l'administrateur à tous les utilisateurs. Un simple texte court,
 * affiché en bandeau dans l'application. Rien de personnel, rien de ciblé.
 */
export type AnnouncementLevel = "info" | "maintenance";

interface Row {
  id: string;
  message: string;
  level: AnnouncementLevel;
  starts_at: Date;
  ends_at: Date;
  stopped_at: Date | null;
  created_at: Date;
}

function toApi(r: Row, now = new Date()) {
  const active = !r.stopped_at && r.starts_at <= now && r.ends_at > now;
  return {
    id: r.id,
    message: r.message,
    level: r.level,
    startsAt: r.starts_at.toISOString(),
    endsAt: r.ends_at.toISOString(),
    stoppedAt: r.stopped_at?.toISOString() ?? null,
    active,
  };
}

/** Pour l'application : annonces visibles maintenant, les plus récentes d'abord. */
export async function listActiveAnnouncements() {
  const { rows } = await pool.query<Row>(
    `SELECT * FROM announcements
     WHERE stopped_at IS NULL AND starts_at <= now() AND ends_at > now()
     ORDER BY created_at DESC LIMIT 3`,
  );
  return rows.map((r) => {
    const a = toApi(r);
    return { id: a.id, message: a.message, level: a.level };
  });
}

/** Pour l'admin : les 50 dernières annonces, actives ou non. */
export async function listAnnouncementsForAdmin() {
  const { rows } = await pool.query<Row>(`SELECT * FROM announcements ORDER BY created_at DESC LIMIT 50`);
  const now = new Date();
  return rows.map((r) => toApi(r, now));
}

export async function createAnnouncement(input: { message: string; level: AnnouncementLevel; days: number }) {
  const { rows } = await pool.query<Row>(
    `INSERT INTO announcements (message, level, ends_at) VALUES ($1, $2, now() + make_interval(days => $3)) RETURNING *`,
    [input.message, input.level, input.days],
  );
  return toApi(rows[0]!);
}

/** Arrête une annonce. Renvoie false si elle n'existe pas ou était déjà arrêtée. */
export async function stopAnnouncement(id: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE announcements SET stopped_at = now() WHERE id = $1 AND stopped_at IS NULL`,
    [id],
  );
  return (rowCount ?? 0) > 0;
}
