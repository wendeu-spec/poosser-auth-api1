import crypto from "node:crypto";
import path from "node:path";
import { Router, type NextFunction, type Request, type Response } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { env } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { Errors } from "../lib/errors.js";
import { checkRateLimit } from "../services/rateLimiter.js";
import { getAdminStats } from "../services/adminStatsService.js";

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
 *   - essais limités : 5 par quart d'heure et par adresse IP, et 20 par heure
 *     au total, toutes IP confondues (contre un essai massif réparti) ;
 *   - le jeton de session admin dure 30 min, porte un « public » dédié et est
 *     signé avec une clé dérivée du mot de passe : changer ADMIN_PASSWORD sur
 *     Render déconnecte immédiatement toute session admin ouverte. Un jeton
 *     d'utilisateur ordinaire n'ouvre jamais l'espace admin, ni l'inverse ;
 *   - le mot de passe n'est jamais écrit dans les journaux (seuls l'IP et
 *     l'issue de la tentative le sont).
 */

const MIN_PASSWORD_LENGTH = 16;
const ADMIN_AUDIENCE = "poosser-admin";
const LOGIN_PER_IP = 5;
const LOGIN_PER_IP_WINDOW_SECONDS = 900;
const LOGIN_GLOBAL = 20;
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
      throw Errors.invalidCredentials();
    }

    const token = jwt.sign({ sub: "admin" }, signingKey(password), {
      algorithm: "HS256",
      audience: ADMIN_AUDIENCE,
      expiresIn: env.ADMIN_SESSION_TTL_SECONDS,
    });
    logger.info({ ip }, "[admin] connexion administrateur");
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

/** La page /admin elle-même : un simple affichage, fermé si l'admin l'est. */
const ADMIN_PAGE = path.join(process.cwd(), "public", "admin", "index.html");

export const adminPageRouter = Router();
adminPageRouter.get("/", requireAdminEnabled, (_req, res) => {
  res.set("Cache-Control", "no-store");
  // Pas d'indexation par les moteurs de recherche, pas d'affichage dans un cadre.
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.sendFile(ADMIN_PAGE);
});
