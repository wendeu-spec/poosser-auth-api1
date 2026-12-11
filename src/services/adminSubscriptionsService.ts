import { pool } from "../db/pool.js";
import { env } from "../config/env.js";
import { PLAN_CODES, PLANS } from "../config/plans.js";
import { resolvePlan, type SubscriptionRow } from "./entitlementService.js";

/**
 * Fenêtre « Abonnements et revenus » de l'espace administrateur.
 *
 * Ce sont les abonnements payés à POOSSER, jamais l'argent des utilisateurs :
 * aucune table financière d'utilisateur (transactions, budgets, comptes,
 * tontines, épargne, projets) n'est lue ici. Tout sort en totaux : aucun
 * numéro, aucun identifiant, aucune ligne par personne.
 *
 * Les revenus viennent de `subscription_payments`. Tant que le paiement
 * Mobile Money n'est pas branché, cette table est vide et les revenus
 * affichent 0 ; ils se rempliront d'eux-mêmes ensuite, sans rien changer ici.
 */
export interface AdminSubscriptions {
  generatedAt: string;
  /** Par formule payante : combien paient, combien sont en essai, combien l'ont offerte. */
  byPlan: Array<{ code: string; name: string; paid: number; trialing: number; courtesy: number; total: number }>;
  /** Formule payante dont l'échéance tombe dans les 7 prochains jours. */
  expiringIn7Days: number;
  /** Échéance passée, encore dans le délai de grâce avant le retour au Gratuit. */
  inGracePeriod: number;
  revenue: {
    /** Mois en cours, heure de Douala, au format AAAA-MM. */
    month: string;
    /** Montants payés ce mois-ci, par devise (en pratique XAF). */
    thisMonth: Array<{ currency: string; amount: number; count: number }>;
    lastMonth: Array<{ currency: string; amount: number; count: number }>;
    failedThisMonth: number;
    pending: number;
  };
}

const TZ = "Africa/Douala";

export async function getAdminSubscriptions(now = new Date()): Promise<AdminSubscriptions> {
  const subs = await pool.query<SubscriptionRow>(
    `
    SELECT s.id, s.user_id, s.plan_code, s.status, s.current_period_end, s.started_at, s.cancelled_at
    FROM subscriptions s
    JOIN users u ON u.id = s.user_id AND u.status <> 'deleted' AND u.pin_hash IS NOT NULL
    `,
  );

  const rows = new Map(
    PLAN_CODES.filter((c) => c !== "gratuit").map((c) => [c, { paid: 0, trialing: 0, courtesy: 0 }]),
  );
  const graceMs = env.PLAN_GRACE_DAYS * 86_400_000;
  const in7Days = now.getTime() + 7 * 86_400_000;
  let expiringIn7Days = 0;
  let inGracePeriod = 0;

  for (const sub of subs.rows) {
    const plan = resolvePlan(sub, now);
    const row = rows.get(plan.code as Exclude<(typeof PLAN_CODES)[number], "gratuit">);
    if (!row) continue; // retombé au Gratuit
    if (sub.status === "trialing") row.trialing += 1;
    else if (sub.status === "courtesy") row.courtesy += 1;
    else row.paid += 1;

    const end = sub.current_period_end?.getTime();
    if (end !== undefined) {
      if (end >= now.getTime() && end <= in7Days) expiringIn7Days += 1;
      else if (end < now.getTime() && end + graceMs >= now.getTime()) inGracePeriod += 1;
    }
  }

  // Bornes des mois à l'heure de Douala.
  const bounds = await pool.query<{ month_start: Date; next_month: Date; prev_month: Date; label: string }>(
    `
    SELECT (date_trunc('month', $1::timestamptz AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}') AS month_start,
           ((date_trunc('month', $1::timestamptz AT TIME ZONE '${TZ}') + interval '1 month') AT TIME ZONE '${TZ}') AS next_month,
           ((date_trunc('month', $1::timestamptz AT TIME ZONE '${TZ}') - interval '1 month') AT TIME ZONE '${TZ}') AS prev_month,
           to_char($1::timestamptz AT TIME ZONE '${TZ}', 'YYYY-MM') AS label
    `,
    [now],
  );
  const b = bounds.rows[0]!;

  const sums = async (from: Date, to: Date) => {
    const { rows: r } = await pool.query<{ currency: string; amount: string; count: number }>(
      `SELECT currency, sum(amount)::text AS amount, count(*)::int AS count
       FROM subscription_payments
       WHERE status = 'paid' AND paid_at >= $1 AND paid_at < $2
       GROUP BY currency ORDER BY currency`,
      [from, to],
    );
    return r.map((x) => ({ currency: x.currency, amount: Number(x.amount), count: x.count }));
  };

  const other = await pool.query<{ failed: number; pending: number }>(
    `SELECT count(*) FILTER (WHERE status = 'failed' AND created_at >= $1 AND created_at < $2)::int AS failed,
            count(*) FILTER (WHERE status = 'pending')::int AS pending
     FROM subscription_payments`,
    [b.month_start, b.next_month],
  );

  return {
    generatedAt: now.toISOString(),
    byPlan: [...rows.entries()].map(([code, r]) => ({
      code,
      name: PLANS[code].name,
      ...r,
      total: r.paid + r.trialing + r.courtesy,
    })),
    expiringIn7Days,
    inGracePeriod,
    revenue: {
      month: b.label,
      thisMonth: await sums(b.month_start, b.next_month),
      lastMonth: await sums(b.prev_month, b.month_start),
      failedThisMonth: other.rows[0]!.failed,
      pending: other.rows[0]!.pending,
    },
  };
}
