import path from "node:path";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { logger } from "./lib/logger.js";
import { env, corsAllowedOrigins } from "./config/env.js";
import { authRouter } from "./routes/auth.js";
import { businessRouter } from "./routes/business.js";
import { adminApiRouter, adminPageRouter } from "./routes/admin.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { ADMIN_PAGE, APP_PAGE, inlineScriptHashes } from "./lib/pageCsp.js";
import { TRUSTED_PROXIES } from "./lib/clientIp.js";
import { globalIpRateLimit } from "./middleware/rateLimit.js";

// Dossier des fichiers statiques (PWA installable : manifest, service worker,
// icônes, et le prototype front-end lui-même) — servi tel quel sous /app.
// process.cwd() plutôt que __dirname : quelle que soit la profondeur de
// dist/ après compilation TypeScript, le process est toujours lancé depuis
// la racine du dépôt (voir "start" dans package.json), où vit public/.
const PUBLIC_DIR = path.join(process.cwd(), "public", "app");

export function createApp() {
  const app = express();

  app.disable("x-powered-by");
  // req.ip = le visiteur, pas l'intermédiaire (voir lib/clientIp.ts).
  app.set("trust proxy", TRUSTED_PROXIES);
  app.use(
    helmet({
      // La CSP stricte par défaut de helmet (aucun script/style inline,
      // aucune source externe) casserait /app/* : le prototype front-end est
      // un unique fichier HTML avec son JS/CSS inline. Son script est autorisé
      // par son empreinte, et lui seul : du code glissé dans une page par un
      // texte saisi ne s'exécute pas. Les bibliothèques d'export PDF/Excel
      // sont servies par nous (public/app/vendor).
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", ...inlineScriptHashes(APP_PAGE), ...inlineScriptHashes(ADMIN_PAGE)],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", "data:"],
          fontSrc: ["'self'", "data:"],
          connectSrc: ["'self'"],
          manifestSrc: ["'self'"],
          workerSrc: ["'self'"],
        },
      },
    }),
  );
  app.use(
    cors({
      origin: corsAllowedOrigins.length ? corsAllowedOrigins : false,
      credentials: true,
    }),
  );
  app.use(express.json({ limit: "32kb" })); // ni un payload d'auth ni une écriture métier n'a besoin d'être plus gros
  app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === "/health" } }));

  app.get("/health", (_req, res) => res.json({ status: "ok" }));

  // PWA installable : prototype front-end + manifest/service worker/icônes,
  // servis tels quels sous /app. index.html gère lui-même la navigation
  // interne (SPA à une seule page) ; aucune route serveur supplémentaire
  // n'est nécessaire au-delà des fichiers statiques.
  app.use("/app", express.static(PUBLIC_DIR, { extensions: ["html"] }));
  app.get("/", (_req, res) => res.redirect("/app/"));

  // Filet anti-abus générique avant toute route /auth/* (60 requêtes/minute/IP) —
  // les limites plus fines par téléphone sont gérées dans les services eux-mêmes.
  app.use("/auth", globalIpRateLimit("auth", env.RATE_LIMIT_GLOBAL_AUTH_PER_IP, env.RATE_LIMIT_GLOBAL_AUTH_WINDOW_SECONDS));
  app.use("/auth", authRouter);

  // Les routes métier exigent déjà un access token (requireAccessToken, monté
  // dans businessRouter) — un filet IP générique reste utile en plus, plus
  // large que celui d'auth car un usage normal de l'app peut légitimement
  // faire plus d'appels (liste des transactions, du planner, etc.).
  app.use("/api", globalIpRateLimit("api", env.RATE_LIMIT_GLOBAL_API_PER_IP, env.RATE_LIMIT_GLOBAL_API_WINDOW_SECONDS));
  app.use("/api", businessRouter);

  // Espace administrateur (tableau de bord en lecture seule). Fermé (404)
  // tant que ADMIN_PASSWORD n'est pas posé sur Render — voir routes/admin.ts.
  app.use("/admin/api", globalIpRateLimit("admin", env.RATE_LIMIT_GLOBAL_AUTH_PER_IP, env.RATE_LIMIT_GLOBAL_AUTH_WINDOW_SECONDS));
  app.use("/admin/api", adminApiRouter);
  app.use("/admin", adminPageRouter);

  app.use((_req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "Not found" } });
  });

  app.use(errorHandler);

  return app;
}
