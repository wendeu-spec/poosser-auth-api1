import { pool } from "../db/pool.js";
import { env } from "../config/env.js";
import { healthSnapshot } from "../lib/healthMonitor.js";
import { isPilotInviteActive } from "./otpService.js";

/**
 * Fenêtre « Santé du système » de l'espace administrateur.
 *
 * Ne renvoie AUCUN secret : jamais une clé, un mot de passe ni le code
 * d'invitation, seulement « réglé / pas réglé ». Aucune donnée personnelle
 * non plus : des compteurs, des dates, des codes d'erreur.
 *
 * Les sauvegardes de la base sont gérées par Render et ne sont pas visibles
 * depuis l'application : la page renvoie vers Render pour les vérifier.
 */
export type HealthLevel = "ok" | "attention" | "probleme";

export async function getAdminHealth(now = new Date()) {
  const mem = healthSnapshot(now);

  // Base de données : répond-elle, en combien de temps ?
  let database: { ok: boolean; latencyMs: number | null; sizeMb: number | null; migrations: number | null; lastMigration: string | null };
  const t0 = performance.now();
  try {
    const { rows } = await pool.query<{ size: string; n: number; last: string | null }>(
      `SELECT pg_database_size(current_database())::text AS size,
              (SELECT count(*)::int FROM schema_migrations) AS n,
              (SELECT max(filename) FROM schema_migrations) AS last`,
    );
    database = {
      ok: true,
      latencyMs: Math.round(performance.now() - t0),
      sizeMb: Math.round((Number(rows[0]!.size) / 1_048_576) * 10) / 10,
      migrations: rows[0]!.n,
      lastMigration: rows[0]!.last,
    };
  } catch {
    database = { ok: false, latencyMs: null, sizeMb: null, migrations: null, lastMigration: null };
  }

  // Demandes de code (SMS) des dernières 24 h, lues en base.
  let otpRequests24h: number | null = null;
  if (database.ok) {
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM otp_challenges WHERE created_at >= $1::timestamptz - interval '24 hours'`,
      [now],
    );
    otpRequests24h = rows[0]!.n;
  }

  const smsConfigured =
    env.SMS_PROVIDER === "africastalking"
      ? !!(env.AFRICASTALKING_USERNAME && env.AFRICASTALKING_API_KEY)
      : env.SMS_PROVIDER === "twilio"
        ? !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_VERIFY_SERVICE_SID)
        : false;

  const sms = {
    provider: env.SMS_PROVIDER,
    // En mode « console », aucun SMS ne part : le code n'est écrit que dans les journaux Render.
    realSms: env.SMS_PROVIDER !== "console",
    configured: smsConfigured,
    pilotInvite: { active: isPilotInviteActive(now), until: env.PILOT_INVITE_UNTIL || null },
    otpRequests24h,
    sinceStart: mem.sms,
  };

  const assistant = {
    provider: env.AI_PROVIDER,
    configured: env.AI_PROVIDER === "anthropic" ? !!env.ANTHROPIC_API_KEY : false,
  };

  // Verdicts simples, pour un coup d'œil.
  const checks: Record<string, HealthLevel> = {
    server: "ok",
    database: !database.ok ? "probleme" : (database.latencyMs ?? 0) > 500 ? "attention" : "ok",
    // Période de test : l'inscription passe par le code d'invitation et
    // l'envoi des SMS est volontairement suspendu (décision de Jean Pierre).
    // Ce n'est donc pas une alerte tant que le code d'invitation est actif.
    sms: sms.pilotInvite.active ? "ok" : !sms.realSms || !sms.configured ? "attention" : mem.sms.failed > 0 && mem.sms.failed >= mem.sms.sent ? "probleme" : mem.sms.failed > 0 ? "attention" : "ok",
    errors: mem.errors.lastHour >= 10 ? "probleme" : mem.errors.last24h > 0 ? "attention" : "ok",
  };
  const order: HealthLevel[] = ["ok", "attention", "probleme"];
  const overall = Object.values(checks).reduce<HealthLevel>(
    (worst, c) => (order.indexOf(c) > order.indexOf(worst) ? c : worst),
    "ok",
  );

  return {
    generatedAt: now.toISOString(),
    overall,
    checks,
    server: {
      startedAt: mem.startedAt,
      uptimeSeconds: mem.uptimeSeconds,
      node: process.version,
      // Render fournit le commit déployé dans RENDER_GIT_COMMIT.
      version: (process.env["RENDER_GIT_COMMIT"] ?? "").slice(0, 7) || null,
      environment: env.NODE_ENV,
    },
    database,
    sms,
    errors: mem.errors,
    assistant,
    plansEnforced: env.PLANS_ENFORCED,
  };
}
