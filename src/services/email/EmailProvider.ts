/**
 * Abstraction du fournisseur d'e-mails, sur le modèle de SmsProvider (maj42).
 * otpService ne connaît que cette interface ; changer de fournisseur = écrire
 * une nouvelle classe ici et changer EMAIL_PROVIDER, sans toucher au reste.
 */
export interface EmailProvider {
  sendOtp(email: string, code: string, purpose: "registration" | "account_recovery"): Promise<void>;
}
