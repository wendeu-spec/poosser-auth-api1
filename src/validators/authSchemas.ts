import { z } from "zod";
import { SUPPORTED_CURRENCIES, SUPPORTED_LOCALES } from "../services/userService.js";

const phoneSchema = z.string().min(6).max(20);
const pinSchema = z.string().regex(/^\d{6}$/, "Le PIN doit contenir exactement 6 chiffres");
const otpCodeSchema = z.string().regex(/^\d{4,8}$/);

const deviceSchema = z.object({
  fingerprint: z.string().min(8).max(255),
  name: z.string().min(1).max(120),
  platform: z.enum(["android", "ios", "web", "other"]),
});

export const requestOtpSchema = z.object({
  phone: phoneSchema,
  purpose: z.enum(["registration", "account_recovery"]),
  // Obligatoire à l'inscription quand OTP_CHANNEL=email (vérifié par otpService).
  email: z.string().trim().email().max(255).optional(),
});

export const verifyOtpSchema = z.object({
  phone: phoneSchema,
  purpose: z.enum(["registration", "account_recovery"]),
  code: otpCodeSchema,
});

export const registerSchema = z.object({
  otpVerificationTicket: z.string().min(10),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  displayName: z.string().trim().max(120).optional(),
  email: z.string().trim().email().max(255).optional(),
  profileTypeCode: z.string().min(1).max(40),
  pin: pinSchema,
  pinConfirmation: pinSchema,
  device: deviceSchema,
});

export const loginSchema = z.object({
  phone: phoneSchema,
  pin: pinSchema,
  device: deviceSchema,
  // « Rester connecté sur cet appareil » : le refresh token est alors posé dans
  // un cookie HttpOnly au lieu d'être renvoyé dans le corps (voir lib/refreshCookie.ts).
  rememberMe: z.boolean().optional(),
});

// refreshToken absent du corps = celui du cookie « rester connecté », s'il existe.
export const refreshSchema = z.object({
  refreshToken: z.string().min(10).optional(),
});

export const logoutSchema = z.object({
  refreshToken: z.string().min(10).optional(),
});

export const forgotPinSchema = z.object({
  phone: phoneSchema,
});

export const resetPinSchema = z.object({
  otpVerificationTicket: z.string().min(10),
  newPin: pinSchema,
  newPinConfirmation: pinSchema,
  revokeOtherDevices: z.boolean().optional().default(true),
  device: deviceSchema,
});

// PIN oublié par lien e-mail (maj43). Le jeton est celui de generateOpaqueToken
// (32 octets en base64url = 43 caractères).
const pinResetTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const pinResetLinkCheckSchema = z.object({
  token: pinResetTokenSchema,
});

export const pinResetLinkSchema = z.object({
  token: pinResetTokenSchema,
  newPin: pinSchema,
  newPinConfirmation: pinSchema,
  device: deviceSchema,
});

// Ajout d'une adresse e-mail à un ancien compte (maj44).
export const emailRequestCodeSchema = z.object({
  pin: pinSchema,
  email: z.string().trim().email().max(254),
});

export const emailConfirmSchema = z.object({
  code: z.string().regex(/^\d{4,8}$/),
});

export const changePinSchema = z.object({
  currentPin: pinSchema,
  newPin: pinSchema,
  newPinConfirmation: pinSchema,
});

// Suppression du compte : le PIN de connexion, et le mot SUPPRIMER tapé en
// toutes lettres (vérifié aussi côté serveur, pour qu'aucun appel isolé ne
// puisse effacer un compte par erreur).
export const deleteAccountSchema = z.object({
  pin: pinSchema,
  confirmation: z.literal("SUPPRIMER"),
});

export const transactionPinSchema = z.object({
  currentTransactionPin: pinSchema.optional(),
  newTransactionPin: pinSchema,
  newTransactionPinConfirmation: pinSchema,
});

export const stepUpSchema = z.object({
  transactionPin: pinSchema,
});

// Devise du compte — un seul code à la fois (pas de multi-devises par
// transaction), parmi la liste fermée SUPPORTED_CURRENCIES partagée avec le
// service (elle-même synchronisée avec le CHECK de la migration 027).
//
// Écran « Modifier mon profil » (étape 1) : prénom, nom et type de profil
// s'ajoutent, chacun facultatif, mais au moins un champ doit être envoyé.
// L'e-mail et le téléphone n'y sont PAS : ils servent à se connecter et à
// récupérer le compte, ils auront leur propre parcours (PIN + code).
// `.strict()` : un champ inconnu (phone, email…) est refusé au lieu d'être
// ignoré en silence.
// Âge minimum pour utiliser POOSSER, aussi écrit sur la page de confidentialité
// du site. Doit rester synchronisé avec AGE_MINIMUM côté frontend.
export const MIN_AGE = 16;

// Une vraie date, depuis 1900, donnant au moins MIN_AGE ans (un jour de marge
// pour les fuseaux en avance sur le serveur).
const birthDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return (
      !Number.isNaN(d.getTime()) &&
      d.toISOString().slice(0, 10) === v &&
      v >= "1900-01-01" &&
      Date.UTC(d.getUTCFullYear() + MIN_AGE, d.getUTCMonth(), d.getUTCDate()) <= Date.now() + 24 * 60 * 60 * 1000
    );
  });

// JPEG en base64 ; la taille et le format réels sont vérifiés dans photoService.
export const photoSchema = z.object({ photo: z.string().min(1).max(30_000).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict();

export const updateProfileSchema = z
  .object({
    currency: z.enum(SUPPORTED_CURRENCIES).optional(),
    locale: z.enum(SUPPORTED_LOCALES).optional(),
    firstName: z.string().trim().min(1).max(80).optional(),
    lastName: z.string().trim().min(1).max(80).optional(),
    profileTypeCode: z.string().min(1).max(40).optional(),
    birthDate: birthDateSchema.nullable().optional(),
    payDay: z.number().int().min(1).max(31).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "Au moins un champ à modifier",
  });

// Écran « Modifier mon profil », étape 2 : changer l'e-mail ou le téléphone.
// Le PIN de connexion est exigé à la demande du code.
export const emailChangeRequestSchema = z.object({
  pin: pinSchema,
  newEmail: z.string().trim().email().max(255),
});

export const phoneChangeRequestSchema = z.object({
  pin: pinSchema,
  newPhone: phoneSchema,
});

export const contactChangeConfirmSchema = z.object({
  code: otpCodeSchema,
});
