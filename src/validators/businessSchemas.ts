import { z } from "zod";
import { TRANSACTION_METHODS, PLANNER_FREQUENCIES, TONTINE_FREQUENCIES } from "../lib/categories.js";
import { TONTINE_ROLES } from "../services/tontineService.js";

// Historiquement un z.enum(CATEGORIES) fermé. Desserré en chaîne libre
// (bornée) pour accepter aussi les catégories personnalisées de l'utilisateur
// (voir categoryService.ts / migrations/026_categories.sql) sans avoir à
// faire un aller-retour base de données dans un schéma Zod synchrone — même
// choix que pour `category` sur budgets/transactions, déjà une simple chaîne
// en base, jamais une contrainte CHECK fermée.
const categorySchema = z.string().trim().min(1).max(60);
const amountSchema = z.number().positive().max(1_000_000_000);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date attendue au format AAAA-MM-JJ");

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------
export const createTransactionSchema = z.object({
  type: z.enum(["revenu", "depense"]),
  // Facultative ici, exigée par le service hors projet (migration 037) : la
  // règle dépend de la présence d'un projet ET de l'appartenance de la
  // rubrique à ce projet, ce qu'un schéma Zod synchrone ne peut pas vérifier.
  category: categorySchema.optional(),
  amount: amountSchema,
  occurredOn: dateSchema,
  method: z.enum(TRANSACTION_METHODS),
  note: z.string().trim().max(280).optional(),
  projectId: z.string().uuid().optional(),
  rubriqueId: z.string().uuid().optional(),
  // Absent = compte par défaut de l'utilisateur (voir accountService).
  accountId: z.string().uuid().optional(),
  // Frais payés pour l'opération (Mobile Money, banque...) : enregistrés comme
  // une dépense de frais liée. 0 / absent = aucun ; en modification, absent =
  // inchangés, 0 = supprimés.
  fee: z.number().min(0).max(1_000_000_000).optional(),
  // Clé d'idempotence de la file d'attente hors réseau (migration 039).
  // Uniquement à la création : rejouer la même clé renvoie l'opération déjà
  // enregistrée au lieu d'en créer une seconde. Format libre mais borné —
  // le client y met un UUID ; on n'impose pas le format pour ne pas casser
  // un client plus ancien ou un autre générateur.
  clientKey: z.string().trim().min(8).max(128).optional(),
});
// note/projectId/rubriqueId sont nullables (en plus d'optionnels) ici pour
// pouvoir les effacer/détacher explicitement en modification (bouton
// "Modifier" de l'historique) : absent = inchangé, null = efface/détache,
// valeur = remplace. Même logique tri-état que parentRubriqueId plus haut.
export const updateTransactionSchema = createTransactionSchema.partial().extend({
  note: z.string().trim().max(280).nullable().optional(),
  projectId: z.string().uuid().nullable().optional(),
  rubriqueId: z.string().uuid().nullable().optional(),
});

// ---------------------------------------------------------------------------
// Favoris de saisie rapide — gabarit de transaction (voir
// migrations/022_transaction_favorites.sql). Mêmes règles que les
// transactions (catégorie connue, méthode connue, rubrique exige un projet)
// et même sémantique tri-état en modification pour note/projectId/rubriqueId.
// ---------------------------------------------------------------------------
export const createTransactionFavoriteSchema = z.object({
  label: z.string().trim().min(1).max(60),
  type: z.enum(["revenu", "depense"]),
  // Même règle que pour une opération (migration 037) : facultative ici,
  // exigée par le service hors projet. Un favori créé depuis une opération de
  // projet n'a pas de catégorie — c'est sa rubrique qui le classe.
  category: categorySchema.optional(),
  amount: amountSchema,
  method: z.enum(TRANSACTION_METHODS),
  note: z.string().trim().max(280).optional(),
  projectId: z.string().uuid().optional(),
  rubriqueId: z.string().uuid().optional(),
});
export const updateTransactionFavoriteSchema = createTransactionFavoriteSchema.partial().extend({
  note: z.string().trim().max(280).nullable().optional(),
  projectId: z.string().uuid().nullable().optional(),
  rubriqueId: z.string().uuid().nullable().optional(),
});

