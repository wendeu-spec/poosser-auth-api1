/**
 * Définition des formules d'abonnement.
 *
 * Volontairement dans le CODE et non en base (voir migrations/032) : les
 * limites changent par déploiement, elles sont relues en revue, et une limite
 * ne peut pas être desserrée par une écriture en base ou par une erreur de
 * manipulation. Même logique que CATEGORIES dans src/lib/categories.ts.
 *
 * Les prix sont en FCFA, toutes taxes comprises, tels qu'affichés à
 * l'utilisateur (décision produit : pas de prix hors taxes dans l'app).
 *
 * Ce que ce fichier ne contient PAS, délibérément :
 *   * l'export PDF/Excel — accessible à toutes les formules, y compris au
 *     Gratuit, pour que personne ne soit jamais enfermé hors de ses données ;
 *     il est d'ailleurs produit côté navigateur, le serveur n'a rien à ouvrir ;
 *   * les transactions, les virements et le champ Frais — illimités partout :
 *     brider la saisie de base viderait l'application de son sens ;
 *   * l'historique et les statistiques — complets partout.
 *
 * Trois forfaits seulement (choix du 22/12/2026) : on ne vend que ce qui
 * fonctionne. Famille et Exécutive ont été retirés parce que leurs fonctions
 * (plusieurs personnes, séparation perso / activité) ne sont pas construites.
 */

export const PLAN_CODES = ["gratuit", "standard", "premium"] as const;
export type PlanCode = (typeof PLAN_CODES)[number];

/** Ressources dont le NOMBRE est limité. Comptées à la création. */
export const COUNTED_RESOURCES = [
  "account",
  "budget",
  "project",
  "tontine",
  "savings_goal",
  "recurring_event",
] as const;
export type CountedResource = (typeof COUNTED_RESOURCES)[number];

/** Compteurs remis à zéro chaque mois. */
export const QUOTAS = ["sms_parse", "assistant"] as const;
export type Quota = (typeof QUOTAS)[number];

/** Périodicités de paiement et durée correspondante. */
export const BILLING_PERIODS = ["monthly", "quarterly", "yearly"] as const;
export type BillingPeriod = (typeof BILLING_PERIODS)[number];

export const PERIOD_MONTHS: Record<BillingPeriod, number> = {
  monthly: 1,
  quarterly: 3,
  yearly: 12,
};

/** `null` = illimité. Jamais 0 : une limite à 0 interdirait la fonction. */
export interface PlanDefinition {
  code: PlanCode;
  name: string;
  /** Ordre croissant de richesse — sert à comparer deux formules. */
  rank: number;
  limits: Record<CountedResource, number | null>;
  quotas: Record<Quota, number | null>;
  prices: Record<BillingPeriod, number>;
}

export const PLANS: Record<PlanCode, PlanDefinition> = {
  gratuit: {
    code: "gratuit",
    name: "Gratuit",
    rank: 0,
    // Le compte « Espèces » créé d'office occupe une des deux places.
    limits: { account: 2, budget: 3, project: 1, tontine: 1, savings_goal: 1, recurring_event: 3 },
    quotas: { sms_parse: 15, assistant: 5 },
    prices: { monthly: 0, quarterly: 0, yearly: 0 },
  },
  standard: {
    code: "standard",
    name: "Standard",
    rank: 1,
    limits: { account: 6, budget: 10, project: 3, tontine: 1, savings_goal: 3, recurring_event: 10 },
    quotas: { sms_parse: 100, assistant: 30 },
    prices: { monthly: 1_000, quarterly: 2_700, yearly: 10_000 },
  },
  premium: {
    code: "premium",
    name: "Premium",
    rank: 2,
    limits: { account: null, budget: null, project: null, tontine: null, savings_goal: null, recurring_event: null },
    quotas: { sms_parse: null, assistant: 150 },
    prices: { monthly: 2_000, quarterly: 5_400, yearly: 20_000 },
  },
};

export const FREE_PLAN = PLANS.gratuit;

export function isPlanCode(value: string): value is PlanCode {
  return (PLAN_CODES as readonly string[]).includes(value);
}

export function planByCode(code: string): PlanDefinition {
  return isPlanCode(code) ? PLANS[code] : FREE_PLAN;
}

/**
 * Formule minimale qui lève une limite donnée — sert à dire à l'utilisateur
 * « passez au Standard », et non juste « c'est bloqué ».
 */
export function cheapestPlanWith(check: (p: PlanDefinition) => boolean): PlanDefinition | null {
  const candidates = PLAN_CODES.map((c) => PLANS[c])
    .filter(check)
    .sort((a, b) => a.rank - b.rank);
  return candidates[0] ?? null;
}

export function planForResourceLimit(resource: CountedResource, needed: number): PlanDefinition | null {
  return cheapestPlanWith((p) => p.limits[resource] === null || p.limits[resource]! >= needed);
}

export function planForQuota(quota: Quota, needed: number): PlanDefinition | null {
  return cheapestPlanWith((p) => p.quotas[quota] === null || p.quotas[quota]! >= needed);
}
