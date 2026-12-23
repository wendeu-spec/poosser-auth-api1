import { logger } from "../../lib/logger.js";
import type { Locale } from "../../i18n/index.js";
import type { EmailOtpPurpose, EmailProvider } from "./EmailProvider.js";

/**
 * Fournisseur de développement : n'envoie AUCUN e-mail réel. Le code n'apparaît
 * que dans les journaux du serveur (jamais dans la réponse HTTP), exactement
 * comme ConsoleSmsProvider. Le reste du parcours (hachage, expiration, limites)
 * est identique à un envoi réel.
 */
export class ConsoleEmailProvider implements EmailProvider {
  async sendOtp(email: string, code: string, purpose: EmailOtpPurpose, locale: Locale = "fr"): Promise<void> {
    logger.warn(
      { email, purpose, locale, otpDevOnly: code },
      "[ConsoleEmailProvider] EMAIL_PROVIDER=console — aucun e-mail réel envoyé, code affiché ici uniquement pour le développement",
    );
  }

  async sendNotice(email: string, subject: string, paragraphs: string[]): Promise<void> {
    logger.warn(
      { email, subject, noticeDevOnly: paragraphs },
      "[ConsoleEmailProvider] EMAIL_PROVIDER=console — e-mail d'information non envoyé, affiché ici",
    );
  }

  async sendPinResetLink(email: string, link: string, minutes: number, locale: Locale = "fr"): Promise<void> {
    logger.warn(
      { email, minutes, locale, linkDevOnly: link },
      "[ConsoleEmailProvider] EMAIL_PROVIDER=console — aucun e-mail réel envoyé, lien de nouveau PIN affiché ici uniquement pour le développement",
    );
  }
}