// ---------------------------------------------------------------------------
// Catégories personnalisées — voir categoryService.ts. S'ajoutent à la liste
// fixe (CATEGORIES) sans distinction dépense/revenu (décision produit : une
// catégorie personnalisée est toujours disponible pour les deux).
// ---------------------------------------------------------------------------
export const createCategorySchema = z.object({
  name: z.string().trim().min(1).max(60),
});
// Renommer une catégorie personnelle (maj35) : mêmes bornes qu'à la création.
// Le renommage réécrit le nom dans les quatre tables qui le recopient, donc
// un nom vide ou démesuré y ferait autant de dégâts qu'ailleurs.
export const renameCategorySchema = z.object({
  name: z.string().trim().min(1).max(60),
});

// ---------------------------------------------------------------------------
// Budgets — définir une limite sur une catégorie existante la met à jour (upsert).
// ---------------------------------------------------------------------------
export const upsertBudgetSchema = z.object({
  category: categorySchema,
  monthlyLimit: amountSchema,
});

// ---------------------------------------------------------------------------
// Épargne
// ---------------------------------------------------------------------------
export const createSavingsGoalSchema = z.object({
  name: z.string().trim().min(1).max(120),
  targetAmount: amountSchema,
  currentAmount: z.number().min(0).max(1_000_000_000).optional(),
  deadline: dateSchema.optional(),
  // Compte où se trouve réellement l'argent épargné (migrations/033). Absent =
  // compte par défaut de l'utilisateur, comme pour une opération.
  accountId: z.string().uuid().optional(),
});
export const updateSavingsGoalSchema = createSavingsGoalSchema.partial();

// Mouvement d'épargne : versement (« + Verser ») ou retrait (« − Retirer »),
// voir savingsGoalService et migrations/033_savings_goal_accounts.sql.
//
// `mode` est optionnel et vaut « reservation » par défaut, pour deux raisons :
// c'est exactement le comportement qu'avait l'ancien bouton « + Verser » (mettre
// de côté sans rien déplacer), et un client PWA encore en cache, qui n'envoie
// que `amount`, continue donc de fonctionner au lieu d'échouer en validation.
export const savingsMovementSchema = z
  .object({
    amount: amountSchema,
    mode: z.enum(["reservation", "virement"]).default("reservation"),
    // Mode « virement » : compte d'origine pour un versement, compte de
    // destination pour un retrait.
    counterpartAccountId: z.string().uuid().optional(),
    fee: z.number().min(0).max(1_000_000_000).optional(),
    occurredOn: dateSchema.optional(),
    note: z.string().trim().max(280).optional(),
  })
  .refine((v) => v.mode !== "virement" || !!v.counterpartAccountId, {
    message: "Précisez le compte concerné pour un virement",
    path: ["counterpartAccountId"],
  });

