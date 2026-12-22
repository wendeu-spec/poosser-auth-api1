import pino from "pino";
import { env } from "../config/env.js";

export const REDACTED_PATHS = [
  "pin",
  "*.pin",
  "newPin",
  "*.newPin",
  "currentPin",
  "*.currentPin",
  "pinConfirmation",
  "*.pinConfirmation",
  "transactionPin",
  "*.transactionPin",
  "newTransactionPin",
  "*.newTransactionPin",
  "currentTransactionPin",
  "*.currentTransactionPin",
  "code",
  "*.code",
  "otp",
  "*.otp",
  "password",
  "*.password",
  "accessToken",
  "*.accessToken",
  "refreshToken",
  "*.refreshToken",
  "otpVerificationTicket",
  "*.otpVerificationTicket",
  "stepUpToken",
  "*.stepUpToken",
  "req.headers.authorization",
  // Clé « Rester connecté » : reçue dans Cookie, renvoyée dans Set-Cookie.
  "req.headers.cookie",
  'res.headers["set-cookie"]',
  'req.headers["x-step-up-token"]',
];

/**
 * Logger central. La liste `redact` est une seconde ligne de défense : même si
 * un développeur passe accidentellement un objet contenant `pin`/`otp`/`token`
 * à `logger.info(...)`, pino remplace la valeur par "[Redacted]" plutôt que de
 * l'écrire en clair. La vraie règle reste néanmoins de ne JAMAIS construire un
 * objet de log contenant ces champs — voir docs/SECURITY_REPORT.md.
 */
export const logger = pino({
  level: env.NODE_ENV === "test" ? "silent" : env.NODE_ENV === "production" ? "info" : "debug",
  redact: {
    paths: REDACTED_PATHS,
    censor: "[Redacted]",
  },
});
