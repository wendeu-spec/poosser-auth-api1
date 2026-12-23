import type { PoolClient } from "pg";
import { pool, withTransaction } from "../db/pool.js";
import { Errors } from "../lib/errors.js";
import { assertCanCreate } from "./entitlementService.js";
import type { TransactionRow } from "./transactionService.js";

/**
 * Comptes (Espèces, Mobile Money, banque, épargne...) et virements entre
 * comptes — voir migrations/029_accounts_transfers.sql pour les choix
 * structurants (rattachement obligatoire, virement neutre + frais en dépense).
 *
 * Comme partout ailleurs dans le module métier, CHAQUE requête filtre sur
 * user_id : un compte ou un virement d'un autre utilisateur est traité comme
 * inexistant (404), jamais comme interdit (403), pour ne rien révéler.
 */

export const ACCOUNT_TYPES = ["especes", "mobile_money", "banque", "epargne", "tontine", "caisse", "projet", "autre"] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

/**
 * Comptes qui ne font PAS partie de l'argent disponible (migrations/034).
 *
 * La cagnotte d'une tontine n'est jamais de l'argent qu'on peut dépenser :
 * pour un simple participant c'est une créance sur le groupe, pour un
 * collecteur c'est l'argent du groupe qu'il détient sans qu'il lui appartienne.
 * Dans les deux cas, l'ajouter au « disponible » serait faux — c'est le même
 * piège que le double comptage de l'épargne corrigé en migration 033. Le solde
 * est affiché sur sa propre ligne.
 *
 * La caisse d'un projet (`projet`, migrations/050) appartient bien à
 * l'utilisateur, mais elle est promise au projet : elle n'est plus disponible
 * pour autre chose. Ses dépenses, elles, comptent comme toutes les autres.
 */
export const OFF_BUDGET_ACCOUNT_TYPES: readonly AccountType[] = ["tontine", "caisse", "projet"];

export function isOffBudgetAccount(type: AccountType): boolean {
  return OFF_BUDGET_ACCOUNT_TYPES.includes(type);
}

// Moyen de paiement implicite d'un compte : reporté sur la dépense « frais »
// d'un virement (la colonne transactions.method reste obligatoire).
export const METHOD_BY_ACCOUNT_TYPE: Record<AccountType, string> = {
  especes: "Espèces",
  mobile_money: "Mobile Money",
  banque: "Virement bancaire",
  epargne: "Autre",
  // Une tontine se cotise presque toujours en espèces, à la réunion.
  tontine: "Espèces",
  // La caisse de secours se remplit et se vide de la même façon.
  caisse: "Espèces",
  projet: "Espèces",
  autre: "Autre",
};

export const TRANSFER_FEE_CATEGORY = "Frais Mobile Money";

/** Catégories de frais (champ « Frais » d'une opération ou d'un virement). */
export const FEE_CATEGORIES = ["Frais Mobile Money", "Frais bancaires", "Frais"] as const;

/** Catégorie des frais selon le compte qui les paie (choix validé avec Yannis). */
export function feeCategoryFor(type: AccountType): string {
  if (type === "mobile_money") return "Frais Mobile Money";
  if (type === "banque") return "Frais bancaires";
  return "Frais";
}
export const DEFAULT_ACCOUNT_NAME = "Espèces";

export interface AccountRow {
  id: string;
  user_id: string;
  name: string;
  type: AccountType;
  opening_balance: string;
  archived: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface AccountWithBalanceRow extends AccountRow {
  balance: string;
}

export interface TransferRow {
  id: string;
  user_id: string;
  from_account_id: string;
  to_account_id: string;
  amount: string;
  fee: string;
  occurred_on: string;
  note: string | null;
  created_at: Date;
  updated_at: Date;
}

type Queryable = Pick<PoolClient, "query">;

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "23505";
}

/**
 * Renvoie l'id du compte par défaut de l'utilisateur (son plus ancien compte
 * actif), en créant le compte « Espèces » s'il n'en a encore aucun — cas d'un
 * utilisateur inscrit après la migration 029. Idempotent même en cas d'appels
 * concurrents (index unique sur le nom + ON CONFLICT DO NOTHING).
 */
