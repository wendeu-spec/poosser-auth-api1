import { Router } from "express";
import { requireAccessToken } from "../middleware/auth.js";
import { validateBody } from "../middleware/validate.js";
import { env } from "../config/env.js";
import { Errors } from "../lib/errors.js";
import { suggestArchetype } from "../lib/projectArchetypes.js";
import {
  createTransactionSchema, updateTransactionSchema, renameCategorySchema,
  createTransactionFavoriteSchema, updateTransactionFavoriteSchema,
  createCategorySchema,
  upsertBudgetSchema,
  createSavingsGoalSchema, updateSavingsGoalSchema, savingsMovementSchema,
  createProjectSchema, updateProjectSchema,
  createRubriqueSchema, updateRubriqueSchema,
  createTontineSchema, updateTontineSchema, markContributionSchema, closeRoundSchema, caisseMovementSchema,
  createPlannerEventSchema, updatePlannerEventSchema, setPlannerEventStatusSchema, setPlannerEventSkipSchema,
  askAssistantSchema,
  decideBudgetProposalSchema,
  createAccountSchema, updateAccountSchema, projectCaisseMovementSchema,
  createTransferSchema,
  parseSmsSchema,
} from "../validators/businessSchemas.js";

import * as transactions from "../services/transactionService.js";
import * as favorites from "../services/favoriteService.js";
import * as categories from "../services/categoryService.js";
import * as budgets from "../services/budgetService.js";
import * as savingsGoals from "../services/savingsGoalService.js";
import * as projects from "../services/projectService.js";
import { moveProjectCaisse } from "../services/projectCaisseService.js";
import * as rubriques from "../services/rubriqueService.js";
import * as tontines from "../services/tontineService.js";
import * as plannerEvents from "../services/plannerEventService.js";
import { resolveLocale } from "../i18n/index.js";
import { askAssistant } from "../services/assistantService.js";
import * as budgetProposals from "../services/budgetProposalService.js";
import * as accounts from "../services/accountService.js";
import { parseMobileMoneySms } from "../lib/smsParser.js";
import { addUserMessage, createFeedback, listFeedbackForUser, openFeedback } from "../services/feedbackService.js";
import { listActiveAnnouncements } from "../services/announcementService.js";
import { checkRateLimit } from "../services/rateLimiter.js";
import { z } from "zod";
import { consumeQuota, getSubscriptionView } from "../services/entitlementService.js";

export const businessRouter = Router();

// Toutes les routes métier exigent une session active — aucune n'est jamais
// accessible sans access token valide (voir middleware/auth.ts).
businessRouter.use(requireAccessToken);

