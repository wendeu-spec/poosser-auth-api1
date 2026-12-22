import type { NextFunction, Request, Response } from "express";
import { AppError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { recordServerError } from "../lib/healthMonitor.js";
import { resolveLocale, t } from "../i18n/index.js";

/**
 * Gestionnaire d'erreurs central. Toute erreur applicative (AppError) est
 * traduite en réponse JSON propre avec un message localisé et jamais de détail
 * interne. Toute erreur NON prévue (bug, exception inattendue) devient un
 * 500 générique côté client, mais est journalisée en entier côté serveur pour
 * investigation — jamais renvoyée telle quelle au client.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  const locale = resolveLocale(req);

  if (err instanceof AppError) {
    if (err.statusCode >= 500) {
      logger.error({ err, path: req.path }, "Erreur applicative serveur");
      recordServerError(err.code, req.method, req.path);
    }
    return res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: t(locale, err.code),
        ...(err.details ? { details: err.details } : {}),
      },
    });
  }

  // Requête mal formée (JSON illisible ou trop gros, identifiant qui n'en est
  // pas un) : l'erreur vient de l'appelant, pas du serveur.
  const { status, expose, code } = err as { status?: number; expose?: boolean; code?: string };
  const badRequest = expose && status && status >= 400 && status < 500 ? status : code === "22P02" ? 400 : null;
  if (badRequest) {
    logger.warn({ err, path: req.path }, "Requête mal formée");
    return res.status(badRequest).json({ error: { code: "VALIDATION_ERROR", message: t(locale, "VALIDATION_ERROR") } });
  }

  logger.error({ err, path: req.path }, "Erreur non gérée");
  recordServerError("INTERNAL_ERROR", req.method, req.path);
  return res.status(500).json({
    error: { code: "INTERNAL_ERROR", message: t(locale, "INTERNAL_ERROR") },
  });
}