// ---------------------------------------------------------------------------
// Projets (onglet Projets — suivi des entrées/sorties d'un projet donné)
// ---------------------------------------------------------------------------
export const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(120),
  icon: z.string().trim().min(1).max(8).optional(),
  targetAmount: amountSchema.optional(),
  targetDate: dateSchema.optional(),
  // Nature et économie du projet (migration 038). `null` efface, absent laisse
  // inchangé — on doit pouvoir retirer une quantité saisie par erreur.
  kind: z.enum(["depense", "activite"]).nullable().optional(),
  quantityProduced: z.number().positive().max(1_000_000_000).nullable().optional(),
  unitPrice: z.number().positive().max(1_000_000_000).nullable().optional(),
  saleCurrency: z.enum(["XAF", "XOF", "EUR", "USD", "GBP", "CAD"]).optional(),
  // Seulement pour un taux qui s'écarte de la parité fixe ; sinon le client
  // applique 1 EUR = 655,957 FCFA.
  exchangeRate: z.number().positive().max(100_000).nullable().optional(),
});
export const updateProjectSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  icon: z.string().trim().min(1).max(8).optional(),
  targetAmount: amountSchema.optional(),
  targetDate: dateSchema.optional(),
  status: z.enum(["actif", "termine", "archive"]).optional(),
  // Nature et économie du projet (migration 038). `null` efface, absent laisse
  // inchangé — on doit pouvoir retirer une quantité saisie par erreur.
  kind: z.enum(["depense", "activite"]).nullable().optional(),
  quantityProduced: z.number().positive().max(1_000_000_000).nullable().optional(),
  unitPrice: z.number().positive().max(1_000_000_000).nullable().optional(),
  saleCurrency: z.enum(["XAF", "XOF", "EUR", "USD", "GBP", "CAD"]).optional(),
  // Seulement pour un taux qui s'écarte de la parité fixe ; sinon le client
  // applique 1 EUR = 655,957 FCFA.
  exchangeRate: z.number().positive().max(100_000).nullable().optional(),
});

// Rubriques (postes de dépense à l'intérieur d'un projet, ex: "Transport",
// "Hébergement" pour un voyage). Imbriquées sous un projet (voir routes
// /projects/:projectId/rubriques) — pas de champ projectId ici, il vient de l'URL.
// parentRubriqueId est nullable (et non juste optionnel) pour pouvoir
// explicitement détacher une sous-rubrique de son parent lors d'une mise à
// jour (absent = inchangé, null = retire le parent, uuid = rattache).
export const createRubriqueSchema = z.object({
  name: z.string().trim().min(1).max(120),
  plannedAmount: amountSchema.optional(),
  parentRubriqueId: z.string().uuid().nullable().optional(),
  // Frais d'approche : compte dans le prix de revient, pas dans le coût
  // d'achat (migration 038).
  isLandedCost: z.boolean().optional(),
});
// En modification, null retire l'enveloppe prévue (absent = inchangée).
export const updateRubriqueSchema = createRubriqueSchema.partial().extend({
  plannedAmount: amountSchema.nullable().optional(),
});

// ---------------------------------------------------------------------------
// Tontines
// ---------------------------------------------------------------------------
export const createTontineSchema = z.object({
  name: z.string().trim().min(1).max(120),
  contributionAmount: amountSchema,
  frequency: z.enum(TONTINE_FREQUENCIES),
  // Reprend le champ "membres séparés par une virgule" du prototype : on
  // accepte directement la liste de noms, dans l'ordre de passage.
  members: z.array(z.string().trim().min(1).max(80)).min(2).max(50),
  // Argent réel (migrations/034). Le membre « c'est moi » est désigné par sa
  // position dans l'ordre de passage : à la création, les identifiants
  // n'existent pas encore côté client.
  myMemberPosition: z.number().int().min(1).max(50).optional(),
  role: z.enum(TONTINE_ROLES).optional(),
  lateFee: z.number().min(0).max(1_000_000_000).optional(),
  solidarityAmount: z.number().min(0).max(1_000_000_000).optional(),
  // Caisse de secours (migrations/035). Liste vide ou absente = la liste par
  // défaut du code s'applique (décès, maladie, naissance, mariage, scolarité,
  // incendie, autre) : un groupe n'a pas à la ressaisir pour l'utiliser.
  secoursMotifs: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});

// Versement libre à la caisse, ou secours versé à un membre. Un seul schéma
// pour les deux : mêmes champs, et c'est le service qui impose ce qui est
// obligatoire de part et d'autre (un secours exige un bénéficiaire et un
// motif, un versement n'en a pas besoin).
export const caisseMovementSchema = z.object({
  amount: amountSchema,
  // Secours : le membre qui reçoit. Versement : renseigné seulement par un
  // collecteur qui saisit le versement d'un autre membre.
  memberId: z.string().uuid().optional(),
  motif: z.string().trim().min(1).max(40).optional(),
  // Compte réel débité (versement) ou crédité (secours que je reçois).
  accountId: z.string().uuid().optional(),
  occurredOn: dateSchema.optional(),
  note: z.string().trim().max(280).optional(),
});

