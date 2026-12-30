import { pool, withTransaction } from "../db/pool.js";
import { PLANNER_FREQUENCIES } from "../lib/categories.js";
import { Errors } from "../lib/errors.js";
import { assertAccountUsable, ensureDefaultAccount, METHOD_BY_ACCOUNT_TYPE, type AccountType } from "./accountService.js";
import { assertCanCreate } from "./entitlementService.js";
import type { TransactionRow } from "./transactionService.js";

export type RecurrenceFrequency = (typeof PLANNER_FREQUENCIES)[number];

export interface PlannerEventRow {
  id: string;
  title: string;
  event_date: string;
  event_time: string;
  duration_minutes: number;
  type: "revenu" | "depense";
  category: string;
  amount: string;
  status: "a_venir" | "realise" | "non_realise";
  recurrence: RecurrenceFrequency | null;
  account_id: string | null;
  transaction_id: string | null;
  skip_dates: string[];
  next_event_id: string | null;
  notified_start: boolean;
  notified_end: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface PlannerEventInput {
  title: string;
  eventDate: string;
  eventTime: string;
  durationMinutes: number;
  type: "revenu" | "depense";
  category: string;
  amount: number;
  recurrence?: RecurrenceFrequency | null;
  /** Compte de paiement/encaissement ; absent = compte par défaut à la validation. */
  accountId?: string | null;
  /** Noté dans la fiche du jour : jamais repris dans le budget du mois suivant. */
  dayOnly?: boolean;
}

export async function listPlannerEvents(userId: string): Promise<PlannerEventRow[]> {
  const { rows } = await pool.query<PlannerEventRow>(
    `SELECT * FROM planner_events WHERE user_id = $1 ORDER BY event_date ASC, event_time ASC`,
    [userId],
  );
  return rows;
}

export async function createPlannerEvent(userId: string, input: PlannerEventInput): Promise<PlannerEventRow> {
  // Seules les échéances RÉCURRENTES sont limitées : un événement ponctuel est
  // un simple rendez-vous d'agenda, le brider n'aurait pas de sens.
  if (input.recurrence) await assertCanCreate(userId, "recurring_event");
  if (input.accountId) await assertAccountUsable(userId, input.accountId);
  const { rows } = await pool.query<PlannerEventRow>(
    `INSERT INTO planner_events (user_id, title, event_date, event_time, duration_minutes, type, category, amount, recurrence, account_id, day_only)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
    [userId, input.title, input.eventDate, input.eventTime, input.durationMinutes, input.type, input.category, input.amount, input.recurrence ?? null, input.accountId ?? null, input.dayOnly ?? false],
  );
  return rows[0]!;
}

export async function updatePlannerEvent(
  userId: string,
  id: string,
  input: Partial<PlannerEventInput>,
): Promise<PlannerEventRow> {
  const existing = await pool.query(`SELECT id FROM planner_events WHERE id = $1 AND user_id = $2`, [id, userId]);
  if (!existing.rows[0]) throw Errors.plannerEventNotFound();

  // recurrence a une sémantique tri-état comme note/projectId/rubriqueId sur
  // les transactions : absent du corps = inchangé, null = retire la
  // récurrence (redevient un événement ponctuel), valeur = la remplace.
  const hasRecurrence = "recurrence" in input;
  // Rendre récurrent un événement qui ne l'était pas revient à en créer une :
  // sans ce contrôle, la limite se contournerait en deux appels.
  const current = await pool.query<{ recurrence: string | null }>(
    `SELECT recurrence FROM planner_events WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  if (hasRecurrence && input.recurrence && !current.rows[0]?.recurrence) {
    await assertCanCreate(userId, "recurring_event");
  }
  // Même règle tri-état pour le compte (null = revenir au compte par défaut).
  const hasAccount = "accountId" in input;
  if (input.accountId) await assertAccountUsable(userId, input.accountId);

  const { rows } = await pool.query<PlannerEventRow>(
    `UPDATE planner_events SET
       title = COALESCE($3, title),
       event_date = COALESCE($4, event_date),
       event_time = COALESCE($5, event_time),
       duration_minutes = COALESCE($6, duration_minutes),
       type = COALESCE($7, type),
       category = COALESCE($8, category),
       amount = COALESCE($9, amount),
       recurrence = CASE WHEN $10 THEN $11 ELSE recurrence END,
       account_id = CASE WHEN $12 THEN $13::uuid ELSE account_id END
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [
      id, userId,
      input.title ?? null, input.eventDate ?? null, input.eventTime ?? null,
      input.durationMinutes ?? null, input.type ?? null, input.category ?? null, input.amount ?? null,
      hasRecurrence, input.recurrence ?? null,
      hasAccount, input.accountId ?? null,
    ],
  );
  return rows[0]!;
}

// --- Calcul de la prochaine occurrence (arithmétique pure, en UTC, jamais de
// fuseau horaire local) : "31 janvier" + mensuelle doit donner "28/29
// février" (plafonné au dernier jour du mois cible) et non déborder sur mars,
// comme le ferait Date#setMonth naïvement.
function pad2(n: number): string { return String(n).padStart(2, "0"); }

function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!) + days * 86_400_000);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function addMonthsClamped(dateStr: string, months: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const totalMonths = y! * 12 + (m! - 1) + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12; // 0-based, toujours positif
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const day = Math.min(d!, lastDayOfTargetMonth);
  return `${targetYear}-${pad2(targetMonth + 1)}-${pad2(day)}`;
}

export function nextOccurrenceDate(dateStr: string, recurrence: RecurrenceFrequency): string {
  if (recurrence === "quotidienne") return addDays(dateStr, 1);
  if (recurrence === "jours_ouvrables") {
    const weekday = new Date(`${dateStr}T00:00:00Z`).getUTCDay(); // 5 = vendredi, 6 = samedi
    return addDays(dateStr, weekday === 5 ? 3 : weekday === 6 ? 2 : 1);
  }
  if (recurrence === "hebdomadaire") return addDays(dateStr, 7);
  if (recurrence === "mensuelle") return addMonthsClamped(dateStr, 1);
  return addMonthsClamped(dateStr, 3); // trimestrielle
}

export function isDailyRecurrence(recurrence: RecurrenceFrequency | null): boolean {
  return recurrence === "quotidienne" || recurrence === "jours_ouvrables";
}

/**
 * Date de l'occurrence qui suit une échéance traitée le `handledOn`.
 *
 * Un loyer en retard laisse place au loyer du mois suivant, même s'il est lui
 * aussi dépassé : chacun reste dû. Une dépense de chaque jour, non : après une
 * semaine sans ouvrir l'application, on ne demande pas sept taxis, on repart
 * du lendemain. Les jours déjà décochés sont sautés de la même façon.
 */
function followingDate(event: PlannerEventRow, handledOn: string): string {
  const recurrence = event.recurrence!;
  if (!isDailyRecurrence(recurrence)) return nextOccurrenceDate(event.event_date, recurrence);
  const from = event.event_date > handledOn ? event.event_date : handledOn;
  let next = nextOccurrenceDate(from, recurrence);
  while (event.skip_dates.includes(next)) next = nextOccurrenceDate(next, recurrence);
  return next;
}

function todayUtc(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/**
 * Valide (ou invalide) la réalisation d'une échéance — boutons « Réalisé /
 * Non réalisé » du rappel, du Planner ou de la carte « À confirmer ».
 *
 * Avec `createTransaction` (envoyé par l'app depuis la maj19) et le statut
 * « réalisé », le mouvement correspondant est créé ICI, dans la même
 * transaction SQL que le changement de statut et que la prochaine
 * occurrence : jamais d'échéance validée sans son mouvement, ni l'inverse.
 * Une échéance déjà liée à un mouvement n'en recrée jamais un second (double
 * clic, deux appareils, nouvelle validation après « non réalisé »).
 * Sans `createTransaction` (ancienne version de l'app encore en cache), le
 * comportement d'avant est conservé : l'app crée elle-même le mouvement.
 *
 * Si l'échéance est récurrente et vient d'être traitée (« réalisée » ou « non
 * réalisée » : ne pas payer une fois n'arrête pas la série), la prochaine
 * occurrence est créée (même titre, heure, durée, catégorie, montant, compte
 * et récurrence — seule la date avance), une seule fois. Pour arrêter une
 * série, on supprime l'échéance ou on retire sa récurrence.
 */
export async function setPlannerEventStatus(
  userId: string,
  id: string,
  status: "a_venir" | "realise" | "non_realise",
  options: { createTransaction?: boolean; occurredOn?: string } = {},
): Promise<{ event: PlannerEventRow; nextEvent: PlannerEventRow | null; transaction: TransactionRow | null }> {
  return withTransaction(async (client) => {
    // Verrou sur la ligne : deux validations simultanées passent l'une après
    // l'autre et la seconde voit le lien déjà posé par la première.
    const { rows: currentRows } = await client.query<PlannerEventRow>(
      `SELECT * FROM planner_events WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, userId],
    );
    const current = currentRows[0];
    if (!current) throw Errors.plannerEventNotFound();

    let transaction: TransactionRow | null = null;
    let transactionId = current.transaction_id;
    if (status === "realise" && options.createTransaction && !current.transaction_id) {
      let accountId = current.account_id;
      let accountType: AccountType = "especes";
      if (accountId) {
        try {
          accountType = (await assertAccountUsable(userId, accountId, client)).type;
        } catch {
          accountId = null; // compte archivé depuis : on retombe sur le compte par défaut
        }
      }
      if (!accountId) {
        accountId = await ensureDefaultAccount(userId, client);
        const { rows } = await client.query<{ type: AccountType }>(`SELECT type FROM accounts WHERE id = $1`, [accountId]);
        accountType = rows[0]!.type;
      }
      // Même règle de date qu'avant : une échéance en retard est datée du jour
      // de sa validation, une échéance à venir garde sa date.
      const today = todayUtc();
      const occurredOn = options.occurredOn ?? (current.event_date < today ? today : current.event_date);
      const { rows: txRows } = await client.query<TransactionRow>(
        `INSERT INTO transactions (user_id, type, category, amount, occurred_on, method, note, account_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [userId, current.type, current.category, current.amount, occurredOn, METHOD_BY_ACCOUNT_TYPE[accountType], current.title, accountId],
      );
      transaction = txRows[0]!;
      transactionId = transaction.id;
    }

    let nextEvent: PlannerEventRow | null = null;
    // Une seule prochaine occurrence : le lien next_event_id, ou une échéance
    // déjà traitée (les anciennes n'ont pas ce lien), empêche d'en recréer une.
    if (status !== "a_venir" && current.recurrence && current.status === "a_venir" && !current.next_event_id) {
      const nextDate = followingDate(current, options.occurredOn ?? todayUtc());
      const { rows: nextRows } = await client.query<PlannerEventRow>(
        `INSERT INTO planner_events (user_id, title, event_date, event_time, duration_minutes, type, category, amount, recurrence, account_id, skip_dates)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
        [
          userId, current.title, nextDate, current.event_time, current.duration_minutes, current.type, current.category,
          current.amount, current.recurrence, current.account_id, current.skip_dates.filter((d) => d >= nextDate),
        ],
      );
      nextEvent = nextRows[0]!;
    }

    const { rows } = await client.query<PlannerEventRow>(
      `UPDATE planner_events SET status = $3, transaction_id = $4, next_event_id = COALESCE($5, next_event_id)
        WHERE id = $1 AND user_id = $2 RETURNING *`,
      [id, userId, status, transactionId, nextEvent?.id ?? null],
    );
    const event = rows[0]!;

    return { event, nextEvent, transaction };
  });
}

