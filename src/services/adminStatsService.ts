import { pool } from "../db/pool.js";
import { PLAN_CODES, PLANS } from "../config/plans.js";
import { resolvePlan, type SubscriptionRow } from "./entitlementService.js";

/**
 * Chiffres du tableau de bord administrateur (étape 1).
 *
 * Règle d'or promise aux utilisateurs : l'administrateur aide, mais ne voit
 * JAMAIS leurs finances ni leurs données personnelles. Ce service ne renvoie
 * donc que des COMPTES agrégés (des nombres), jamais une ligne par personne :
 * aucun numéro, aucun identifiant, aucun montant, aucune transaction. Il ne lit
 * d'ailleurs aucune table financière (transactions, budgets, comptes, tontines,
 * projets, épargne).
 *
 * « Actif » = a ouvert l'application : chaque connexion et chaque
 * renouvellement automatique de session (toutes les 15 min environ tant que
 * l'application est ouverte) crée une ligne dans `sessions`. On compte donc
 * les personnes distinctes ayant une session créée dans la période.
 */
export interface AdminStats {
  generatedAt: string;
  users: {
    /** Comptes dont l'inscription est terminée (PIN choisi), hors comptes supprimés. */
    registered: number;
    /** Inscrits aujourd'hui (journée de Douala). */
    registeredToday: number;
    /** Inscrits ces 7 derniers jours. */
    registeredLast7Days: number;
    suspended: number;
  };
  activity: {
    /** Actifs dans les 15 dernières minutes : à peu près « connectés en ce moment ». */
    onlineNow: number;
    /** Actifs depuis minuit, heure de Douala. */
    today: number;
    /** Actifs ces 7 derniers jours. */
    last7Days: number;
    /** Actifs ces 30 derniers jours. */
    last30Days: number;
  };
  /** Répartition par formule réellement applicable aujourd'hui. */
  plans: Array<{ code: string; name: string; count: number }>;
  /** Parmi les formules payantes : combien en essai, offertes, réellement payées. */
  paidBreakdown: { trialing: number; courtesy: number; paid: number };
}

// Les « jours » se comptent à l'heure de Douala (UTC+1, sans heure d'été),
// là où vivent les utilisateurs, et non en UTC.
const TZ = "Africa/Douala";

export async function getAdminStats(now = new Date()): Promise<AdminStats> {
  const users = await pool.query<{
    registered: number;
    registered_today: number;
    registered_7d: number;
    suspended: number;
  }>(
    `
    SELECT
      count(*) FILTER (WHERE status <> 'deleted')::int AS registered,
      count(*) FILTER (WHERE status <> 'deleted'
                         AND created_at >= (date_trunc('day', $1::timestamptz AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}'))::int
        AS registered_today,
      count(*) FILTER (WHERE status <> 'deleted' AND created_at >= $1::timestamptz - interval '7 days')::int
        AS registered_7d,
      count(*) FILTER (WHERE status = 'suspended')::int AS suspended
    FROM users
    WHERE pin_hash IS NOT NULL
    `,
    [now],
  );

  const activity = await pool.query<{ online: number; today: number; d7: number; d30: number }>(
    `
    SELECT
      count(DISTINCT s.user_id) FILTER (WHERE s.created_at >= $1::timestamptz - interval '15 minutes')::int AS online,
      count(DISTINCT s.user_id) FILTER (WHERE s.created_at >=
        (date_trunc('day', $1::timestamptz AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}'))::int AS today,
      count(DISTINCT s.user_id) FILTER (WHERE s.created_at >= $1::timestamptz - interval '7 days')::int AS d7,
      count(DISTINCT s.user_id)::int AS d30
    FROM sessions s
    JOIN users u ON u.id = s.user_id AND u.status <> 'deleted'
    WHERE s.created_at >= $1::timestamptz - interval '30 days'
      AND s.created_at <= $1::timestamptz
    `,
    [now],
  );

  // Abonnements : une ligne au plus par personne. Seuls les champs utiles au
  // calcul de la formule sont lus ; rien n'en sort à part les totaux.
  const subs = await pool.query<SubscriptionRow>(
    `
    SELECT s.id, s.user_id, s.plan_code, s.status, s.current_period_end, s.started_at, s.cancelled_at
    FROM subscriptions s
    JOIN users u ON u.id = s.user_id AND u.status <> 'deleted' AND u.pin_hash IS NOT NULL
    `,
  );

  const counts = new Map<string, number>(PLAN_CODES.map((c) => [c, 0]));
  const paidBreakdown = { trialing: 0, courtesy: 0, paid: 0 };
  for (const sub of subs.rows) {
    const plan = resolvePlan(sub, now);
    counts.set(plan.code, (counts.get(plan.code) ?? 0) + 1);
    if (plan.code === "gratuit") continue;
    if (sub.status === "trialing") paidBreakdown.trialing += 1;
    else if (sub.status === "courtesy") paidBreakdown.courtesy += 1;
    else paidBreakdown.paid += 1;
  }
  // Une personne sans ligne d'abonnement est au Gratuit (cas par défaut).
  const registered = users.rows[0]!.registered;
  const withPaidOrRow = [...counts.values()].reduce((a, b) => a + b, 0);
  counts.set("gratuit", (counts.get("gratuit") ?? 0) + Math.max(0, registered - withPaidOrRow));

  const a = activity.rows[0]!;
  const u = users.rows[0]!;
  return {
    generatedAt: now.toISOString(),
    users: {
      registered,
      registeredToday: u.registered_today,
      registeredLast7Days: u.registered_7d,
      suspended: u.suspended,
    },
    activity: { onlineNow: a.online, today: a.today, last7Days: a.d7, last30Days: a.d30 },
    plans: PLAN_CODES.map((c) => ({ code: c, name: PLANS[c].name, count: counts.get(c) ?? 0 })),
    paidBreakdown,
  };
}
