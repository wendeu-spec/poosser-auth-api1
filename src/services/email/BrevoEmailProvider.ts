import { env } from "../../config/env.js";
import { Errors } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import type { EmailProvider } from "./EmailProvider.js";

/**
 * Envoi réel par l'API transactionnelle de Brevo (maj42) :
 * POST {BREVO_BASE_URL}/v3/smtp/email, clé dans l'en-tête « api-key ».
 * Brevo répond 201 avec un messageId quand il prend le message en charge ;
 * tout le reste est un échec franc (pas de « code envoyé » mensonger).
 *
 * Le code n'est JAMAIS journalisé : seuls le statut et le motif de Brevo le sont.
 */
export class BrevoEmailProvider implements EmailProvider {
  constructor() {
    if (!env.BREVO_API_KEY) {
      throw new Error(
        "EMAIL_PROVIDER=brevo mais BREVO_API_KEY est vide. Renseignez la clé sur Render " +
          "ou repassez EMAIL_PROVIDER=console.",
      );
    }
  }

  async sendOtp(email: string, code: string, purpose: "registration" | "account_recovery"): Promise<void> {
    const minutes = Math.max(1, Math.round(env.OTP_TTL_SECONDS / 60));
    const intro =
      purpose === "registration"
        ? "Voici votre code pour créer votre compte POOSSER :"
        : "Voici votre code pour récupérer votre compte POOSSER :";
    const subject = purpose === "registration" ? `${code} est votre code POOSSER` : `${code} : récupération de votre compte POOSSER`;
    const textContent =
      `${intro}\n\n${code}\n\nIl expire dans ${minutes} minutes. Ne le partagez avec personne : ` +
      `POOSSER ne vous le demandera jamais.\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez ce message.`;
    const htmlContent =
      `<div style="font-family:Arial,sans-serif;font-size:16px;color:#1d2b24;max-width:480px">` +
      `<p>${intro}</p>` +
      `<p style="font-size:32px;font-weight:bold;letter-spacing:6px;margin:24px 0">${code}</p>` +
      `<p>Il expire dans ${minutes} minutes. Ne le partagez avec personne : POOSSER ne vous le demandera jamais.</p>` +
      `<p style="color:#667">Si vous n'êtes pas à l'origine de cette demande, ignorez ce message.</p></div>`;

    let response: Response;
    try {
      response = await fetch(`${env.BREVO_BASE_URL}/v3/smtp/email`, {
        method: "POST",
        headers: {
          "api-key": env.BREVO_API_KEY,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          sender: { name: env.EMAIL_FROM_NAME, email: env.EMAIL_FROM_ADDRESS },
          to: [{ email }],
          subject,
          textContent,
          htmlContent,
        }),
        signal: AbortSignal.timeout(env.BREVO_TIMEOUT_MS),
      });
    } catch (err) {
      logger.error({ raison: (err as Error).name || "network_error" }, "[BrevoEmailProvider] Brevo n'a pas répondu");
      throw Errors.emailSendFailed();
    }

    if (response.status !== 201) {
      // Le corps d'erreur de Brevo ({ code, message }) ne contient pas le code
      // OTP : on peut le journaliser pour le diagnostic (clé refusée, expéditeur
      // non validé, compte suspendu...).
      let detail: unknown = null;
      try {
        detail = await response.json();
      } catch {
        /* corps illisible : le statut suffit */
      }
      logger.error({ status: response.status, detail }, "[BrevoEmailProvider] envoi refusé par Brevo");
      throw Errors.emailSendFailed();
    }

    logger.info({ purpose }, "[BrevoEmailProvider] e-mail accepté par Brevo");
  }
}
