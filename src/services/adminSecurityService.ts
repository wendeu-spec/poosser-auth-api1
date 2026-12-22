import { pool } from "../db/pool.js";
import { env } from "../config/env.js";
import { isPilotInviteActive } from "./otpService.js";

/**
 * Fenêtre « Sécurité » de l'espace administrateur : des COMPTAGES sur 24 h et
 * 7 jours, jamais un numéro, une adresse IP ni un identifiant. L'état du code
 * d'invitation de la période de test est donné (actif, date de fin), jamais
 * le code lui-même.
 */
const EVENT_TYPES = [
  "account_locked_temporarily",
  "refresh_reuse_detected",
  "new_device",
  "account_recovered",
  "pin_changed",
  "email_added",
  "email_changed",
  "phone_changed",
] as const;

export async function getAdminSecurity(now = new Date()) {
  const logins = await pool.query<{ failed24h: number; failed7d: number; ok24h: number; ips24h: number }>(
    `SELECT count(*) FILTER (WHERE NOT success AND created_at >= $1::timestamptz - interval '24 hours')::int AS failed24h,
            count(*) FILTER (WHERE NOT success)::int AS failed7d,
            count(*) FILTER (WHERE success AND created_at >= $1::timestamptz - interval '24 hours')::int AS ok24h,
            count(DISTINCT ip) FILTER (WHERE NOT success AND created_at >= $1::timestamptz - interval '24 hours')::int AS ips24h
     FROM login_attempts WHERE created_at >= $1::timestamptz - interval '7 days'`,
    [now],
  );

  const events = await pool.query<{ event_type: string; d1: number; d7: number }>(
    `SELECT event_type,
            count(*) FILTER (WHERE created_at >= $1::timestamptz - interval '24 hours')::int AS d1,
            count(*)::int AS d7
     FROM security_events
     WHERE created_at >= $1::timestamptz - interval '7 days' AND event_type = ANY($2)
     GROUP BY event_type`,
    [now, EVENT_TYPES as unknown as string[]],
  );
  const byType = Object.fromEntries(EVENT_TYPES.map((t) => [t, { last24h: 0, last7Days: 0 }]));
  for (const e of events.rows) byType[e.event_type] = { last24h: e.d1, last7Days: e.d7 };

  const locked = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM users u
      WHERE u.status <> 'deleted' AND (u.pin_locked_until > $1
        OR EXISTS (SELECT 1 FROM devices d WHERE d.user_id = u.id AND d.pin_locked_until > $1))`,
    [now],
  );

  const admin = await pool.query<{ failed24h: number; failed7d: number; ok7d: number; last_login: Date | null }>(
    `SELECT count(*) FILTER (WHERE action = 'login_failed' AND created_at >= $1::timestamptz - interval '24 hours')::int AS failed24h,
            count(*) FILTER (WHERE action = 'login_failed' AND created_at >= $1::timestamptz - interval '7 days')::int AS failed7d,
            count(*) FILTER (WHERE action = 'login' AND created_at >= $1::timestamptz - interval '7 days')::int AS ok7d,
            max(created_at) FILTER (WHERE action = 'login') AS last_login
     FROM admin_actions`,
    [now],
  );
  const a = admin.rows[0]!;
  const l = logins.rows[0]!;

  return {
    generatedAt: now.toISOString(),
    userLogins: { failed24h: l.failed24h, failed7Days: l.failed7d, succeeded24h: l.ok24h, failedFromDistinctAddresses24h: l.ips24h },
    lockedNow: locked.rows[0]!.n,
    events: byType,
    admin: {
      failedLogins24h: a.failed24h,
      failedLogins7Days: a.failed7d,
      logins7Days: a.ok7d,
      lastLoginAt: a.last_login?.toISOString() ?? null,
      sessionMinutes: Math.round(env.ADMIN_SESSION_TTL_SECONDS / 60),
    },
    pilotInvite: { active: isPilotInviteActive(now), until: env.PILOT_INVITE_UNTIL || null },
  };
}
