import { env } from "../../config/env.js";
import { Errors } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import type { Locale } from "../../i18n/index.js";
import type { EmailOtpPurpose, EmailProvider } from "./EmailProvider.js";

/** Textes des e-mails. Le français est la référence ; l'anglais dit la même chose. */
const TEXTES: Record<Locale, {
  otp: Record<EmailOtpPurpose, { intro: string; subject: (code: string) => string }>;
  otpExpire: (minutes: number) => string;
  otpIgnorer: string;
  pinSujet: string;
  pinIntro: string;
  pinOuvrir: string;
  pinBouton: string;
  pinValable: (minutes: number) => string;
  pinCopier: string;
  pinIgnorer: string;
}> = {
  fr: {
    otp: {
      registration: { intro: "Voici votre code pour créer votre compte POOSSER :", subject: (c) => `${c} est votre code POOSSER` },
      email_verification: {
        intro: "Voici votre code pour confirmer votre adresse e-mail sur POOSSER :",
        subject: (c) => `${c} : confirmez votre adresse e-mail POOSSER`,
      },
      email_change: {
        intro: "Voici votre code pour faire de cette adresse la nouvelle adresse e-mail de votre compte POOSSER :",
        subject: (c) => `${c} : confirmez votre nouvelle adresse e-mail POOSSER`,
      },
      phone_change: {
        intro: "Voici votre code pour changer le numéro de téléphone de votre compte POOSSER :",
        subject: (c) => `${c} : changement de numéro POOSSER`,
      },
      account_recovery: {
        intro: "Voici votre code pour récupérer votre compte POOSSER :",
        subject: (c) => `${c} : récupération de votre compte POOSSER`,
      },
    },
    otpExpire: (m) => `Il expire dans ${m} minutes. Ne le partagez avec personne : POOSSER ne vous le demandera jamais.`,
    otpIgnorer: "Si vous n'êtes pas à l'origine de cette demande, ignorez ce message.",
    pinSujet: "Choisissez un nouveau PIN POOSSER",
    pinIntro: "Vous avez demandé à changer votre PIN POOSSER.",
    pinOuvrir: "Ouvrez ce lien pour choisir un nouveau PIN :",
    pinBouton: "Choisir un nouveau PIN",
    pinValable: (m) => `est valable ${m} minutes et ne sert qu'une fois. Ne le transférez à personne.`,
    pinCopier: "Si le bouton ne marche pas, copiez cette adresse dans votre navigateur :",
    pinIgnorer: "Si vous n'êtes pas à l'origine de cette demande, ignorez ce message : votre PIN actuel reste valable.",
  },
  en: {
    otp: {
      registration: { intro: "Here is your code to create your POOSSER account:", subject: (c) => `${c} is your POOSSER code` },
      email_verification: {
        intro: "Here is your code to confirm your email address on POOSSER:",
        subject: (c) => `${c}: confirm your POOSSER email address`,
      },
      email_change: {
        intro: "Here is your code to make this the new email address of your POOSSER account:",
        subject: (c) => `${c}: confirm your new POOSSER email address`,
      },
      phone_change: {
        intro: "Here is your code to change the phone number of your POOSSER account:",
        subject: (c) => `${c}: POOSSER phone number change`,
      },
      account_recovery: {
        intro: "Here is your code to recover your POOSSER account:",
        subject: (c) => `${c}: recover your POOSSER account`,
      },
    },
    otpExpire: (m) => `It expires in ${m} minutes. Do not share it with anyone: POOSSER will never ask you for it.`,
    otpIgnorer: "If you did not ask for this, ignore this message.",
    pinSujet: "Choose a new POOSSER PIN",
    pinIntro: "You asked to change your POOSSER PIN.",
    pinOuvrir: "Open this link to choose a new PIN:",
    pinBouton: "Choose a new PIN",
    pinValable: (m) => `is valid for ${m} minutes and works only once. Do not forward it to anyone.`,
    pinCopier: "If the button does not work, copy this address into your browser:",
    pinIgnorer: "If you did not ask for this, ignore this message: your current PIN still works.",
  },
};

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

  async sendOtp(email: string, code: string, purpose: EmailOtpPurpose, locale: Locale = "fr"): Promise<void> {
    const minutes = Math.max(1, Math.round(env.OTP_TTL_SECONDS / 60));
    const textes = TEXTES[locale];
    const { intro } = textes.otp[purpose];
    const subject = textes.otp[purpose].subject(code);
    const expire = textes.otpExpire(minutes);
    const textContent = `${intro}\n\n${code}\n\n${expire}\n\n${textes.otpIgnorer}`;
    const htmlContent =
      `<div style="font-family:Arial,sans-serif;font-size:16px;color:#1d2b24;max-width:480px">` +
      `<p>${intro}</p>` +
      `<p style="font-size:32px;font-weight:bold;letter-spacing:6px;margin:24px 0">${code}</p>` +
      `<p>${expire}</p>` +
      `<p style="color:#667">${textes.otpIgnorer}</p></div>`;

    await this.send(email, subject, textContent, htmlContent);
    logger.info({ purpose }, "[BrevoEmailProvider] e-mail accepté par Brevo");
  }

  /**
   * PIN oublié (maj43). Le lien n'est JAMAIS journalisé : il vaut, pendant sa
   * durée de validité, autant que le PIN lui-même.
   */
  async sendPinResetLink(email: string, link: string, minutes: number, locale: Locale = "fr"): Promise<void> {
    const textes = TEXTES[locale];
    const subject = textes.pinSujet;
    const valable = textes.pinValable(minutes);
    const textContent =
      `${textes.pinIntro}\n\n${textes.pinOuvrir}\n${link}\n\n` +
      `${locale === "en" ? "It" : "Il"} ${valable}\n\n${textes.pinIgnorer}`;
    const htmlContent =
      `<div style="font-family:Arial,sans-serif;font-size:16px;color:#1d2b24;max-width:480px">` +
      `<p>${textes.pinIntro}</p>` +
      `<p style="margin:28px 0"><a href="${escapeHtml(link)}" style="background:#2f7be0;color:#ffffff;` +
      `text-decoration:none;padding:14px 22px;border-radius:8px;font-weight:bold;display:inline-block">` +
      `${textes.pinBouton}</a></p>` +
      `<p>${locale === "en" ? "This link" : "Ce lien"} ${valable}</p>` +
      `<p style="color:#667;font-size:13px">${textes.pinCopier}<br>` +
      `<span style="word-break:break-all">${escapeHtml(link)}</span></p>` +
      `<p style="color:#667">${textes.pinIgnorer}</p></div>`;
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