export async function ensureDefaultAccount(userId: string, db: Queryable = pool): Promise<string> {
  const find = () =>
    db.query<{ id: string }>(
      // La cagnotte d'une tontine n'est jamais le compte par défaut d'une
      // opération : ce n'est pas de l'argent dans lequel on puise (voir
      // OFF_BUDGET_ACCOUNT_TYPES).
      `SELECT id FROM accounts
        WHERE user_id = $1 AND archived = false AND type <> ALL($2::text[])
        ORDER BY created_at ASC, id ASC LIMIT 1`,
      [userId, OFF_BUDGET_ACCOUNT_TYPES],
    );
  const existing = await find();
  if (existing.rows[0]) return existing.rows[0].id;
  await db.query(
    `INSERT INTO accounts (user_id, name, type) VALUES ($1, $2, 'especes')
     ON CONFLICT (user_id, lower(name)) DO NOTHING`,
    [userId, DEFAULT_ACCOUNT_NAME],
  );
  const created = await find();
  if (created.rows[0]) return created.rows[0].id;
  // Un compte « Espèces » existe déjà mais il est archivé (et c'était le seul
  // compte) : on le réactive plutôt que d'en créer un second.
  const { rows } = await db.query<{ id: string }>(
    `UPDATE accounts SET archived = false
     WHERE user_id = $1 AND lower(name) = lower($2) RETURNING id`,
    [userId, DEFAULT_ACCOUNT_NAME],
  );
  return rows[0]!.id;
}

async function getOwnedAccount(userId: string, id: string, db: Queryable = pool): Promise<AccountRow> {
  const { rows } = await db.query<AccountRow>(`SELECT * FROM accounts WHERE id = $1 AND user_id = $2`, [id, userId]);
  if (!rows[0]) throw Errors.accountNotFound();
  return rows[0];
}

/**
 * Vérifie qu'un compte appartient à l'utilisateur ET peut recevoir un nouveau
 * mouvement (non archivé). Utilisé par transactionService et par les virements.
 */
export async function assertAccountUsable(userId: string, accountId: string, db: Queryable = pool): Promise<AccountRow> {
  const account = await assertAccountActive(userId, accountId, db);
  // Refus par défaut : objectifs, échéances et virements ordinaires n'ont pas
  // à puiser dans la caisse d'un projet. Les deux seules portes sont
  // projectCaisseService et assertCaisseUse ci-dessous.
  if (account.type === "projet") throw Errors.accountIsProjectCaisse();
  return account;
}

export async function assertAccountActive(userId: string, accountId: string, db: Queryable = pool): Promise<AccountRow> {
  const account = await getOwnedAccount(userId, accountId, db);
  if (account.archived) throw Errors.accountArchived();
  return account;
}

/** Verrouille un compte jusqu'à la fin de la transaction SQL en cours. */
export async function lockAccount(client: PoolClient, accountId: string): Promise<void> {
  await client.query(`SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE`, [accountId]);
}

export function projectCaisseName(projectName: string): string {
  return `Caisse · ${projectName}`;
}

/**
 * Une opération payée avec la caisse d'un projet doit être une dépense DE ce
 * projet, et la caisse ne descend jamais sous zéro. À appeler après l'écriture
 * (frais compris), dans la même transaction SQL : un refus annule tout. Sans
 * effet pour les autres comptes.
 */
export async function assertCaisseUse(
  client: PoolClient,
  userId: string,
  tx: { type: string; account_id: string; project_id: string | null },
): Promise<void> {
  const account = await getOwnedAccount(userId, tx.account_id, client);
  if (account.type !== "projet") return;
  const { rows } = await client.query<{ id: string }>(`SELECT id FROM projects WHERE caisse_account_id = $1`, [account.id]);
  // Projet supprimé depuis : sa caisse est archivée, ses anciennes dépenses
  // restent corrigeables.
  if (tx.type !== "depense" || (rows[0] && rows[0].id !== tx.project_id)) throw Errors.accountIsProjectCaisse();
  await assertCaisseNotNegative(client, userId, account.id);
}

async function assertCaisseNotNegative(client: PoolClient, userId: string, accountId: string): Promise<void> {
  const balance = await accountBalanceOf(userId, accountId, client);
  if (balance < 0) throw Errors.projectCaisseInsufficient({ missing: -balance });
}

/** Vérifie seulement l'appartenance (un mouvement existant peut rester sur un compte archivé). */
export async function assertAccountOwned(userId: string, accountId: string): Promise<AccountRow> {
  return getOwnedAccount(userId, accountId);
}

