import { pool } from "../db/pool.js";
import { Errors } from "../lib/errors.js";

// Doit rester synchronisé avec le CHECK de migrations/056 et avec
// PHOTO_MAX_OCTETS côté frontend. En base64, tient dans la limite de 32 ko
// des requêtes JSON (src/app.ts).
export const PHOTO_MAX_BYTES = 22_000;

/** Photo de profil, en base64, ou null. Lue uniquement par son propriétaire. */
export async function getPhoto(userId: string): Promise<string | null> {
  const { rows } = await pool.query<{ jpeg: Buffer }>(`SELECT jpeg FROM user_photos WHERE user_id = $1`, [userId]);
  return rows[0] ? rows[0].jpeg.toString("base64") : null;
}

export async function setPhoto(userId: string, base64: string): Promise<void> {
  const jpeg = Buffer.from(base64, "base64");
  // Signature d'un fichier JPEG : on n'enregistre rien d'autre.
  const isJpeg = jpeg.length > 3 && jpeg[0] === 0xff && jpeg[1] === 0xd8 && jpeg[2] === 0xff;
  if (!isJpeg || jpeg.length > PHOTO_MAX_BYTES) throw Errors.validation({ field: "photo" });
  await pool.query(
    `INSERT INTO user_photos (user_id, jpeg) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET jpeg = EXCLUDED.jpeg, updated_at = now()`,
    [userId, jpeg],
  );
}

export async function deletePhoto(userId: string): Promise<void> {
  await pool.query(`DELETE FROM user_photos WHERE user_id = $1`, [userId]);
}
