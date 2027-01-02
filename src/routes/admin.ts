import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { env } from "../config/env.js";
import { ADMIN_PAGE } from "../lib/pageCsp.js";
import { logger } from "../lib/logger.js";
import { isVisitorIp } from "../lib/clientIp.js";
import { Errors } from "../lib/errors.js";
import { checkRateLimit } from "../services/rateLimiter.js";
import { getAdminStats } from "../services/adminStatsService.js";
import { getAdminSubscriptions } from "../services/adminSubscriptionsService.js";
import { getAdminHealth } from "../services/adminHealthService.js";
import { getAdminUsage } from "../services/adminUsageService.js";
import { getAdminSecurity } from "../services/adminSecurityService.js";
import { listFeedbackForAdmin, replyToFeedback, setFeedbackStatus } from "../services/feedbackService.js";
import {
  ANNOUNCEMENT_DECORS,
  createAnnouncement,
  listAnnouncementsForAdmin,
  stopAnnouncement,
  updateScheduledAnnouncement,
} from "../services/announcementService.js";
import {
  findSupportCard,
  listAdminActions,
  maskPhone,
  recordAdminAction,
  unlockAccount,
  addEmailByAdmin,
} from "../services/adminActionsService.js";
import { getEntitlements } from "../services/entitlementService.js";
import { normalizePhone } from "../lib/phone.js";
import { logSecurityEvent } from "../services/securityEventService.js";

/**
 * Espace administrateur — étape 1 : tableau de bord en lecture seule.
 *
 * Connexion par un mot de passe à part (choix de Jean Pierre), rangé
 * UNIQUEMENT dans la variable ADMIN_PASSWORD sur Render. Tout est vérifié ici,
 * côté serveur ; la page /admin n'est qu'un affichage sans aucun pouvoir.
 *
 * Garde-fous :
 *   - ADMIN_PASSWORD vide ou trop court : l'espace admin est fermé, toutes
 *     ses adresses répondent 404 comme si elles n'existaient pas ;
 *   - comparaison du mot de passe en temps constant (pas d'indice par la durée) ;
 *   - essais limités : 5 par quart d'heure et par adresse IP, et 200 par
 *     heure au total, toutes IP confondues (contre un essai massif réparti ;
 *     assez haut pour qu'une seule personne ne puisse pas enfermer l'admin
 *     dehors en se trompant exprès) ;
 *   - le jeton de session admin dure 30 min, porte un « public » dédié et est
 *     signé avec une clé dérivée du mot de passe : changer ADMIN_PASSWORD sur
 *     Render déconnecte immédiatement toute session admin ouverte. Un jeton
 *     d'utilisateur ordinaire n'ouvre jamais l'espace admin, ni l'inverse ;
 *   - le mot de passe n'est jamais écrit dans les journaux (seuls l'IP et
 *     l'issue de la tentative le sont).
 */

const MIN_PASSWORD_LENGTH = 16;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADMIN_AUDIENCE = "poosser-admin";
const LOGIN_PER_IP = 5;
const LOGIN_PER_IP_WINDOW_SECONDS = 900;
const LOGIN_GLOBAL = 200;
const LOGIN_GLOBAL_WINDOW_SECONDS = 3600;

let warnedShortPassword = false;

/** Mot de passe admin utilisable, ou null si l'espace admin est fermé. */
function adminPassword(): string | null {
  const pwd = env.ADMIN_PASSWORD;
  if (!pwd) return null;
  if (pwd.length < MIN_PASSWORD_LENGTH) {
    if (!warnedShortPassword) {
      warnedShortPassword = true;
      logger.warn(
        { minLength: MIN_PASSWORD_LENGTH },
        "[admin] ADMIN_PASSWORD trop court : espace administrateur fermé",
      );
    }
    return null;
  }
  return pwd;
}

function signingKey(password: string): Buffer {
  return crypto.createHmac("sha256", env.JWT_ACCESS_SECRET).update(`poosser-admin:${password}`).digest();
}

function sameSecret(a: string, b: string): boolean {
  // Empreintes de longueur fixe : timingSafeEqual exige deux tailles égales,
  // et la durée ne révèle ni le contenu ni la longueur du vrai mot de passe.
  const ha = crypto.createHash("sha256").update(a, "utf8").digest();
  const hb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Toute l'API admin répond 404 tant que l'espace admin est fermé. */
function requireAdminEnabled(_req: Request, res: Response, next: NextFunction) {
  if (!adminPassword()) {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "Not found" } });
    return;
  }
  next();
}

