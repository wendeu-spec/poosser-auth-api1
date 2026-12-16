import { logger } from "../../lib/logger.js";
import type { EmailProvider } from "./EmailProvider.js";

/**
 * Fournisseur de développement : n'envoie AUCUN e-mail réel. Le code n'apparaît
 * que dans les journaux du serveur (jamais dans la réponse HTTP), exactement
 * comme ConsoleSmsProvider. Le reste du parcours (hachage, expiration, limites)
 * est identique à un envoi réel.
 */
export class ConsoleEmailProvider implements EmailProvider {
  async sendOtp(email: string, code: string, purpose: "registration" | "account_recovery" | "email_verification"): Promise<void> {
    logger.warn(
      { email, purpose, otpDevOnly: code },
      "[ConsoleEmailProvider] EMAIL_PROVIDER=console — aucun e-mail réel envoyé, code affiché ici uniquement pour le développement",
    );
  }

  async sendPinResetLink(email: string, link: string, minutes: number): Promise<void> {
    logger.warn(
      { email, minutes, linkDevOnly: link },
      "[ConsoleEmailProvider] EMAIL_PROVIDER=console — aucun e-mail réel envoyé, lien de nouveau PIN affiché ici uniquement pour le développement",
    );
  }
}
