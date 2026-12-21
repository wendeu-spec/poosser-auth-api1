import { env } from "../../config/env.js";
import { Errors } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import type { EmailOtpPurpose, EmailProvider } from "./EmailProvider.js";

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

  async sendOtp(email: string, code: string, purpose: EmailOtpPurpose): Promise<void> {
    const minutes = Math.max(1, Math.round(env.OTP_TTL_SECONDS / 60));
    const texts: Record<EmailOtpPurpose, [string, string]> = {
      registration: ["Voici votre code pour créer votre compte POOSSER :", `${code} est votre code POOSSER`],
      email_verification: [
        "Voici votre code pour confirmer votre adresse e-mail sur POOSSER :",
        `${code} : confirmez votre adresse e-mail POOSSER`,
      ],
      email_change: [
        "Voici votre code pour faire de cette adresse la nouvelle adresse e-mail de votre compte POOSSER :",
        `${code} : confirmez votre nouvelle adresse e-mail POOSSER`,
      ],
      phone_change: [
        "Voici votre code pour changer le numéro de téléphone de votre compte POOSSER :",
        `${code} : changement de numéro POOSSER`,
      ],
      account_recovery: [
        "Voici votre code pour récupérer votre compte POOSSER :",
        `${code} : récupération de votre compte POOSSER`,
      ],
    };
    const [intro, subject] = texts[purpose];
    const textContent =
      `${intro}\n\n${code}\n\nIl expire dans ${minutes} minutes. Ne le partagez avec personne : ` +
      `POOSSER ne vous le demandera jamais.\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez ce message.`;
    const htmlContent =
      `<div style="font-family:Arial,sans-serif;font-size:16px;color:#1d2b24;max-width:480px">` +
      `<p>${intro}</p>` +
      `<p style="font-size:32px;font-weight:bold;letter-spacing:6px;margin:24px 0">${code}</p>` +
      `<p>Il expire dans ${minutes} minutes. Ne le partagez avec personne : POOSSER ne vous le demandera jamais.</p>` +
      `<p style="color:#667">Si vous n'êtes pas à l'origine de cette demande, ignorez ce message.</p></div>`;

    await this.send(email, subject, textContent, htmlContent);
    logger.info({ purpose }, "[BrevoEmailProvider] e-mail accepté par Brevo");
  }

  /**
   * PIN oublié (maj43). Le lien n'est JAMAIS journalisé : il vaut, pendant sa
   * durée de validité, autant que le PIN lui-même.
   */
  async sendPinResetLink(email: string, link: string, minutes: number): Promise<void> {
    const subject = "Choisissez un nouveau PIN POOSSER";
    const textContent =
      `Vous avez demandé à changer votre PIN POOSSER.\n\n` +
      `Ouvrez ce lien pour choisir un nouveau PIN :\n${link}\n\n` +
      `Il est valable ${minutes} minutes et ne sert qu'une fois. Ne le transférez à personne.\n\n` +
      `Si vous n'êtes pas à l'origine de cette demande, ignorez ce message : votre PIN actuel reste valable.`;
    const htmlContent =
      `<div style="font-family:Arial,sans-serif;font-size:16px;color:#1d2b24;max-width:480px">` +
      `<p>Vous avez demandé à changer votre PIN POOSSER.</p>` +
      `<p style="margin:28px 0"><a href="${escapeHtml(link)}" style="background:#2f7be0;color:#ffffff;` +
      `text-decoration:none;padding:14px 22px;border-radius:8px;font-weight:bold;display:inline-block">` +
      `Choisir un nouveau PIN</a></p>` +
      `<p>Ce lien est valable ${minutes} minutes et ne sert qu'une fois. Ne le transférez à personne.</p>` +
      `<p style="color:#667;font-size:13px">Si le bouton ne marche pas, copiez cette adresse dans votre navigateur :<br>` +
      `<span style="word-break:break-all">${escapeHtml(link)}</span></p>` +
      `<p style="color:#667">Si vous n'êtes pas à l'origine de cette demande, ignorez ce message : votre PIN actuel reste valable.</p></div>`;
    await this.send(email, subject, textContent, htmlContent);
    logger.info("[BrevoEmailProvider] e-mail de nouveau PIN accepté par Brevo");
  }

  async sendNotice(email: string, subject: string, paragraphs: string[]): Promise<void> {
    const textContent = paragraphs.join("\n\n");
    const htmlContent =
      `<div style="font-family:Arial,sans-serif;font-size:16px;color:#1d2b24;max-width:480px">` +
      paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("") +
      `</div>`;
    await this.send(email, subject, textContent, htmlContent);
    logger.info("[BrevoEmailProvider] e-mail d'information accepté par Brevo");
  }

  private async send(email: string, subject: string, textContent: string, htmlContent: string): Promise<void> {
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

  }
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