const BALANCE_SELECT = `
  SELECT a.*,
    (a.opening_balance
      + COALESCE((SELECT SUM(CASE WHEN t.type = 'revenu' THEN t.amount ELSE -t.amount END)
                  FROM transactions t WHERE t.account_id = a.id), 0)
      + COALESCE((SELECT SUM(tr.amount) FROM transfers tr WHERE tr.to_account_id = a.id), 0)
      - COALESCE((SELECT SUM(tr.amount) FROM transfers tr WHERE tr.from_account_id = a.id), 0)
    )::numeric(14, 2) AS balance
  FROM accounts a`;

export async function listAccounts(userId: string): Promise<AccountWithBalanceRow[]> {
  await ensureDefaultAccount(userId);
  const { rows } = await pool.query<AccountWithBalanceRow>(
    `${BALANCE_SELECT} WHERE a.user_id = $1 ORDER BY a.archived ASC, a.created_at ASC, a.id ASC`,
    [userId],
  );
  return rows;
}

/**
 * Solde d'un compte à cet instant — dans la transaction SQL en cours si un
 * client est passé, ce qui est indispensable à savingsGoalService : il crée
 * d'abord le virement puis vérifie que la réservation d'épargne tient dans le
 * solde, et doit donc voir le virement qu'il vient d'écrire.
 */
export async function accountBalanceOf(userId: string, accountId: string, db: Queryable = pool): Promise<number> {
  const { rows } = await db.query<{ balance: string }>(`${BALANCE_SELECT} WHERE a.id = $1 AND a.user_id = $2`, [
    accountId,
    userId,
  ]);
  if (!rows[0]) throw Errors.accountNotFound();
  return Number(rows[0].balance);
}

async function getAccountWithBalance(userId: string, id: string): Promise<AccountWithBalanceRow> {
  const { rows } = await pool.query<AccountWithBalanceRow>(`${BALANCE_SELECT} WHERE a.id = $1 AND a.user_id = $2`, [id, userId]);
  if (!rows[0]) throw Errors.accountNotFound();
  return rows[0];
}

export interface AccountInput {
  name: string;
  type: AccountType;
  openingBalance?: number;
}

/**
 * Crée un compte rattaché à une autre ressource (aujourd'hui : la cagnotte
 * d'une tontine), DANS la transaction de l'appelant.
 *
 * Volontairement sans assertCanCreate : ce compte n'est pas un compte que
 * l'utilisateur a choisi d'ouvrir, c'est l'envers comptable d'un groupe de
 * tontine qui a, lui, déjà été compté par la limite `tontine`. Le faire
 * compter deux fois empêcherait un utilisateur au Gratuit de créer la tontine
 * à laquelle il a droit.
 *
 * Le nom est suffixé en cas de collision plutôt que de faire échouer la
 * création du groupe pour un homonyme.
 */
export async function createLinkedAccount(
  client: PoolClient,
  userId: string,
  input: AccountInput,
): Promise<string> {
  const base = input.name.trim().slice(0, 50);
  for (let attempt = 0; attempt < 20; attempt++) {
    const name = attempt === 0 ? base : `${base} (${attempt + 1})`;
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO accounts (user_id, name, type, opening_balance) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, lower(name)) DO NOTHING RETURNING id`,
      [userId, name, input.type, input.openingBalance ?? 0],
    );
    if (rows[0]) return rows[0].id;
  }
  throw Errors.accountNameTaken();
}

/** Renomme un compte rattaché ; suffixé en cas d'homonyme, comme à la création. */
export async function renameLinkedAccount(client: PoolClient, accountId: string, wanted: string): Promise<void> {
  const base = wanted.trim().slice(0, 50);
  for (let attempt = 0; attempt < 20; attempt++) {
    const name = attempt === 0 ? base : `${base} (${attempt + 1})`;
    const { rowCount } = await client.query(
      `UPDATE accounts a SET name = $2
        WHERE a.id = $1 AND NOT EXISTS (
          SELECT 1 FROM accounts b WHERE b.user_id = a.user_id AND b.id <> a.id AND lower(b.name) = lower($2))`,
      [accountId, name],
    );
    if (rowCount) return;
  }
  throw Errors.accountNameTaken();
}

export async function createAccount(userId: string, input: AccountInput): Promise<AccountWithBalanceRow> {
  // Le compte « Espèces » d'office (choix validé, voir migration 029) doit
  // exister AVANT le premier compte personnalisé : sinon un utilisateur dont
  // la première action est de créer « MoMo » n'aurait jamais de compte
  // Espèces, et MoMo deviendrait son compte par défaut.
  await ensureDefaultAccount(userId);
  // Après ensureDefaultAccount : le compte « Espèces » d'office ne doit jamais
  // être refusé par une limite de formule, il fait partie du socle.
  await assertCanCreate(userId, "account");
  try {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO accounts (user_id, name, type, opening_balance) VALUES ($1, $2, $3, $4) RETURNING id`,
      [userId, input.name.trim(), input.type, input.openingBalance ?? 0],
    );
    return getAccountWithBalance(userId, rows[0]!.id);
  } catch (err) {
    if (isUniqueViolation(err)) throw Errors.accountNameTaken();
    throw err;
  }
}