function requireAdminToken(req: Request, _res: Response, next: NextFunction) {
  const password = adminPassword();
  const header = req.headers.authorization;
  if (!password || !header?.startsWith("Bearer ")) return next(Errors.unauthorized());
  try {
    const claims = jwt.verify(header.slice("Bearer ".length), signingKey(password), {
      algorithms: ["HS256"],
      audience: ADMIN_AUDIENCE,
    }) as jwt.JwtPayload;
    if (claims.sub !== "admin") return next(Errors.unauthorized());
  } catch {
    return next(Errors.unauthorized());
  }
  next();
}

const loginSchema = z.object({ password: z.string().min(1).max(200) });

export const adminApiRouter = Router();

adminApiRouter.use(requireAdminEnabled);

adminApiRouter.post("/login", async (req, res, next) => {
  try {
    const ip = req.ip ?? "unknown";
    const perIp = await checkRateLimit(`admin_login:ip:${ip}`, LOGIN_PER_IP, LOGIN_PER_IP_WINDOW_SECONDS);
    if (!perIp.allowed) throw Errors.rateLimited(perIp.retryAfterSeconds);
    const global = await checkRateLimit("admin_login:global", LOGIN_GLOBAL, LOGIN_GLOBAL_WINDOW_SECONDS);
    if (!global.allowed) throw Errors.rateLimited(global.retryAfterSeconds);

    const parsed = loginSchema.safeParse(req.body);
    const password = adminPassword()!;
    if (!parsed.success || !sameSecret(parsed.data.password, password)) {
      logger.warn({ ip }, "[admin] mot de passe administrateur refusé");
      await recordAdminAction({ action: "login_failed", ip });
      throw Errors.invalidCredentials();
    }

    const token = jwt.sign({ sub: "admin" }, signingKey(password), {
      algorithm: "HS256",
      audience: ADMIN_AUDIENCE,
      expiresIn: env.ADMIN_SESSION_TTL_SECONDS,
    });
    logger.info({ ip }, "[admin] connexion administrateur");
    await recordAdminAction({ action: "login", ip });
    res.json({ token, expiresInSeconds: env.ADMIN_SESSION_TTL_SECONDS });
  } catch (err) {
    next(err);
  }
});

adminApiRouter.get("/stats", requireAdminToken, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await getAdminStats());
  } catch (err) {
    next(err);
  }
});

// Fenêtre « Santé du système » : serveur, base, SMS, erreurs. Aucun secret.
adminApiRouter.get("/health", requireAdminToken, async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ ...(await getAdminHealth()), visitorIpRecognized: isVisitorIp(req.ip) });
  } catch (err) {
    next(err);
  }
});

// Fenêtre « Retours et support » : les retours envoyés depuis l'application.
adminApiRouter.get("/feedback", requireAdminToken, async (req, res, next) => {
  try {
    const status = req.query["status"];
    const filter = status === "nouveau" || status === "traite" ? status : undefined;
    res.set("Cache-Control", "no-store");
    res.json(await listFeedbackForAdmin(filter));
  } catch (err) {
    next(err);
  }
});

const feedbackStatusSchema = z.object({ status: z.enum(["nouveau", "traite"]) });

adminApiRouter.post("/feedback/:id/status", requireAdminToken, async (req, res, next) => {
  try {
    const id = req.params["id"];
    const parsed = feedbackStatusSchema.safeParse(req.body);
    if (typeof id !== "string" || !UUID_RE.test(id) || !parsed.success) throw Errors.validation({ field: "status" });
    const done = await setFeedbackStatus(id, parsed.data.status);
    if (!done) throw Errors.feedbackNotFound();
    await recordAdminAction({
      action: "feedback_status",
      userId: done.userId,
      phoneMasked: done.phoneMasked,
      outcome: parsed.data.status,
      ip: req.ip ?? null,
    });
    res.json({ status: parsed.data.status });
  } catch (err) {
    next(err);
  }
});

const feedbackReplySchema = z.object({
  message: z.string().trim().min(1).max(1000),
  seen: z.number().int().min(0),
});

// Répondre dans l'application. Le texte n'entre pas au journal, l'action oui.
adminApiRouter.post("/feedback/:id/reply", requireAdminToken, async (req, res, next) => {
  try {
    const id = req.params["id"];
    const parsed = feedbackReplySchema.safeParse(req.body);
    if (typeof id !== "string" || !UUID_RE.test(id) || !parsed.success) throw Errors.validation({ field: "message" });
    const done = await replyToFeedback(id, parsed.data.message, parsed.data.seen);
    if (!done) throw Errors.feedbackNotFound();
    if (done === "changed") throw Errors.feedbackChanged();
    await recordAdminAction({ action: "feedback_reply", userId: done.userId, phoneMasked: done.phoneMasked, ip: req.ip ?? null });
    res.status(201).json({ status: "traite" });
  } catch (err) {
    next(err);
  }
});

