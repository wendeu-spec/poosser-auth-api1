import { pool } from "../db/pool.js";

/**
 * Fenêtre « Statistiques d'usage » de l'espace administrateur.
 *
 * Pour chaque module de POOSSER : combien de PERSONNES s'en servent, et
 * combien d'éléments ont été créés ces 30 derniers jours. Uniquement des
 * COMPTAGES : aucun montant, aucun libellé, aucune catégorie, aucun nom de
 * tontine ou de projet, et rien par personne. On sait que « 12 personnes
 * utilisent la tontine », jamais qui, ni avec combien d'argent.
 *
 * Les noms de tables viennent de la liste figée ci-dessous, jamais d'une
 * requête : aucune injection possible.
 */
const MODULES = [
  { code: "operations", name: "Revenus et dépenses", table: "transactions" },
  { code: "virements", name: "Virements entre comptes", table: "transfers" },
  { code: "favoris", name: "Saisies rapides (favoris)", table: "transaction_favorites" },
  { code: "budget", name: "Budget", table: "budgets" },
  { code: "epargne", name: "Épargne", table: "savings_goals" },
  { code: "tontine", name: "Tontine", table: "tontines" },
  { code: "projets", name: "Projets", table: "projects" },
  { code: "planner", name: "Planner financier", table: "planner_events" },
] as const;

const QUOTA_MODULES = [
  { code: "assistant", name: "Assistant IA", metric: "assistant" },
  { code: "sms", name: "SMS Mobile Money collés", metric: "sms_parse" },
] as const;

export interface UsageRow {
  code: string;
  name: string;
  /** Personnes ayant au moins un élément dans ce module. */
  users: number;
  /** Éléments créés ces 30 derniers jours (pour l'assistant et les SMS : utilisations ce mois-ci). */
  last30Days: number;
}

export async function getAdminUsage(now = new Date()) {
  const rows: UsageRow[] = [];
  for (const m of MODULES) {
    const { rows: r } = await pool.query<{ users: number; recent: number }>(
      `SELECT count(DISTINCT t.user_id)::int AS users,
              count(*) FILTER (WHERE t.created_at >= $1::timestamptz - interval '30 days')::int AS recent
       FROM ${m.table} t
       JOIN users u ON u.id = t.user_id AND u.status <> 'deleted'`,
      [now],
    );
    rows.push({ code: m.code, name: m.name, users: r[0]!.users, last30Days: r[0]!.recent });
  }
  for (const q of QUOTA_MODULES) {
    const { rows: r } = await pool.query<{ users: number; month: number }>(
      `SELECT count(DISTINCT user_id) FILTER (WHERE count > 0)::int AS users,
              coalesce(sum(count) FILTER (WHERE period_month = date_trunc('month', $1::timestamptz AT TIME ZONE 'UTC')::date), 0)::int AS month
       FROM plan_usage WHERE metric = $2`,
      [now, q.metric],
    );
    rows.push({ code: q.code, name: q.name, users: r[0]!.users, last30Days: r[0]!.month });
  }

  const { rows: total } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM users WHERE status <> 'deleted' AND pin_hash IS NOT NULL`,
  );
  return {
    generatedAt: now.toISOString(),
    registered: total[0]!.n,
    modules: rows.sort((a, b) => b.users - a.users || b.last30Days - a.last30Days),
  };
}
