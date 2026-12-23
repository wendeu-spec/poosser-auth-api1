import { withTransaction } from "../db/pool.js";
import { Errors } from "../lib/errors.js";
import {
  accountBalanceOf,
  assertAccountUsable,
  createLinkedAccount,
  createTransferIn,
  isOffBudgetAccount,
  lockAccount,
  projectCaisseName,
  type TransferRow,
} from "./accountService.js";
import type { ProjectRow } from "./projectService.js";
import { reservedOnAccount } from "./savingsGoalService.js";
import type { TransactionRow } from "./transactionService.js";

/**
 * Caisse d'un projet (migrations/050) : l'argent sorti d'un compte pour
 * alimenter un projet, et l'argent non utilisé qu'on rend à un compte. Dans les
 * deux sens c'est un virement neutre, jamais une dépense ni un revenu.
 */

export interface CaisseMovementInput {
  accountId: string;
  amount: number;
  fee?: number;
  occurredOn: string;
}

export interface CaisseMovementResult {
  project: ProjectRow;
  transfer: TransferRow;
  feeTransaction: TransactionRow | null;
}

const EPSILON = 0.005;
const round2 = (n: number) => Math.round(n * 100) / 100;

export async function moveProjectCaisse(
  userId: string,
  projectId: string,
  direction: "alimenter" | "rendre",
  input: CaisseMovementInput,
): Promise<CaisseMovementResult> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<ProjectRow>(
      `SELECT * FROM projects WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [projectId, userId],
    );
    let project = rows[0];
    if (!project) throw Errors.projectNotFound();

    const account = await assertAccountUsable(userId, input.accountId, client);
    if (isOffBudgetAccount(account.type)) throw Errors.validation({ field: "accountId" });

    let caisseId = project.caisse_account_id;
    if (!caisseId) {
      if (direction === "rendre") throw Errors.projectCaisseInsufficient({ available: 0 });
      caisseId = await createLinkedAccount(client, userId, { name: projectCaisseName(project.name), type: "projet" });
      const updated = await client.query<ProjectRow>(
        `UPDATE projects SET caisse_account_id = $2 WHERE id = $1 RETURNING *`,
        [projectId, caisseId],
      );
      project = updated.rows[0]!;
    }

    const alimenter = direction === "alimenter";
    const fromId = alimenter ? account.id : caisseId;
    // Verrou avant écriture : deux versements simultanés ne peuvent pas sortir
    // deux fois le même argent.
    await lockAccount(client, fromId);

    const fee = input.fee ?? 0;
    const reserved = alimenter ? await reservedOnAccount(client, userId, account.id) : 0;
    const available = round2((await accountBalanceOf(userId, fromId, client)) - reserved);
    if (input.amount + fee > available + EPSILON) {
      const details = { available: Math.max(available, 0) };
      throw alimenter ? Errors.projectFundExceedsAccount(details) : Errors.projectCaisseInsufficient(details);
    }

    const { transfer, feeTransaction } = await createTransferIn(client, userId, {
      fromAccountId: fromId,
      toAccountId: alimenter ? caisseId : account.id,
      amount: input.amount,
      fee,
      occurredOn: input.occurredOn,
      note: `${alimenter ? "Alimenter le projet" : "Rendu par le projet"} : ${project.name}`.slice(0, 280),
    }, { caisseProjet: true });
    return { project, transfer, feeTransaction };
  });
}
