import "dotenv/config";
import { z } from "zod";

/**
 * Toute la configuration passe par ici. Rien n'est codé en dur ailleurs dans
 * l'application : chaque secret, chaque limite, chaque durée de vie vient de
 * l'environnement, validé au démarrage (on préfère planter tôt et clairement
 * plutôt que de tourner avec une config invalide).
 */
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),

  DATABASE_URL: z.string().min(1, "DATABASE_URL est requis"),
  DATABASE_SSL: z.coerce.boolean().default(false),

  JWT_ACCESS_SECRET: z.string().min(32, "JWT_ACCESS_SECRET doit faire au moins 32 caractères"),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().default(900),

  JWT_OTP_TICKET_SECRET: z.string().min(32),
  OTP_TICKET_TTL_SECONDS: z.coerce.number().int().positive().default(600),

  JWT_STEPUP_SECRET: z.string().min(32),
  JWT_STEPUP_TTL_SECONDS: z.coerce.number().int().positive().default(300),

  REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(2_592_000),

  ARGON2_PIN_MEMORY_KB: z.coerce.number().int().positive().default(65536),
  ARGON2_PIN_TIME_COST: z.coerce.number().int().positive().default(3),
  ARGON2_PIN_PARALLELISM: z.coerce.number().int().positive().default(1),

  OTP_LENGTH: z.coerce.number().int().min(4).max(8).default(6),
  // 15 minutes, et non 5 : à l'usage, les personnes peu habituées au
  // téléphone n'ont pas le temps de passer dans les SMS, lire le code et
  // revenir. Le risque ne s'allonge pas pour autant — le nombre d'essais est
  // plafonné par OTP_MAX_ATTEMPTS, pas par la durée.
  OTP_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),

  SMS_PROVIDER: z.enum(["console", "africastalking", "twilio"]).default("console"),
  AFRICASTALKING_USERNAME: z.string().optional().default(""),
  AFRICASTALKING_API_KEY: z.string().optional().default(""),
  AFRICASTALKING_SENDER_ID: z.string().optional().default(""),
  // Adresse de l'API (maj36). Par défaut la production ; le bac à sable
  // d'Africa's Talking s'utilise avec https://api.sandbox.africastalking.com
  // et le nom d'utilisateur « sandbox », pour essayer sans dépenser.
  AFRICASTALKING_BASE_URL: z.string().url().default("https://api.africastalking.com"),
  // Un fournisseur lent ne doit pas bloquer une inscription indéfiniment :
  // fetch() n'a aucun délai maximum par défaut.
  AFRICASTALKING_TIMEOUT_MS: z.coerce.number().int().positive().max(60_000).default(10_000),
  TWILIO_ACCOUNT_SID: z.string().optional().default(""),
  TWILIO_AUTH_TOKEN: z.string().optional().default(""),
  TWILIO_VERIFY_SERVICE_SID: z.string().optional().default(""),

  // Canal du code de vérification (maj42). « sms » : comme avant, par le
  // fournisseur SMS_PROVIDER. « email » : le code part par e-mail ; l'adresse
  // est alors demandée dès le premier écran de l'inscription, et le PIN oublié
  // se récupère par l'e-mail du compte (s'il n'en a pas : repli sur le SMS).
  OTP_CHANNEL: z.enum(["sms", "email"]).default("sms"),
  // « console » : le code n'apparaît que dans les journaux du serveur, aucun
  // e-mail réel. « brevo » : envoi réel par l'API de Brevo (https://brevo.com).
  EMAIL_PROVIDER: z.enum(["console", "brevo"]).default("console"),
  BREVO_API_KEY: z.string().optional().default(""),
  BREVO_BASE_URL: z.string().url().default("https://api.brevo.com"),
  BREVO_TIMEOUT_MS: z.coerce.number().int().positive().max(60_000).default(10_000),
  // Expéditeur : l'adresse doit appartenir à un domaine validé chez Brevo.
  EMAIL_FROM_ADDRESS: z.string().email().default("noreply@poosser.com"),
  EMAIL_FROM_NAME: z.string().min(1).max(80).default("POOSSER"),

  // PIN oublié par lien e-mail (maj43). Adresse publique de l'application,
  // utilisée pour fabriquer le lien envoyé par e-mail. Elle est FIXÉE ici et
  // jamais déduite de la requête : sinon un tiers pourrait, en trafiquant
  // l'en-tête Host, faire pointer le lien de quelqu'un d'autre vers son site.
  APP_PUBLIC_URL: z.string().url().default("https://app.poosser.com"),
  // Durée de validité du lien (30 minutes par défaut). Usage unique.
  PIN_RESET_LINK_TTL_SECONDS: z.coerce.number().int().positive().max(86_400).default(1800),

  // Code d'invitation de la période de test (pilote). Tant que les vrais SMS ne
  // sont pas branchés, les testeurs tapent ce code à la place du code SMS —
  // UNIQUEMENT pour créer un compte, jamais pour récupérer un compte (sinon
  // n'importe qui pourrait prendre le compte d'un autre). Inactif si l'un des
  // deux est vide, et inactif tout seul après la date de fin (fin de journée,
  // heure de Douala). Pour revenir au fonctionnement normal : effacer
  // PILOT_INVITE_CODE sur Render. Jamais de valeur dans ce dépôt public.
  PILOT_INVITE_CODE: z
    .string()
    .optional()
    .default("")
    .refine((v) => v === "" || /^\d{6}$/.test(v), "6 chiffres exactement"),
  PILOT_INVITE_UNTIL: z
    .string()
    .optional()
    .default("")
    .refine((v) => v === "" || /^\d{4}-\d{2}-\d{2}$/.test(v), "format AAAA-MM-JJ"),

  // Espace administrateur (tableau de bord, étape 1). Mot de passe rangé
  // UNIQUEMENT sur Render, jamais dans ce dépôt public. Vide = l'espace admin
  // est fermé (toutes ses adresses répondent 404). Moins de 16 caractères =
  // fermé aussi, avec un avertissement dans les journaux : on préfère un admin
  // fermé à un serveur qui refuse de démarrer à cause d'une faute de frappe.
  ADMIN_PASSWORD: z.string().optional().default(""),
  // Durée d'une connexion admin avant de redemander le mot de passe (30 min).
  ADMIN_SESSION_TTL_SECONDS: z.coerce.number().int().positive().max(86_400).default(1800),

  RATE_LIMIT_OTP_REQUEST_PER_PHONE: z.coerce.number().int().positive().default(3),
  RATE_LIMIT_OTP_REQUEST_PER_PHONE_WINDOW_SECONDS: z.coerce.number().int().positive().default(900),
  RATE_LIMIT_OTP_REQUEST_PER_IP: z.coerce.number().int().positive().default(10),
  RATE_LIMIT_OTP_REQUEST_PER_IP_WINDOW_SECONDS: z.coerce.number().int().positive().default(3600),
  RATE_LIMIT_OTP_RESEND_COOLDOWN_SECONDS: z.coerce.number().int().positive().default(60),

  RATE_LIMIT_OTP_VERIFY_PER_PHONE: z.coerce.number().int().positive().default(10),
  RATE_LIMIT_OTP_VERIFY_PER_PHONE_WINDOW_SECONDS: z.coerce.number().int().positive().default(900),

  RATE_LIMIT_LOGIN_PER_PHONE: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_LOGIN_PER_PHONE_WINDOW_SECONDS: z.coerce.number().int().positive().default(900),
  RATE_LIMIT_LOGIN_PER_IP: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_LOGIN_PER_IP_WINDOW_SECONDS: z.coerce.number().int().positive().default(900),
  ACCOUNT_LOCK_DURATION_SECONDS: z.coerce.number().int().positive().default(900),

  RATE_LIMIT_RECOVERY_PER_PHONE: z.coerce.number().int().positive().default(3),
  RATE_LIMIT_RECOVERY_PER_PHONE_WINDOW_SECONDS: z.coerce.number().int().positive().default(86400),

  RATE_LIMIT_CHANGE_PIN_PER_USER: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_CHANGE_PIN_PER_USER_WINDOW_SECONDS: z.coerce.number().int().positive().default(3600),

  AI_PROVIDER: z.enum(["console", "anthropic"]).default("console"),
  ANTHROPIC_API_KEY: z.string().optional().default(""),
  ANTHROPIC_MODEL: z.string().optional().default("claude-3-5-haiku-20241022"),

  RATE_LIMIT_ASSISTANT_PER_USER: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_ASSISTANT_PER_USER_WINDOW_SECONDS: z.coerce.number().int().positive().default(3600),
  // Filets anti-abus génériques par IP (compteurs séparés pour /auth et /api).
  RATE_LIMIT_GLOBAL_AUTH_PER_IP: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_GLOBAL_AUTH_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_GLOBAL_API_PER_IP: z.coerce.number().int().positive().default(300),
  RATE_LIMIT_GLOBAL_API_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),

  // Proposition automatique de budget mensuel (reprise des éléments du mois
  // précédent) : génération déclenchée paresseusement à partir du jour
  // configuré du mois en cours, jamais par une tâche planifiée (voir
  // budgetProposalService.ts). Cadence de rappel dégressive et plafonnée :
  // un rappel par jour les BUDGET_PROPOSAL_REMINDER_EARLY_DAYS premiers
  // jours (espacés d'au moins ..._GAP_HOURS_EARLY), puis jusqu'à deux par
  // jour ensuite (..._GAP_HOURS_LATE), jusqu'à un plafond total de rappels
  // affichés — au-delà, le budget proposé est appliqué automatiquement
  // (modifiable ensuite) plutôt que de rappeler indéfiniment.
  BUDGET_PROPOSAL_GENERATE_DAY_OF_MONTH: z.coerce.number().int().min(1).max(28).default(25),
  BUDGET_PROPOSAL_REMINDER_EARLY_DAYS: z.coerce.number().int().positive().default(3),
  BUDGET_PROPOSAL_REMINDER_GAP_HOURS_EARLY: z.coerce.number().int().positive().default(24),
  BUDGET_PROPOSAL_REMINDER_GAP_HOURS_LATE: z.coerce.number().int().positive().default(12),
  BUDGET_PROPOSAL_REMINDER_CAP: z.coerce.number().int().positive().default(10),

  // ---- Formules d'abonnement -------------------------------------------
  // Interrupteur maître : false = les limites sont calculées et les quotas
  // comptés, mais RIEN n'est jamais refusé. Permet de déployer les contrôles
  // sans changer le comportement, puis de les allumer quand les écrans de
  // paiement sont prêts (voir src/services/entitlementService.ts).
  // Pas z.coerce.boolean() : il lit le texte "false" comme true (Boolean("false")),
  // si bien que PLANS_ENFORCED=false ALLUMAIT les limites. Seuls "true", "1",
  // "yes", "on" (casse ignorée) valent true ; tout le reste, vide compris, vaut false.
  PLANS_ENFORCED: z
    .string()
    .optional()
    .default("false")
    .transform((v) => ["true", "1", "yes", "on"].includes(v.trim().toLowerCase())),
  // Tontine en pause pour le lancement (choix du 22/12/2026). false = la rubrique
  // disparaît de l'application et aucune écriture n'est acceptée ; les groupes et
  // leurs comptes restent en base. true la remet en service, sans migration.
  TONTINE_ENABLED: z
    .string()
    .optional()
    .default("false")
    .transform((v) => ["true", "1", "yes", "on"].includes(v.trim().toLowerCase())),
  // Jours de tolérance après l'échéance avant de retomber au Gratuit.
  PLAN_GRACE_DAYS: z.coerce.number().int().min(0).max(90).default(7),
  // Durée de l'essai Premium offert à l'inscription.
  PLAN_TRIAL_DAYS: z.coerce.number().int().min(0).max(365).default(30),

  DEFAULT_PHONE_COUNTRY: z.string().length(2).default("CM"),
  DEFAULT_LOCALE: z.enum(["fr", "en"]).default("fr"),
  CORS_ALLOWED_ORIGINS: z.string().default(""),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error("[config] Variables d'environnement invalides :", parsed.error.flatten().fieldErrors);
  throw new Error("Configuration invalide — voir .env.example");
}

export const env = parsed.data;

export const corsAllowedOrigins = env.CORS_ALLOWED_ORIGINS.split(",")
  .map((s) => s.trim())
  .filter(Boolean);
