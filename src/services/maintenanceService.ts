import { pool } from "../db/pool.js";
import { logger } from "../lib/logger.js";
import { pruneRateLimitBuckets } from "./rateLimiter.js";

/**
 * Ménage des journaux techniques : ils ne sont gardés que le temps utile.
 * Ne touche à aucune donnée saisie par l'utilisateur, ni au journal admin.
 */
const PURGES: Array<{ table: string; condition: string }> = [
  { table: "login_attempts", condition: "created_at < now() - interval '90 days'" },
  { table: "security_events", condition: "created_at < now() - interval '12 months'" },
  { table: "otp_challenges", condition: "expires_at < now() - interval '30 days'" },
  { table: "email_verifications", condition: "expires_at < now() - interval '30 days'" },
  { table: "pin_reset_links", condition: "expires_at < now() - interval '30 days'" },
  { table: "used_otp_tickets", condition: "expires_at < now() - interval '1 day'" },
];

export async function purgeOldRecords(): Promise<Record<string, number>> {
  const deleted: Record<string, number> = {};
  for (const { table, condition } of PURGES) {
    const { rowCount } = await pool.query(`DELETE FROM ${table} WHERE ${condition}`);
    deleted[table] = rowCount ?? 0;
  }
  deleted.rate_limit_buckets = await pruneRateLimitBuckets(2 * 24 * 3600);
  return deleted;
}

/** Au démarrage puis chaque jour. Un ménage raté n'arrête jamais le serveur. */
export function scheduleMaintenance(): void {
  const run = () =>
    purgeOldRecords().then(
      (deleted) => logger.info({ deleted }, "[maintenance] journaux anciens effacés"),
      (err) => logger.error({ err }, "[maintenance] ménage impossible, nouvel essai demain"),
    );
  void run();
  setInterval(run, 24 * 3600 * 1000).unref();
}