function requireParamId(id: string | string[] | undefined): string {
  if (typeof id !== "string") throw Errors.validation({ field: "id" });
  return id;
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------
businessRouter.get("/transactions", async (req, res) => {
  const projectId = typeof req.query.projectId === "string" ? req.query.projectId : undefined;
  res.json({ transactions: await transactions.listTransactions(req.auth!.userId, projectId) });
});
// Réponse : { transaction, feeTransaction } — feeTransaction est la dépense
// de frais liée (ou null s'il n'y a pas de frais).
businessRouter.post("/transactions", validateBody(createTransactionSchema), async (req, res) => {
  const result = await transactions.createTransaction(req.auth!.userId, req.body);
  res.status(201).json(result);
});
businessRouter.patch("/transactions/:id", validateBody(updateTransactionSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  res.json(await transactions.updateTransaction(req.auth!.userId, id, req.body));
});
businessRouter.delete("/transactions/:id", async (req, res) => {
  const id = requireParamId(req.params.id);
  await transactions.deleteTransaction(req.auth!.userId, id);
  res.status(204).send();
});

// ---------------------------------------------------------------------------
// Comptes (Espèces, Mobile Money, banque...) et virements entre comptes —
// voir accountService.ts et migrations/029_accounts_transfers.sql. Chaque
// compte est renvoyé avec son solde calculé (`balance`).
// ---------------------------------------------------------------------------
businessRouter.get("/accounts", async (req, res) => {
  res.json({ accounts: await accounts.listAccounts(req.auth!.userId) });
});
businessRouter.post("/accounts", validateBody(createAccountSchema), async (req, res) => {
  const account = await accounts.createAccount(req.auth!.userId, req.body);
  res.status(201).json({ account });
});
businessRouter.patch("/accounts/:id", validateBody(updateAccountSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  res.json({ account: await accounts.updateAccount(req.auth!.userId, id, req.body) });
});
businessRouter.delete("/accounts/:id", async (req, res) => {
  const id = requireParamId(req.params.id);
  await accounts.deleteAccount(req.auth!.userId, id);
  res.status(204).send();
});

// Formule courante, quotas consommés et grille tarifaire — lu par l'app au
// démarrage pour griser ce qui n'est pas accessible. Confort d'affichage
// seulement : c'est le serveur qui refuse, jamais ce que l'app croit.
businessRouter.get("/subscription", async (req, res) => {
  res.json({ subscription: await getSubscriptionView(req.auth!.userId) });
});

businessRouter.get("/transfers", async (req, res) => {
  res.json({ transfers: await accounts.listTransfers(req.auth!.userId) });
});
businessRouter.post("/transfers", validateBody(createTransferSchema), async (req, res) => {
  const result = await accounts.createTransfer(req.auth!.userId, req.body);
  res.status(201).json(result);
});
businessRouter.delete("/transfers/:id", async (req, res) => {
  const id = requireParamId(req.params.id);
  await accounts.deleteTransfer(req.auth!.userId, id);
  res.status(204).send();
});

// Lecture d'un SMS de confirmation Mobile Money. Ne lit ni n'écrit rien en
// base et ne journalise pas le texte : le résultat ne sert qu'à pré-remplir
// un formulaire que l'utilisateur vérifie avant d'enregistrer.
businessRouter.post("/sms/parse", validateBody(parseSmsSchema), async (req, res) => {
  // Exception assumée à la règle « les contrôles vivent dans les services » :
  // la lecture d'un SMS est une fonction pure sans service, et cette route est
  // sa seule porte d'entrée.
  await consumeQuota(req.auth!.userId, "sms_parse");
  res.json({ parsed: parseMobileMoneySms(req.body.text) });
});

// ---------------------------------------------------------------------------
// Favoris de saisie rapide — gabarits de transaction réutilisables (bouton
// "☆ Favori" sur une ligne d'historique, puis "⭐ Favoris" dans l'onglet
// Transactions pour les rejouer). Pas de notion de projet dans l'URL ici
// (contrairement aux rubriques) : un favori appartient directement à
// l'utilisateur, le project_id/rubrique_id éventuel n'est qu'un champ parmi
// d'autres dans son gabarit.
// ---------------------------------------------------------------------------
businessRouter.get("/transaction-favorites", async (req, res) => {
  res.json({ transactionFavorites: await favorites.listTransactionFavorites(req.auth!.userId) });
});
businessRouter.post("/transaction-favorites", validateBody(createTransactionFavoriteSchema), async (req, res) => {
  const favorite = await favorites.createTransactionFavorite(req.auth!.userId, req.body);
  res.status(201).json({ transactionFavorite: favorite });
});
businessRouter.patch("/transaction-favorites/:id", validateBody(updateTransactionFavoriteSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  res.json({ transactionFavorite: await favorites.updateTransactionFavorite(req.auth!.userId, id, req.body) });
});
businessRouter.delete("/transaction-favorites/:id", async (req, res) => {
  const id = requireParamId(req.params.id);
  await favorites.deleteTransactionFavorite(req.auth!.userId, id);
  res.status(204).send();
});

// ---------------------------------------------------------------------------
// Catégories personnalisées — s'ajoutent à la liste fixe (CATEGORIES, côté
// front) pour les listes déroulantes Transaction/Budget/Planner. Pas de
// PATCH : on supprime et on recrée plutôt que de renommer (évite de devoir
// décider si renommer une catégorie doit aussi renommer l'historique déjà
// enregistré, qui n'y est jamais rattaché que par chaîne — voir
// categoryService.ts).
// ---------------------------------------------------------------------------
businessRouter.get("/categories", async (req, res) => {
  res.json({ categories: await categories.listCategories(req.auth!.userId) });
});
businessRouter.post("/categories", validateBody(createCategorySchema), async (req, res) => {
  const category = await categories.createCategory(req.auth!.userId, req.body.name);
  res.status(201).json({ category });
});
/**
 * Ce qui porte ce nom de catégorie, table par table (maj35). Sert à l'annoncer
 * AVANT de renommer ou de supprimer : « 1 budget et 3 échéances portent ce
 * nom » vaut mieux qu'une surprise après coup.
 */
businessRouter.get("/categories/:id/usage", async (req, res) => {
  const id = requireParamId(req.params.id);
  const all = await categories.listCategories(req.auth!.userId);
  const found = all.find((c) => c.id === id);
  if (!found) throw Errors.categoryNotFound();
  res.json({ usage: await categories.categoryUsage(req.auth!.userId, found.name) });
});
/**
 * Renomme une catégorie personnelle ET toutes les lignes qui la portent
 * (maj35), dans une seule transaction SQL. Refuse un nom déjà pris : pas de
 * fusion.
 */
businessRouter.patch("/categories/:id", validateBody(renameCategorySchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  res.json(await categories.renameCategory(req.auth!.userId, id, req.body.name));
});
/**
 * Supprime une catégorie personnelle. `?reassignTo=<nom>` fait passer ses
 * opérations, échéances et favoris à une autre catégorie ; sans ce paramètre,
 * comportement d'origine — les lignes gardent le nom, il n'est simplement
 * plus proposé à la saisie.
 */
businessRouter.delete("/categories/:id", async (req, res) => {
  const id = requireParamId(req.params.id);
  const reassignTo = typeof req.query.reassignTo === "string" ? req.query.reassignTo : undefined;
  const result = await categories.deleteCategoryWithReassign(req.auth!.userId, id, reassignTo);
  // Sans réaffectation, la réponse reste celle d'avant maj35 : 204, sans
  // corps. Un client plus ancien ne doit pas se mettre à recevoir du JSON là
  // où il n'en attendait pas.
  if (!result.reassignedTo) return res.status(204).send();
  res.json(result);
});

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------
businessRouter.get("/budgets", async (req, res) => {
  res.json({ budgets: await budgets.listBudgets(req.auth!.userId) });
});
businessRouter.post("/budgets", validateBody(upsertBudgetSchema), async (req, res) => {
  const budget = await budgets.upsertBudget(req.auth!.userId, req.body.category, req.body.monthlyLimit);
  res.status(201).json({ budget });
});
businessRouter.delete("/budgets/:id", async (req, res) => {
  const id = requireParamId(req.params.id);
  await budgets.deleteBudget(req.auth!.userId, id);
  res.status(204).send();
});

// ---------------------------------------------------------------------------
// Épargne
// ---------------------------------------------------------------------------
businessRouter.get("/savings-goals", async (req, res) => {
  res.json({ savingsGoals: await savingsGoals.listSavingsGoals(req.auth!.userId) });
});
businessRouter.post("/savings-goals", validateBody(createSavingsGoalSchema), async (req, res) => {
  const goal = await savingsGoals.createSavingsGoal(req.auth!.userId, req.body);
  res.status(201).json({ savingsGoal: goal });
});
businessRouter.patch("/savings-goals/:id", validateBody(updateSavingsGoalSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  res.json({ savingsGoal: await savingsGoals.updateSavingsGoal(req.auth!.userId, id, req.body) });
});
businessRouter.delete("/savings-goals/:id", async (req, res) => {
  const id = requireParamId(req.params.id);
  await savingsGoals.deleteSavingsGoal(req.auth!.userId, id);
  res.status(204).send();
});
// Versement vers un objectif ("+ Verser") — journalisé pour permettre un
// calcul exact "épargné cette semaine" côté résumé hebdomadaire (voir
// migrations/023_savings_goal_contributions.sql). Route à part plutôt qu'un
// simple PATCH currentAmount : on veut une trace datée de chaque versement,
// pas seulement le nouveau solde.
//
// Depuis la migration 033, le corps porte aussi le MODE : « reservation »
// (l'argent est déjà sur le compte de l'objectif) ou « virement » (il vient du
// compte `counterpartAccountId`, et un vrai virement est créé). La réponse
// renvoie donc aussi le virement et ses frais, pour que le client rafraîchisse
// ses comptes sans recharger toute la page.
businessRouter.post("/savings-goals/:id/contributions", validateBody(savingsMovementSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  const result = await savingsGoals.addContribution(req.auth!.userId, id, req.body);
  res.status(201).json({
    savingsGoal: result.goal,
    contribution: result.contribution,
    transfer: result.transfer,
    feeTransaction: result.feeTransaction,
  });
});
// Retrait depuis un objectif ("− Retirer"). Route séparée plutôt qu'un montant
// négatif sur /contributions : le sens de l'opération doit être explicite dans
// l'URL, et un signe inversé par erreur côté client ne doit pas pouvoir vider
// une épargne.
businessRouter.post("/savings-goals/:id/withdrawals", validateBody(savingsMovementSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  const result = await savingsGoals.withdrawContribution(req.auth!.userId, id, req.body);
  res.status(201).json({
    savingsGoal: result.goal,
    contribution: result.contribution,
    transfer: result.transfer,
    feeTransaction: result.feeTransaction,
  });
});
// Journal complet des mouvements d'épargne de l'utilisateur (tous objectifs
// confondus, montants signés : un retrait est négatif) —
// non imbriqué sous /savings-goals/:id pour éviter à chaque client de faire
// une requête par objectif ; même convention que /transaction-favorites.
businessRouter.get("/savings-goal-contributions", async (req, res) => {
  res.json({ savingsGoalContributions: await savingsGoals.listRecentContributions(req.auth!.userId) });
});

// ---------------------------------------------------------------------------
// Projets — chaque projet renvoie ses totaux calculés depuis les
// transactions rattachées (total_in, total_out, balance, transaction_count).
// Le détail des transactions d'un projet se récupère via
// GET /transactions?projectId=... (déjà filtrable ci-dessus).
// ---------------------------------------------------------------------------
businessRouter.get("/projects", async (req, res) => {
  res.json({ projects: await projects.listProjects(req.auth!.userId) });
});
/**
 * Reconnaît l'archétype d'un projet depuis son nom et PROPOSE sa nature et
 * une liste de rubriques (migration 038). Rien n'est créé : c'est le client
 * qui affiche la proposition, et l'utilisateur qui la valide ou l'ignore —
 * même principe que la proposition de budget mensuel.
 *
 * Renvoie `{ suggestion: null }` quand rien ne correspond : mieux vaut ne
 * rien proposer qu'une liste à côté de la plaque.
 */
businessRouter.get("/project-archetype", async (req, res) => {
  const name = typeof req.query.name === "string" ? req.query.name : "";
  res.json({ suggestion: suggestArchetype(name) });
});
businessRouter.get("/projects/:id", async (req, res) => {
  const id = requireParamId(req.params.id);
  res.json({ project: await projects.getProject(req.auth!.userId, id) });
});
businessRouter.post("/projects", validateBody(createProjectSchema), async (req, res) => {
  const project = await projects.createProject(req.auth!.userId, req.body);
  res.status(201).json({ project });
});
businessRouter.patch("/projects/:id", validateBody(updateProjectSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  res.json({ project: await projects.updateProject(req.auth!.userId, id, req.body) });
});
businessRouter.delete("/projects/:id", async (req, res) => {
  const id = requireParamId(req.params.id);
  await projects.deleteProject(req.auth!.userId, id);
  res.status(204).send();
});
// Caisse du projet (migrations/050) : virement neutre depuis ou vers un compte.
businessRouter.post("/projects/:id/caisse/alimenter", validateBody(projectCaisseMovementSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  res.status(201).json(await moveProjectCaisse(req.auth!.userId, id, "alimenter", req.body));
});
businessRouter.post("/projects/:id/caisse/rendre", validateBody(projectCaisseMovementSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  res.status(201).json(await moveProjectCaisse(req.auth!.userId, id, "rendre", req.body));
});

// ---------------------------------------------------------------------------
// Rubriques — postes de dépense à l'intérieur d'un projet. Imbriquées sous
// /projects/:projectId car une rubrique n'existe jamais hors de son projet.
// GET sans :projectId renvoie toutes les rubriques de l'utilisateur (tous
// projets confondus), pratique pour le chargement initial côté front.
// ---------------------------------------------------------------------------
businessRouter.get("/rubriques", async (req, res) => {
  res.json({ rubriques: await rubriques.listRubriques(req.auth!.userId) });
});
businessRouter.get("/projects/:projectId/rubriques", async (req, res) => {
  const projectId = requireParamId(req.params.projectId);
  res.json({ rubriques: await rubriques.listRubriques(req.auth!.userId, projectId) });
});
businessRouter.post("/projects/:projectId/rubriques", validateBody(createRubriqueSchema), async (req, res) => {
  const projectId = requireParamId(req.params.projectId);
  const rubrique = await rubriques.createRubrique(req.auth!.userId, projectId, req.body);
  res.status(201).json({ rubrique });
});
businessRouter.patch("/projects/:projectId/rubriques/:id", validateBody(updateRubriqueSchema), async (req, res) => {
  const projectId = requireParamId(req.params.projectId);
  const id = requireParamId(req.params.id);
  res.json({ rubrique: await rubriques.updateRubrique(req.auth!.userId, projectId, id, req.body) });
});
businessRouter.delete("/projects/:projectId/rubriques/:id", async (req, res) => {
  const projectId = requireParamId(req.params.projectId);
  const id = requireParamId(req.params.id);
  await rubriques.deleteRubrique(req.auth!.userId, projectId, id);
  res.status(204).send();
});

// ---------------------------------------------------------------------------
// Tontines
// ---------------------------------------------------------------------------
// En pause (TONTINE_ENABLED=false) : la liste répond « vide » au lieu d'une
// erreur, car l'application la lit au démarrage avec tout le reste. `paused`
// dit combien de groupes sont mis de côté. Tout le reste est refusé, ce qui
// protège aussi des anciennes versions encore ouvertes sur un téléphone.
businessRouter.get("/tontines", async (req, res) => {
  const list = await tontines.listTontines(req.auth!.userId);
  if (!env.TONTINE_ENABLED) return void res.json({ tontines: [], enabled: false, paused: list.length });
  res.json({ tontines: list, enabled: true });
});
businessRouter.use("/tontines", (_req, _res, next) => next(env.TONTINE_ENABLED ? undefined : Errors.tontinePaused()));
businessRouter.get("/tontines/:id", async (req, res) => {
  const id = requireParamId(req.params.id);
  res.json({ tontine: await tontines.getTontine(req.auth!.userId, id) });
});
businessRouter.post("/tontines", validateBody(createTontineSchema), async (req, res) => {
  const tontine = await tontines.createTontine(req.auth!.userId, req.body);
  res.status(201).json({ tontine });
});
businessRouter.patch("/tontines/:id", validateBody(updateTontineSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  const tontine = await tontines.updateTontine(req.auth!.userId, id, req.body);
  res.json({ tontine });
});
// Cocher une cotisation déplace désormais de l'argent pour de vrai quand c'est
// justifié (migrations/034) : ma cotisation devient un virement vers la
// cagnotte, celle d'un autre membre une entrée dans la cagnotte si je suis
// collecteur. Décocher défait exactement ce qui avait été créé.
businessRouter.post("/tontines/:id/contributions", validateBody(markContributionSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  const { memberId, paid, ...options } = req.body;
  const tontine = await tontines.markContribution(req.auth!.userId, id, memberId, paid, options);
  res.json({ tontine });
});
businessRouter.post("/tontines/:id/close-round", validateBody(closeRoundSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  const tontine = await tontines.closeRound(req.auth!.userId, id, req.body);
  res.json({ tontine });
});
businessRouter.delete("/tontines/:id", async (req, res) => {
  const id = requireParamId(req.params.id);
  await tontines.deleteTontine(req.auth!.userId, id);
  res.status(204).send();
});

// Caisse de secours du groupe (migrations/035). Un versement l'alimente, un
// secours en sort vers un membre — et seulement vers un membre : c'est ce qui
// distingue une caisse mutuelle d'un compte d'épargne.
businessRouter.get("/tontines/:id/caisse", async (req, res) => {
  const id = requireParamId(req.params.id);
  res.json({ caisseMovements: await tontines.listCaisseMovements(req.auth!.userId, id) });
});
businessRouter.post("/tontines/:id/caisse/versements", validateBody(caisseMovementSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  const tontine = await tontines.addCaisseVersement(req.auth!.userId, id, req.body);
  res.status(201).json({ tontine });
});
businessRouter.post("/tontines/:id/caisse/secours", validateBody(caisseMovementSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  const tontine = await tontines.addSecours(req.auth!.userId, id, req.body);
  res.status(201).json({ tontine });
});
// Annule un mouvement et défait l'argent qu'il avait créé — même principe que
// décocher une cotisation.
businessRouter.delete("/tontines/:id/caisse/:movementId", async (req, res) => {
  const id = requireParamId(req.params.id);
  const movementId = requireParamId(req.params.movementId);
  res.json({ tontine: await tontines.deleteCaisseMovement(req.auth!.userId, id, movementId) });
});

// ---------------------------------------------------------------------------
// Planner financier
// ---------------------------------------------------------------------------
businessRouter.get("/planner-events", async (req, res) => {
  res.json({ plannerEvents: await plannerEvents.listPlannerEvents(req.auth!.userId) });
});
businessRouter.post("/planner-events", validateBody(createPlannerEventSchema), async (req, res) => {
  const event = await plannerEvents.createPlannerEvent(req.auth!.userId, req.body);
  res.status(201).json({ plannerEvent: event });
});
businessRouter.patch("/planner-events/:id", validateBody(updatePlannerEventSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  res.json({ plannerEvent: await plannerEvents.updatePlannerEvent(req.auth!.userId, id, req.body) });
});
businessRouter.post("/planner-events/:id/status", validateBody(setPlannerEventStatusSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  // nextPlannerEvent est non-null quand l'événement validé était récurrent :
  // la prochaine occurrence vient d'être créée automatiquement (voir
  // plannerEventService.setPlannerEventStatus) et le client doit l'ajouter à
  // sa liste sans attendre un rechargement complet.
  const { event, nextEvent, transaction } = await plannerEvents.setPlannerEventStatus(req.auth!.userId, id, req.body.status, {
    createTransaction: req.body.createTransaction === true,
    occurredOn: req.body.occurredOn,
  });
  res.json({ plannerEvent: event, nextPlannerEvent: nextEvent, transaction });
});
businessRouter.post("/planner-events/:id/skip", validateBody(setPlannerEventSkipSchema), async (req, res) => {
  const id = requireParamId(req.params.id);
  res.json({ plannerEvent: await plannerEvents.setPlannerEventSkip(req.auth!.userId, id, req.body.date, req.body.skipped) });
});
businessRouter.delete("/planner-events/:id", async (req, res) => {
  const id = requireParamId(req.params.id);
  await plannerEvents.deletePlannerEvent(req.auth!.userId, id);
  res.status(204).send();
});

// ---------------------------------------------------------------------------
// Assistant IA — `context` est un résumé déjà calculé côté client (solde,
// budgets, score de santé...) ; voir assistantService.ts pour le détail du
// fournisseur actif (AI_PROVIDER) et de la limite de requêtes par utilisateur.
// Quand `source` revient à "fallback", le client doit répondre lui-même avec
// son moteur local existant (answerQuestion()) — ce n'est jamais une erreur.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Aide : messages à l'équipe (bug, question ou idée) et réponses reçues.
// Rattaché au compte du jeton, jamais à un identifiant venu du corps.
// ---------------------------------------------------------------------------
const feedbackSchema = z.object({
  kind: z.enum(["bug", "question", "idee"]),
  message: z.string().trim().min(1).max(1000),
  contactOk: z.boolean().default(false),
  // Version affichée dans l'application. Absente des applications d'avant la 0.9 ;
  // illisible, on l'ignore : un avis ne doit jamais être perdu pour ça.
  appVersion: z.string().regex(/^\d{1,3}(\.\d{1,3}){1,2}$/).optional().catch(undefined),
  // « Répondre » sous une annonce. Même règle : illisible, on l'ignore.
  announcementId: z.string().uuid().optional().catch(undefined),
});
function feedbackId(id: string | string[] | undefined): string {
  const parsed = z.string().uuid().safeParse(id);
  if (!parsed.success) throw Errors.feedbackNotFound();
  return parsed.data;
}
const feedbackMessageSchema = z.object({ message: z.string().trim().min(1).max(1000) });

// Annonces de l'équipe POOSSER (bandeau en haut de l'application).
businessRouter.get("/announcements", async (_req, res) => {
  res.json({ announcements: await listActiveAnnouncements() });
});

businessRouter.post("/feedback", validateBody(feedbackSchema), async (req, res) => {
  const limit = await checkRateLimit(`feedback:user:${req.auth!.userId}`, 10, 3600);
  if (!limit.allowed) throw Errors.rateLimited(limit.retryAfterSeconds);
  const body = req.body as z.infer<typeof feedbackSchema>;
  res.status(201).json(await createFeedback(req.auth!.userId, body));
});

businessRouter.get("/feedback", async (req, res) => {
  res.json({ items: await listFeedbackForUser(req.auth!.userId) });
});

// Ouvrir une conversation : la réponse est lue, la pastille disparaît.
businessRouter.post("/feedback/:id/read", async (req, res) => {
  const item = await openFeedback(req.auth!.userId, feedbackId(req.params.id));
  if (!item) throw Errors.feedbackNotFound();
  res.json({ item });
});

businessRouter.post("/feedback/:id/messages", validateBody(feedbackMessageSchema), async (req, res) => {
  const id = feedbackId(req.params.id);
  const limit = await checkRateLimit(`feedback-suite:user:${req.auth!.userId}`, 20, 3600);
  if (!limit.allowed) throw Errors.rateLimited(limit.retryAfterSeconds);
  const item = await addUserMessage(req.auth!.userId, id, req.body.message);
  if (!item) throw Errors.feedbackNotFound();
  res.status(201).json({ item });
});

businessRouter.post("/assistant/ask", validateBody(askAssistantSchema), async (req, res) => {
  const result = await askAssistant(req.auth!.userId, req.body.question, req.body.context, resolveLocale(req));
  res.json(result);
});

// ---------------------------------------------------------------------------
// Proposition automatique de budget mensuel — reprise des événements planner
// non récurrents du mois en cours comme point de départ du mois suivant (voir
// budgetProposalService.ts). Génération paresseuse : chaque GET /current peut
// déclencher la création de la proposition si c'est le bon moment et qu'elle
// n'existe pas déjà, mais jamais de tâche planifiée côté serveur.
// `shouldRemind` indique si le front doit afficher un rappel maintenant ; le
// front doit alors appeler /reminder-shown pour l'enregistrer (ce qui peut
// déclencher l'application automatique au plafond de rappels).
// ---------------------------------------------------------------------------
businessRouter.get("/budget-proposals/current", async (req, res) => {
  const result = await budgetProposals.getCurrentProposal(req.auth!.userId);
  res.json({ current: result });
});
businessRouter.post("/budget-proposals/:id/reminder-shown", async (req, res) => {
  const id = requireParamId(req.params.id);
  const result = await budgetProposals.recordReminderShown(req.auth!.userId, id);
  res.json(result);
});
businessRouter.post(
  "/budget-proposals/:id/decide",
  validateBody(decideBudgetProposalSchema),
  async (req, res) => {
    const id = requireParamId(req.params.id);
    const proposal = await budgetProposals.decideProposal(req.auth!.userId, id, req.body.status);
    res.json({ proposal });
  },
);