export const markContributionSchema = z.object({
  memberId: z.string().uuid(),
  paid: z.boolean(),
  // Cocher MA cotisation crée un vrai virement vers la cagnotte : d'où le
  // compte à débiter, les frais éventuels et la date.
  accountId: z.string().uuid().optional(),
  late: z.boolean().optional(),
  fee: z.number().min(0).max(1_000_000_000).optional(),
  occurredOn: dateSchema.optional(),
});

// `.default({})` n'est pas cosmétique : jusqu'ici cette route n'avait pas de
// corps, et le client PWA déployé l'appelle encore sans rien envoyer. Express
// laisse alors `req.body` à undefined, ce qu'un z.object() refuserait — un
// client en cache se retrouverait incapable de clôturer un tour.
export const closeRoundSchema = z
  .object({
    // Compte qui reçoit la cagnotte quand c'est mon tour.
    accountId: z.string().uuid().optional(),
    occurredOn: dateSchema.optional(),
  })
  .default({});

// Modification d'une tontine existante — tous les champs sont optionnels
// (partial update). memberNames renomme les membres existants dans l'ordre
// de passage ; ajouter/retirer un membre n'est pas permis ici (voir
// tontineService.updateTontine).
export const updateTontineSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  contributionAmount: amountSchema.optional(),
  frequency: z.enum(TONTINE_FREQUENCIES).optional(),
  memberNames: z.array(z.string().trim().min(1).max(80)).min(2).max(50).optional(),
  // `null` retire explicitement la désignation « c'est moi » ; absent = inchangé.
  myMemberPosition: z.number().int().min(1).max(50).nullable().optional(),
  role: z.enum(TONTINE_ROLES).optional(),
  lateFee: z.number().min(0).max(1_000_000_000).optional(),
  solidarityAmount: z.number().min(0).max(1_000_000_000).optional(),
  secoursMotifs: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});

// ---------------------------------------------------------------------------
// Planner financier
// ---------------------------------------------------------------------------
const recurrenceSchema = z.enum(PLANNER_FREQUENCIES);

export const createPlannerEventSchema = z.object({
  title: z.string().trim().min(1).max(160),
  eventDate: dateSchema,
  eventTime: z.string().regex(/^\d{2}:\d{2}$/, "Heure attendue au format HH:MM"),
  durationMinutes: z.number().int().positive().max(24 * 60),
  type: z.enum(["revenu", "depense"]),
  category: categorySchema,
  amount: amountSchema,
  // Optionnel : si renseigné, la validation ("Réalisé") de cet événement crée
  // automatiquement la prochaine occurrence à la date suivante (voir
  // plannerEventService.setPlannerEventStatus).
  recurrence: recurrenceSchema.optional(),
  // Compte de paiement / d'encaissement de l'échéance (absent = compte par défaut).
  accountId: z.string().uuid().optional(),
  // Noté dans la fiche du jour : exclu de la proposition de budget mensuel.
  dayOnly: z.boolean().optional(),
});
// recurrence nullable en plus d'optionnelle ici pour pouvoir l'effacer
// explicitement (repasser un événement récurrent en ponctuel) : absent =
// inchangée, null = retire la récurrence, valeur = la remplace — même
// sémantique tri-état que note/projectId/rubriqueId sur les transactions.
export const updatePlannerEventSchema = createPlannerEventSchema.omit({ dayOnly: true }).partial().extend({
  recurrence: recurrenceSchema.nullable().optional(),
  accountId: z.string().uuid().nullable().optional(),
});