// Fenêtre « Annonces » : un message court affiché à tous dans l'application.
adminApiRouter.get("/announcements", requireAdminToken, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ announcements: await listAnnouncementsForAdmin() });
  } catch (err) {
    next(err);
  }
});

const announcementSchema = z.object({
  message: z.string().trim().min(1).max(280),
  level: z.enum(["info", "maintenance", "fete"]).default("info"),
  // Le décor va avec une fête, et elle seule ; une fête a toujours un titre.
  title: z.string().trim().min(1).max(40).optional(),
  decor: z.enum(ANNOUNCEMENT_DECORS).optional(),
  days: z.number().int().min(1).max(30).default(7),
  // Publication programmée : dans le futur, un an au plus. Absente = maintenant.
  startsAt: z
    .string()
    .datetime({ offset: true })
    .transform((v) => new Date(v))
    .refine((d) => d.getTime() > Date.now() && d.getTime() <= Date.now() + 366 * 86_400_000)
    .optional(),
}).refine((a) => (a.level === "fete") === (a.decor !== undefined) && (a.level !== "fete" || a.title !== undefined));

adminApiRouter.post("/announcements", requireAdminToken, async (req, res, next) => {
  try {
    const parsed = announcementSchema.safeParse(req.body);
    if (!parsed.success) throw Errors.validation({ fields: Object.keys(parsed.error.flatten().fieldErrors) });
    const created = await createAnnouncement(parsed.data);
    await recordAdminAction({ action: "announcement_create", outcome: parsed.data.level, ip: req.ip ?? null });
    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
});

// Modifier une annonce programmée, tant que son heure n'est pas venue.
adminApiRouter.post("/announcements/:id", requireAdminToken, async (req, res, next) => {
  try {
    const id = req.params["id"];
    if (typeof id !== "string" || !UUID_RE.test(id)) throw Errors.validation({ field: "id" });
    const parsed = announcementSchema.safeParse(req.body);
    if (!parsed.success) throw Errors.validation({ fields: Object.keys(parsed.error.flatten().fieldErrors) });
    const updated = await updateScheduledAnnouncement(id, parsed.data);
    if (!updated) throw Errors.announcementAlreadyPublished();
    await recordAdminAction({ action: "announcement_update", outcome: parsed.data.level, ip: req.ip ?? null });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

adminApiRouter.post("/announcements/:id/stop", requireAdminToken, async (req, res, next) => {
  try {
    const id = req.params["id"];
    if (typeof id !== "string" || !UUID_RE.test(id)) throw Errors.validation({ field: "id" });
    if (!(await stopAnnouncement(id))) throw Errors.announcementNotFound();
    await recordAdminAction({ action: "announcement_stop", ip: req.ip ?? null });
    res.json({ stopped: true });
  } catch (err) {
    next(err);
  }
});

// Fenêtre « Statistiques d'usage » : combien de personnes par module, sans montant.
adminApiRouter.get("/usage", requireAdminToken, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await getAdminUsage());
  } catch (err) {
    next(err);
  }
});

// Fenêtre « Sécurité » : connexions refusées, blocages, alertes. Comptages seulement.
adminApiRouter.get("/security", requireAdminToken, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await getAdminSecurity());
  } catch (err) {
    next(err);
  }
});

// Fenêtre « Abonnements et revenus » : abonnements payés à POOSSER, en totaux.
adminApiRouter.get("/subscriptions", requireAdminToken, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await getAdminSubscriptions());
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Étape 2 : aide aux utilisateurs (recherche, déblocage) et journal.
//
// Volontairement ABSENT : la réinitialisation du PIN par l'administrateur.
// Un code visible par l'admin lui permettrait d'entrer dans le compte ; elle
// viendra plus tard, avec un code envoyé directement par SMS à l'utilisateur.
// ---------------------------------------------------------------------------

// Une recherche par numéro est limitée : l'espace admin ne doit pas pouvoir
// servir à vérifier en masse quels numéros sont inscrits.
const SEARCH_PER_HOUR = 60;

const phoneSchema = z.object({ phone: z.string().min(4).max(32) });

function parsePhone(req: Request): string {
  const parsed = phoneSchema.safeParse(req.body);
  const phone = parsed.success ? normalizePhone(parsed.data.phone) : null;
  if (!phone) throw Errors.validation({ field: "phone" });
  return phone;
}

