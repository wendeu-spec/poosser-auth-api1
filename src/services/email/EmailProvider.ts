import type { Locale } from "../../i18n/index.js";

/**
 * Abstraction du fournisseur d'e-mails, sur le modèle de SmsProvider (maj42).
 * otpService ne connaît que cette interface ; changer de fournisseur = écrire
 * une nouvelle classe ici et changer EMAIL_PROVIDER, sans toucher au reste.
 */
export type EmailOtpPurpose =
  | "registration"
  | "account_recovery"
  | "email_verification"
  | "email_change"
  | "phone_change";

export interface EmailProvider {
  // `locale` : langue du destinataire ; français si l'appelant ne la connaît pas.
  sendOtp(email: string, code: string, purpose: EmailOtpPurpose, locale?: Locale): Promise<void>;
  /** PIN oublié (maj43) : e-mail avec le lien « Choisir un nouveau PIN ». */
  sendPinResetLink(email: string, link: string, minutes: number, locale?: Locale): Promise<void>;
  /**
   * Message d'information sans code ni lien (« votre e-mail a changé »).
   * `paragraphs` est du texte simple : le fournisseur l'échappe lui-même.
   */
  sendNotice(email: string, subject: string, paragraphs: string[]): Promise<void>;
}