/** Nombre de jours décochés gardés par échéance ; les plus anciens partent d'abord. */
const MAX_SKIP_DATES = 60;

/** Fiche du jour : l'échéance n'est pas comptée ce jour-là, sans être traitée. */
export async function setPlannerEventSkip(
  userId: string,
  id: string,
  date: string,
  skipped: boolean,
): Promise<PlannerEventRow> {
  const { rows } = await pool.query<PlannerEventRow>(
    `UPDATE planner_events SET skip_dates = (
       SELECT COALESCE(array_agg(d ORDER BY d), '{}') FROM (
         SELECT DISTINCT d FROM unnest(CASE WHEN $4 THEN skip_dates || $3::text ELSE array_remove(skip_dates, $3::text) END) AS d
         ORDER BY d DESC LIMIT ${MAX_SKIP_DATES}
       ) AS kept
     )
     WHERE id = $1 AND user_id = $2 RETURNING *`,
    [id, userId, date, skipped],
  );
  if (!rows[0]) throw Errors.plannerEventNotFound();
  return rows[0];
}

export async function deletePlannerEvent(userId: string, id: string): Promise<void> {
  const { rowCount } = await pool.query(`DELETE FROM planner_events WHERE id = $1 AND user_id = $2`, [id, userId]);
  if (!rowCount) throw Errors.plannerEventNotFound();
}