async function planLabel(userId: string): Promise<string> {
  const ent = await getEntitlements(userId);
  if (ent.plan.code === "gratuit") return ent.plan.name;
  const suffix = ent.status === "trialing" ? " (essai)" : ent.status === "courtesy" ? " (offert)" : "";
  return ent.plan.name + suffix;
}

adminApiRouter.post("/users/search", requireAdminToken, async (req, res, next) => {
  try {
    const limit = await checkRateLimit("admin_search:global", SEARCH_PER_HOUR, 3600);
    if (!limit.allowed) throw Errors.rateLimited(limit.retryAfterSeconds);
    const phone = parsePhone(req);
    const found = await findSupportCard(phone, planLabel);
    await recordAdminAction({
      action: "search",
      userId: found?.userId ?? null,
      phoneMasked: maskPhone(phone),
      outcome: found ? "found" : "not_found",
      ip: req.ip ?? null,
    });
    res.set("Cache-Control", "no-store");
    res.json(found ? { found: true, account: found.card } : { found: false });
  } catch (err) {
    next(err);
  }
});

adminApiRouter.post("/users/unlock", requireAdminToken, async (req, res, next) => {
  try {
    const phone = parsePhone(req);
    const found = await findSupportCard(phone, planLabel);
    if (!found) throw Errors.userNotFound();
    const unlocked = await unlockAccount(found.userId);
    await recordAdminAction({
      action: "unlock",
      userId: found.userId,
      phoneMasked: maskPhone(phone),
      outcome: unlocked ? "done" : "not_locked",
      ip: req.ip ?? null,
    });
    res.json({ unlocked });
  } catch (err) {
    next(err);
  }
});

// Ajout d'une adresse e-mail à un compte qui n'en a pas (maj45), pour qu'une
// personne qui a oublié son PIN puisse ensuite utiliser « PIN oublié ».
// Garde-fous : comptes SANS adresse uniquement (jamais de remplacement), mot de
// passe admin retapé (une session admin volée ne suffit pas), mêmes plafonds
// d'essais que la connexion admin, et chaque usage noté au journal admin ET au
// journal de sécurité du compte. À n'utiliser qu'après avoir vérifié l'identité
// de la personne (par exemple au téléphone).
const addEmailSchema = z.object({
  phone: z.string().min(4).max(32),
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(200),
});

adminApiRouter.post("/users/add-email", requireAdminToken, async (req, res, next) => {
  try {
    const ip = req.ip ?? "unknown";
    const perIp = await checkRateLimit(`admin_login:ip:${ip}`, LOGIN_PER_IP, LOGIN_PER_IP_WINDOW_SECONDS);
    if (!perIp.allowed) throw Errors.rateLimited(perIp.retryAfterSeconds);

    const parsed = addEmailSchema.safeParse(req.body);
    if (!parsed.success) throw Errors.validation({ field: parsed.error.issues[0]?.path[0] ?? "body" });
    if (!sameSecret(parsed.data.password, adminPassword()!)) {
      logger.warn({ ip }, "[admin] mot de passe refusé à la confirmation d'un ajout d'e-mail");
      await recordAdminAction({ action: "login_failed", ip });
      throw Errors.adminPasswordInvalid();
    }

    const phone = normalizePhone(parsed.data.phone);
    if (!phone) throw Errors.validation({ field: "phone" });
    const found = await findSupportCard(phone, planLabel);
    if (!found) throw Errors.userNotFound();

    const outcome = await addEmailByAdmin(found.userId, parsed.data.email);
    await recordAdminAction({ action: "email_added", userId: found.userId, phoneMasked: maskPhone(phone), outcome, ip });
    if (outcome === "already_set") throw Errors.emailAlreadySet();
    if (outcome === "taken") throw Errors.emailAlreadyRegistered();

    await logSecurityEvent({ userId: found.userId, type: "email_added", severity: "warning", ip, metadata: { via: "admin" } });
    res.json({ added: true });
  } catch (err) {
    next(err);
  }
});

adminApiRouter.get("/journal", requireAdminToken, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ entries: await listAdminActions(100) });
  } catch (err) {
    next(err);
  }
});

/** La page /admin elle-même : un simple affichage, fermé si l'admin l'est. */
export const adminPageRouter = Router();
adminPageRouter.get("/", requireAdminEnabled, (_req, res) => {
  res.set("Cache-Control", "no-store");
  // Pas d'indexation par les moteurs de recherche, pas d'affichage dans un cadre.
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.sendFile(ADMIN_PAGE);
});