async function countActiveAccounts(userId: string, db: Queryable = pool): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `SELECT count(*) AS n FROM accounts WHERE user_id = $1 AND archived = false AND type <> 'projet'`,
    [userId],
  );
  return Number(rows[0]!.n);
}

export async function updateAccount(
  userId: string,
  id: string,
  input: Partial<AccountInput> & { archived?: boolean },
): Promise<AccountWithBalanceRow> {
  const current = await getOwnedAccount(userId, id);
  if (current.type === "projet") throw Errors.accountIsProjectCaisse();
  if (input.archived === true && !current.archived && (await countActiveAccounts(userId)) <= 1) {
    throw Errors.accountLastActive();
  }
  try {
    await pool.query(
      `UPDATE accounts SET
         name = COALESCE($3, name),
         type = COALESCE($4, type),
         opening_balance = COALESCE($5, opening_balance),
         archived = COALESCE($6, archived)
       WHERE id = $1 AND user_id = $2`,
      [id, userId, input.name?.trim() ?? null, input.type ?? null, input.openingBalance ?? null, input.archived ?? null],
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw Errors.accountNameTaken();
    throw err;
  }
  return getAccountWithBalance(userId, id);
}

/**
 * Supprime un compte jamais utilisé. Un compte qui porte des mouvements ou
 * des virements ne se supprime pas (son historique en dépend) : il faut
 * l'archiver. Le dernier compte actif ne peut pas non plus disparaître.
 */
export async function deleteAccount(userId: string, id: string): Promise<void> {
  const account = await getOwnedAccount(userId, id);
  if (account.type === "projet") throw Errors.accountIsProjectCaisse();
  const { rows } = await pool.query<{ used: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM transactions WHERE account_id = $1)
         OR EXISTS (SELECT 1 FROM transfers WHERE from_account_id = $1 OR to_account_id = $1) AS used`,
    [id],
  );
  if (rows[0]!.used) throw Errors.accountInUse();
  if (!account.archived && (await countActiveAccounts(userId)) <= 1) throw Errors.accountLastActive();
  await pool.query(`DELETE FROM accounts WHERE id = $1 AND user_id = $2`, [id, userId]);
}

// ---------------------------------------------------------------------------
// Virements
// ---------------------------------------------------------------------------

export async function listTransfers(userId: string): Promise<TransferRow[]> {
  const { rows } = await pool.query<TransferRow>(
    `SELECT * FROM transfers WHERE user_id = $1 ORDER BY occurred_on DESC, created_at DESC`,
    [userId],
  );
  return rows;
}

export interface TransferInput {
  fromAccountId: string;
  toAccountId: string;
  amount: number;
  fee?: number;
  occurredOn: string;
  note?: string;
}

/**
 * Crée un virement neutre entre deux comptes de l'utilisateur. Si des frais
 * sont indiqués, une vraie dépense de frais (« Frais Mobile Money »,
 * « Frais bancaires » ou « Frais » selon le compte) est créée sur le
 * compte débité, liée au virement (transfer_id) — le tout dans une seule
 * transaction SQL : jamais un virement sans ses frais, ni l'inverse.
 */
export async function createTransfer(
  userId: string,
  input: TransferInput,
): Promise<{ transfer: TransferRow; feeTransaction: TransactionRow | null }> {
  return withTransaction((client) => createTransferIn(client, userId, input));
}

/**
 * Même chose, mais DANS une transaction SQL déjà ouverte par l'appelant.
 * Existe pour savingsGoalService : un versement d'épargne « par virement » doit
 * écrire le virement, ses frais et la réservation de l'objectif en un seul
 * bloc — jamais un virement sans sa réservation, ni l'inverse.
 */
export async function createTransferIn(
  client: PoolClient,
  userId: string,
  input: TransferInput,
  { caisseProjet = false }: { caisseProjet?: boolean } = {},
): Promise<{ transfer: TransferRow; feeTransaction: TransactionRow | null }> {
  if (input.fromAccountId === input.toAccountId) {
    throw Errors.validation({ field: "toAccountId", reason: "must differ from fromAccountId" });
  }
  const check = caisseProjet ? assertAccountActive : assertAccountUsable;
  const from = await check(userId, input.fromAccountId, client);
  const to = await check(userId, input.toAccountId, client);
  const fee = input.fee ?? 0;

  const { rows } = await client.query<TransferRow>(
    `INSERT INTO transfers (user_id, from_account_id, to_account_id, amount, fee, occurred_on, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [userId, from.id, to.id, input.amount, fee, input.occurredOn, input.note ?? null],
  );
  const transfer = rows[0]!;

  let feeTransaction: TransactionRow | null = null;
  if (fee > 0) {
    const feeRes = await client.query<TransactionRow>(
      `INSERT INTO transactions (user_id, type, category, amount, occurred_on, method, note, account_id, transfer_id)
       VALUES ($1, 'depense', $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        userId,
        feeCategoryFor(from.type),
        fee,
        input.occurredOn,
        METHOD_BY_ACCOUNT_TYPE[from.type],
        `Frais de virement : ${from.name} → ${to.name}`,
        from.id,
        transfer.id,
      ],
    );
    feeTransaction = feeRes.rows[0]!;
  }
  return { transfer, feeTransaction };
}

/**
 * Supprime un virement ; sa dépense « frais » éventuelle part avec lui
 * (ON DELETE CASCADE).
 *
 * Exception : un virement qui adosse un mouvement d'épargne ne se supprime pas
 * d'ici. Le supprimer effacerait la ligne de journal mais laisserait la
 * réservation de l'objectif inchangée — l'objectif afficherait une épargne qui
 * ne correspond plus à aucun argent, exactement le défaut que la migration 033
 * corrige. L'utilisateur passe donc par « Retirer » dans le module Épargne, qui
 * défait les deux ensemble.
 */
export async function deleteTransfer(userId: string, id: string): Promise<void> {
  const { rows: linked } = await pool.query(
    `SELECT 1 FROM savings_goal_contributions WHERE transfer_id = $1 AND user_id = $2`,
    [id, userId],
  );
  if (linked[0]) throw Errors.transferBacksSavings();
  // Même raison pour la tontine (migrations/034) : supprimer le virement
  // laisserait la cotisation cochée ou le tour clôturé en face de rien.
  // Depuis la migration 035, un virement peut aussi adosser la caisse de
  // solidarité d'une cotisation (`extra_transfer_id`) ou un mouvement de la
  // caisse de secours. Sans ces deux lignes, la contrainte RESTRICT remontait
  // en erreur 500 au lieu d'un refus explicite.
  const { rows: tontineLinked } = await pool.query(
    `SELECT 1 FROM tontine_contributions WHERE transfer_id = $1 OR extra_transfer_id = $1
     UNION ALL
     SELECT 1 FROM tontine_round_history WHERE transfer_id = $1
     UNION ALL
     SELECT 1 FROM tontine_caisse_movements WHERE transfer_id = $1`,
    [id],
  );
  if (tontineLinked[0]) throw Errors.transferBacksTontine();
  await withTransaction(async (client) => {
    const { rows } = await client.query<{ to_account_id: string; to_type: AccountType }>(
      `SELECT tr.to_account_id, a.type AS to_type FROM transfers tr JOIN accounts a ON a.id = tr.to_account_id
        WHERE tr.id = $1 AND tr.user_id = $2`,
      [id, userId],
    );
    if (!rows[0]) throw Errors.transferNotFound();
    // Annuler un versement dont l'argent est déjà dépensé laisserait la caisse
    // du projet négative.
    const versCaisse = rows[0].to_type === "projet";
    if (versCaisse) await lockAccount(client, rows[0].to_account_id);
    await client.query(`DELETE FROM transfers WHERE id = $1 AND user_id = $2`, [id, userId]);
    if (versCaisse) await assertCaisseNotNegative(client, userId, rows[0].to_account_id);
  });
}