export const setPlannerEventStatusSchema = z.object({
  status: z.enum(["a_venir", "realise", "non_realise"]),
  // true : le serveur crée lui-même le mouvement de l'échéance validée
  // (voir plannerEventService.setPlannerEventStatus).
  createTransaction: z.boolean().optional(),
  // Date du mouvement créé, calculée par l'app selon le jour LOCAL de
  // l'utilisateur ; absente = règle par défaut du serveur (jour UTC).
  occurredOn: dateSchema.optional(),
});

// Fiche du jour : décocher (true) ou remettre (false) une échéance ce jour-là.
export const setPlannerEventSkipSchema = z.object({ date: dateSchema, skipped: z.boolean() });

// ---------------------------------------------------------------------------
// Proposition automatique de budget mensuel — voir budgetProposalService.ts.
// Pas de schéma pour GET /current ni POST /:id/reminder-shown (aucun corps
// attendu) ; seule la décision explicite de l'utilisateur a un corps.
// ---------------------------------------------------------------------------
export const decideBudgetProposalSchema = z.object({
  status: z.enum(["validated", "dismissed"]),
});

// ---------------------------------------------------------------------------
// Assistant IA — `context` est un résumé déjà calculé côté client (solde,
// budgets, score de santé...), jamais les lignes de transactions brutes : on
// accepte un objet libre plutôt qu'un schéma rigide pour ne pas devoir faire
// évoluer ce validateur à chaque fois que le front enrichit son résumé, mais
// on borne sa taille sérialisée pour éviter qu'un corps de requête anormalement
// gros n'atteigne le fournisseur LLM.
const MAX_ASSISTANT_CONTEXT_JSON_LENGTH = 20_000;
export const askAssistantSchema = z.object({
  question: z.string().trim().min(1).max(500),
  context: z
    .record(z.string(), z.unknown())
    .refine((ctx) => JSON.stringify(ctx).length <= MAX_ASSISTANT_CONTEXT_JSON_LENGTH, {
      message: `context dépasse la taille maximale autorisée (${MAX_ASSISTANT_CONTEXT_JSON_LENGTH} caractères sérialisés)`,
    })
    .optional()
    .default({}),
});

// ---------------------------------------------------------------------------
// Comptes et virements (voir migrations/029_accounts_transfers.sql)
// ---------------------------------------------------------------------------
const accountTypeSchema = z.enum(["especes", "mobile_money", "banque", "epargne", "autre"]);
const accountNameSchema = z.string().trim().min(1).max(60);
// Un solde d'ouverture peut être négatif (découvert bancaire).
const openingBalanceSchema = z.number().min(-1_000_000_000).max(1_000_000_000);

export const createAccountSchema = z.object({
  name: accountNameSchema,
  type: accountTypeSchema,
  openingBalance: openingBalanceSchema.optional(),
});
export const updateAccountSchema = z.object({
  name: accountNameSchema.optional(),
  type: accountTypeSchema.optional(),
  openingBalance: openingBalanceSchema.optional(),
  archived: z.boolean().optional(),
});

export const createTransferSchema = z
  .object({
    fromAccountId: z.string().uuid(),
    toAccountId: z.string().uuid(),
    amount: amountSchema,
    fee: z.number().min(0).max(1_000_000_000).optional(),
    occurredOn: dateSchema,
    note: z.string().trim().max(280).optional(),
  })
  .refine((v) => v.fromAccountId !== v.toAccountId, {
    message: "Le compte de destination doit être différent du compte d'origine",
    path: ["toAccountId"],
  });

// Caisse d'un projet (migrations/050) : même corps pour alimenter et rendre.
export const projectCaisseMovementSchema = z.object({
  accountId: z.string().uuid(),
  amount: amountSchema,
  fee: z.number().min(0).max(1_000_000_000).optional(),
  occurredOn: dateSchema,
});

// ---------------------------------------------------------------------------
// Lecture d'un SMS Mobile Money (pré-remplissage, rien n'est enregistré)
// ---------------------------------------------------------------------------
export const parseSmsSchema = z.object({
  text: z.string().trim().min(10).max(1000),
});
