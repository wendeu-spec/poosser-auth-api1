import { env } from "../config/env.js";
import { Router, type Request } from "express";
import { normalizePhone } from "../lib/phone.js";
import { Errors } from "../lib/errors.js";
import { requireAccessToken, requireStepUp } from "../middleware/auth.js";
import { validateBody } from "../middleware/validate.js";
import { resolveLocale, t } from "../i18n/index.js";
import {
  requestOtpSchema,
  verifyOtpSchema,
  registerSchema,
  loginSchema,
  refreshSchema,
  logoutSchema,
  forgotPinSchema,
  resetPinSchema,
  photoSchema,
  pinResetLinkCheckSchema,
  pinResetLinkSchema,
  emailRequestCodeSchema,
  emailConfirmSchema,
  emailChangeRequestSchema,
  phoneChangeRequestSchema,
  contactChangeConfirmSchema,
  changePinSchema,
  transactionPinSchema,
  stepUpSchema,
  updateProfileSchema,
  deleteAccountSchema,
} from "../validators/authSchemas.js";

import { requestOtp, verifyOtp, consumeOtpTicket } from "../services/otpService.js";
import { registerUser, findUserByPhone, findUserById, getPublicUser, updateUserProfile } from "../services/userService.js";
import { getPhoto, setPhoto, deletePhoto } from "../services/photoService.js";
import { requestEmailCode, confirmEmailCode } from "../services/emailVerificationService.js";
import {
  requestEmailChange,
  confirmEmailChange,
  requestPhoneChange,
  confirmPhoneChange,
} from "../services/contactChangeService.js";
import { requestPinResetLink, isPinResetLinkValid, consumePinResetLink } from "../services/pinResetLinkService.js";
import { assertPinStrength, verifyLoginPin, setLoginPin, setTransactionPin, verifyTransactionPin } from "../services/pinService.js";
import { upsertDevice, listDevices, getDeviceForUser, revokeDevice, revokeOtherDevices, revokeAllDevices } from "../services/deviceService.js";
import { createSession, rotateSession, revokeSessionByRefreshToken, revokeAllSessions, revokeOtherSessions } from "../services/sessionService.js";
import { deleteUserAccount } from "../services/accountDeletionService.js";
import { assessLoginRisk } from "../services/riskService.js";
import { logSecurityEvent, listSecurityEvents } from "../services/securityEventService.js";
import { signStepUpToken } from "../lib/jwt.js";
import { pool, withTransaction } from "../db/pool.js";
import { readRefreshCookie, setRefreshCookie, clearRefreshCookie } from "../lib/refreshCookie.js";

export const authRouter = Router();

function clientIp(req: Request): string | null {
  return req.ip ?? null;
}
function clientUserAgent(req: Request): string | null {
  const ua = req.headers["user-agent"];
  return typeof ua === "string" ? ua : null;
}

// ---------------------------------------------------------------------------
// POST /auth/request-otp
// ---------------------------------------------------------------------------
authRouter.post("/request-otp", validateBody(requestOtpSchema), async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (!phone) throw Errors.validation({ field: "phone" });

  const result = await requestOtp(phone, req.body.purpose, clientIp(req), clientUserAgent(req), req.body.email, resolveLocale(req));
  res.json(result);
});

// ---------------------------------------------------------------------------
// GET /auth/otp-channel — par où part le code (« sms » ou « email »), pour que
// l'écran d'inscription sache s'il doit demander l'adresse e-mail.
// ---------------------------------------------------------------------------
authRouter.get("/otp-channel", (_req, res) => {
  res.json({ channel: env.OTP_CHANNEL });
});

// ---------------------------------------------------------------------------
// POST /auth/verify-otp
// ---------------------------------------------------------------------------
authRouter.post("/verify-otp", validateBody(verifyOtpSchema), async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (!phone) throw Errors.validation({ field: "phone" });

  const result = await verifyOtp(phone, req.body.purpose, req.body.code, clientIp(req));
  res.json(result);
});

// ---------------------------------------------------------------------------
// POST /auth/register
// ---------------------------------------------------------------------------
authRouter.post("/register", validateBody(registerSchema), async (req, res) => {
  const body = req.body as import("zod").infer<typeof registerSchema>;

  const claims = await consumeOtpTicket(body.otpVerificationTicket, "registration");

  assertPinStrength(body.pin, body.pinConfirmation);

  const { user, tokens } = await registerUser({
    phoneE164: claims.phone,
    firstName: body.firstName,
    lastName: body.lastName,
    displayName: body.displayName,
    // Code reçu par e-mail : seule l'adresse vérifiée compte, et le numéro,
    // lui, n'a pas été prouvé.
    email: claims.email ?? body.email,
    phoneVerified: !claims.email,
    profileTypeCode: body.profileTypeCode,
    pin: body.pin,
    device: body.device,
    ip: clientIp(req),
  });

  res.status(201).json({ user, ...tokens });
});

// ---------------------------------------------------------------------------
// POST /auth/login
// ---------------------------------------------------------------------------
authRouter.post("/login", validateBody(loginSchema), async (req, res) => {
  const body = req.body as import("zod").infer<typeof loginSchema>;
  const phone = normalizePhone(body.phone);
  const ip = clientIp(req);

  if (!phone) throw Errors.validation({ field: "phone" });

  const user = await findUserByPhone(phone);

  const pinOk = await verifyLoginPin(
    user?.id ?? null,
    user?.pin_hash ?? null,
    body.pin,
    ip,
    { fingerprint: body.device.fingerprint },
  );

  await pool.query(
    `INSERT INTO login_attempts (phone_e164, user_id, device_fingerprint, ip, success, failure_reason)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [phone, user?.id ?? null, body.device.fingerprint, ip, pinOk, pinOk ? null : "invalid_credentials"],
  );

  if (!user || user.status !== "active" || !pinOk) {
    throw Errors.invalidCredentials();
  }

  const { device, isNew: isNewDevice } = await upsertDevice(pool, user.id, body.device, ip);
  const risk = await assessLoginRisk(phone, ip, isNewDevice);

  const tokens = await createSession(pool, user.id, device.id);

  await logSecurityEvent({ userId: user.id, deviceId: device.id, type: "login_success", ip });
  if (isNewDevice) {
    await logSecurityEvent({
      userId: user.id,
      deviceId: device.id,
      type: "new_device",
      severity: "warning",
      ip,
      metadata: { reasons: risk.reasons },
    });
  }
  if (risk.level === "heightened") {
    await logSecurityEvent({
      userId: user.id,
      deviceId: device.id,
      type: "suspicious_attempt",
      severity: "warning",
      ip,
      metadata: { reasons: risk.reasons, recentFailedAttempts: risk.recentFailedAttempts },
    });
  }

  const publicUser = await getPublicUser(user.id);
  if (body.rememberMe) {
    // Le refresh token part dans le cookie HttpOnly et n'apparaît PAS dans la
    // réponse : le code de la page n'y a jamais accès.
    setRefreshCookie(res, tokens.refreshToken);
    const { refreshToken: _inCookie, ...publicTokens } = tokens;
    res.json({ user: publicUser, ...publicTokens, newDevice: isNewDevice, rememberMe: true });
    return;
  }
  res.json({ user: publicUser, ...tokens, newDevice: isNewDevice });
});

// ---------------------------------------------------------------------------
// POST /auth/refresh
// ---------------------------------------------------------------------------
authRouter.post("/refresh", validateBody(refreshSchema), async (req, res) => {
  const fromBody = req.body.refreshToken as string | undefined;
  if (fromBody) {
    res.json(await rotateSession(fromBody, clientIp(req)));
    return;
  }
  // Connexion automatique : refresh token lu dans le cookie « rester connecté ».
  const fromCookie = readRefreshCookie(req);
  if (!fromCookie) throw Errors.refreshInvalid();
  try {
    const tokens = await rotateSession(fromCookie, clientIp(req));
    setRefreshCookie(res, tokens.refreshToken);
    const { refreshToken: _inCookie, ...publicTokens } = tokens;
    res.json(publicTokens);
  } catch (err) {
    // Cookie expiré, révoqué ou rejoué : on l'efface pour ne pas le représenter.
    clearRefreshCookie(res);
    throw err;
  }
});

// ---------------------------------------------------------------------------
// POST /auth/logout   🔒
// ---------------------------------------------------------------------------
authRouter.post("/logout", requireAccessToken, validateBody(logoutSchema), async (req, res) => {
  const refreshToken = (req.body.refreshToken as string | undefined) ?? readRefreshCookie(req);
  if (refreshToken) await revokeSessionByRefreshToken(refreshToken, req.auth!.userId);
  clearRefreshCookie(res);
  await logSecurityEvent({
    userId: req.auth!.userId,
    deviceId: req.auth!.deviceId,
    type: "logout",
    ip: clientIp(req),
  });
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// POST /auth/logout-all   🔒
// ---------------------------------------------------------------------------
authRouter.post("/logout-all", requireAccessToken, async (req, res) => {
  await withTransaction((client) => revokeAllSessions(client, req.auth!.userId));
  clearRefreshCookie(res);
  await logSecurityEvent({ userId: req.auth!.userId, type: "global_logout", ip: clientIp(req) });
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// POST /auth/forgot-pin
// ---------------------------------------------------------------------------
authRouter.post("/forgot-pin", validateBody(forgotPinSchema), async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (!phone) throw Errors.validation({ field: "phone" });

  const result = await requestOtp(phone, "account_recovery", clientIp(req), clientUserAgent(req));
  res.json(result);
});

// ---------------------------------------------------------------------------
// POST /auth/reset-pin
// ---------------------------------------------------------------------------
authRouter.post("/reset-pin", validateBody(resetPinSchema), async (req, res) => {
  const body = req.body as import("zod").infer<typeof resetPinSchema>;
  const ip = clientIp(req);

  const claims = await consumeOtpTicket(body.otpVerificationTicket, "account_recovery");
  assertPinStrength(body.newPin, body.newPinConfirmation);

  const user = await findUserByPhone(claims.phone);
  if (!user) throw Errors.otpTicketInvalid(); // le compte a pu être supprimé entre-temps

  await setLoginPin(user.id, body.newPin);

  // Scénario "téléphone perdu" par défaut : on révoque les appareils eux-mêmes
  // (pas seulement leurs sessions actives), pour qu'un ancien appareil compromis
  // ne réapparaisse pas comme "actif" dans /auth/devices, et qu'il ne puisse pas
  // se reconnecter silencieusement. On le fait AVANT d'enregistrer le nouvel
  // appareil, pour ne jamais annuler la session qu'on est en train de créer.
  if (body.revokeOtherDevices) {
    await withTransaction((client) => revokeAllDevices(client, user.id));
  }

  const { device } = await upsertDevice(pool, user.id, body.device, ip);
  const tokens = await createSession(pool, user.id, device.id);

  await logSecurityEvent({ userId: user.id, deviceId: device.id, type: "account_recovered", severity: "warning", ip });
  await logSecurityEvent({ userId: user.id, deviceId: device.id, type: "login_success", ip, metadata: { via: "account_recovery" } });

  const publicUser = await getPublicUser(user.id);
  res.json({ user: publicUser, ...tokens });
});

// ---------------------------------------------------------------------------
// PIN oublié par lien e-mail (maj43) — voir src/services/pinResetLinkService.ts
//
// POST /auth/forgot-pin-link        { phone }   → toujours 202, même réponse
// POST /auth/pin-reset-link/check   { token }   → { valid }
// POST /auth/pin-reset-link         { token, newPin, newPinConfirmation, device }
//   → nouveau PIN, TOUS les anciens appareils et sessions fermés, connexion
//     sur l'appareil qui a ouvert le lien.
// ---------------------------------------------------------------------------
authRouter.post("/forgot-pin-link", validateBody(forgotPinSchema), async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (!phone) throw Errors.validation({ field: "phone" });
  const result = await requestPinResetLink(phone, clientIp(req));
  res.status(202).json(result);
});

authRouter.post("/pin-reset-link/check", validateBody(pinResetLinkCheckSchema), async (req, res) => {
  res.json({ valid: await isPinResetLinkValid(req.body.token) });
});

authRouter.post("/pin-reset-link", validateBody(pinResetLinkSchema), async (req, res) => {
  const body = req.body as import("zod").infer<typeof pinResetLinkSchema>;
  const ip = clientIp(req);

  // Le PIN est contrôlé AVANT de consommer le lien : un PIN trop simple ne doit
  // pas « brûler » le lien, l'utilisateur en choisit simplement un autre.
  assertPinStrength(body.newPin, body.newPinConfirmation);
  const userId = await consumePinResetLink(body.token);

  await setLoginPin(userId, body.newPin);
  // Toutes les anciennes connexions sont fermées (appareils compris), AVANT
  // d'enregistrer l'appareil courant, pour ne pas annuler la session créée.
  await withTransaction((client) => revokeAllDevices(client, userId));

  const { device } = await upsertDevice(pool, userId, body.device, ip);
  const tokens = await createSession(pool, userId, device.id);

  await logSecurityEvent({ userId, deviceId: device.id, type: "account_recovered", severity: "warning", ip, metadata: { via: "pin_reset_link" } });
  await logSecurityEvent({ userId, deviceId: device.id, type: "login_success", ip, metadata: { via: "pin_reset_link" } });

  const publicUser = await getPublicUser(userId);
  res.json({ user: publicUser, ...tokens });
});

// ---------------------------------------------------------------------------
// Ajout d'une adresse e-mail aux comptes qui n'en ont pas (maj44) 🔒
// POST /auth/email/request-code { email, pin } → code envoyé à cette adresse
// POST /auth/email/confirm      { code }  → adresse enregistrée, { user }
// ---------------------------------------------------------------------------
authRouter.post("/email/request-code", requireAccessToken, validateBody(emailRequestCodeSchema), async (req, res) => {
  await assertLoginPin(req, req.body.pin);
  res.json(await requestEmailCode(req.auth!.userId, req.body.email, resolveLocale(req)));
});

authRouter.post("/email/confirm", requireAccessToken, validateBody(emailConfirmSchema), async (req, res) => {
  const userId = req.auth!.userId;
  await confirmEmailCode(userId, req.body.code);
  await logSecurityEvent({ userId, type: "email_added", ip: clientIp(req), metadata: { via: "user_code" } });
  res.json({ user: await getPublicUser(userId) });
});

// ---------------------------------------------------------------------------
// Changer l'adresse e-mail ou le numéro de téléphone (« Modifier mon profil »,
// étape 2) 🔒. Demande : PIN de connexion (mêmes compteurs et blocage qu'à la
// connexion) + nouvelle valeur → un code part par e-mail. Confirmation : le
// code → le compte est modifié. Voir services/contactChangeService.ts.
// ---------------------------------------------------------------------------
async function assertLoginPin(req: Request, pin: string): Promise<void> {
  const user = await findUserById(req.auth!.userId);
  if (!user) throw Errors.unauthorized();
  const ok = await verifyLoginPin(user.id, user.pin_hash, pin, clientIp(req), { id: req.auth!.deviceId });
  if (!ok) throw Errors.invalidCredentials();
}

authRouter.post("/email/change/request-code", requireAccessToken, validateBody(emailChangeRequestSchema), async (req, res) => {
  await assertLoginPin(req, req.body.pin);
  res.json(await requestEmailChange(req.auth!.userId, req.body.newEmail));
});

authRouter.post("/email/change/confirm", requireAccessToken, validateBody(contactChangeConfirmSchema), async (req, res) => {
  const userId = req.auth!.userId;
  const { oldEmail } = await confirmEmailChange(userId, req.body.code);
  await logSecurityEvent({
    userId,
    deviceId: req.auth!.deviceId,
    type: "email_changed",
    severity: "warning",
    ip: clientIp(req),
    metadata: { hadEmail: oldEmail !== null },
  });
  res.json({ user: await getPublicUser(userId) });
});

authRouter.post("/phone/change/request-code", requireAccessToken, validateBody(phoneChangeRequestSchema), async (req, res) => {
  const newPhone = normalizePhone(req.body.newPhone);
  if (!newPhone) throw Errors.validation({ field: "newPhone" });
  await assertLoginPin(req, req.body.pin);
  res.json(await requestPhoneChange(req.auth!.userId, newPhone));
});

authRouter.post("/phone/change/confirm", requireAccessToken, validateBody(contactChangeConfirmSchema), async (req, res) => {
  const userId = req.auth!.userId;
  await confirmPhoneChange(userId, req.body.code);
  await logSecurityEvent({ userId, deviceId: req.auth!.deviceId, type: "phone_changed", severity: "warning", ip: clientIp(req) });
  res.json({ user: await getPublicUser(userId) });
});

// ---------------------------------------------------------------------------
// POST /auth/change-pin   🔒
// ---------------------------------------------------------------------------
authRouter.post("/change-pin", requireAccessToken, validateBody(changePinSchema), async (req, res) => {
  const body = req.body as import("zod").infer<typeof changePinSchema>;
  const ip = clientIp(req);

  const userId = req.auth!.userId;
  await assertLoginPin(req, body.currentPin);

  assertPinStrength(body.newPin, body.newPinConfirmation);
  await setLoginPin(userId, body.newPin);
  // Changer son PIN ferme toutes les autres connexions : c'est le geste
  // conseillé quand on soupçonne un accès étranger.
  await revokeOtherSessions(userId, req.auth!.sessionId);
  await logSecurityEvent({ userId, type: "pin_changed", ip });

  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// POST /auth/delete-account   🔒
// Supprime définitivement le compte connecté et toutes ses données. Exige le
// PIN de connexion (mêmes compteurs d'essais et même blocage qu'à la
// connexion) et le mot SUPPRIMER. Ferme aussi le cookie « rester connecté ».
// ---------------------------------------------------------------------------
authRouter.post("/delete-account", requireAccessToken, validateBody(deleteAccountSchema), async (req, res) => {
  await assertLoginPin(req, req.body.pin);
  await deleteUserAccount(req.auth!.userId);
  clearRefreshCookie(res);
  res.json({ deleted: true });
});

// ---------------------------------------------------------------------------
// GET /auth/me   🔒
// ---------------------------------------------------------------------------
authRouter.get("/me", requireAccessToken, async (req, res) => {
  const user = await getPublicUser(req.auth!.userId);
  if (!user) throw Errors.unauthorized();
  res.json(user);
});

// ---------------------------------------------------------------------------
// PATCH /auth/me   🔒
// Change la devise, la langue et/ou le prénom, le nom, le type de profil (écran
// « Modifier mon profil »). Jamais l'e-mail ni le téléphone : le schéma
// strict les refuse. Réponse
// enveloppée `{ user }` comme /auth/login et /auth/register (contrairement à
// GET /me qui renvoie l'objet nu), pour que le frontend réutilise le même
// `data.user` partout après une mutation réussie.
// ---------------------------------------------------------------------------
authRouter.patch("/me", requireAccessToken, validateBody(updateProfileSchema), async (req, res) => {
  const user = await updateUserProfile(req.auth!.userId, req.body);
  if (!user) throw Errors.unauthorized();
  res.json({ user });
});

// ---------------------------------------------------------------------------
// GET / PUT / DELETE /auth/me/photo   🔒 — toujours celle du compte connecté
// ---------------------------------------------------------------------------
authRouter.get("/me/photo", requireAccessToken, async (req, res) => {
  res.json({ photo: await getPhoto(req.auth!.userId) });
});

authRouter.put("/me/photo", requireAccessToken, validateBody(photoSchema), async (req, res) => {
  await setPhoto(req.auth!.userId, req.body.photo);
  res.json({ success: true });
});

authRouter.delete("/me/photo", requireAccessToken, async (req, res) => {
  await deletePhoto(req.auth!.userId);
  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// GET /auth/devices   🔒
// ---------------------------------------------------------------------------
authRouter.get("/devices", requireAccessToken, async (req, res) => {
  const devices = await listDevices(req.auth!.userId);
  res.json({
    devices: devices.map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      isPrimary: d.is_primary,
      isCurrent: d.id === req.auth!.deviceId,
      status: d.status,
      lastSeenAt: d.last_seen_at,
      createdAt: d.created_at,
    })),
  });
});

// ---------------------------------------------------------------------------
// DELETE /auth/devices/:id   🔒
// ---------------------------------------------------------------------------
authRouter.delete("/devices/:id", requireAccessToken, async (req, res) => {
  const deviceId = req.params.id;
  if (typeof deviceId !== "string") throw Errors.validation({ field: "id" });

  const device = await getDeviceForUser(req.auth!.userId, deviceId);
  if (!device) throw Errors.deviceNotFound();

  await withTransaction((client) => revokeDevice(client, device.id));
  await logSecurityEvent({
    userId: req.auth!.userId,
    deviceId: device.id,
    type: "device_revoked",
    ip: clientIp(req),
  });

  res.status(204).end();
});

// ---------------------------------------------------------------------------
// POST /auth/devices/revoke-others   🔒
// ---------------------------------------------------------------------------
authRouter.post("/devices/revoke-others", requireAccessToken, async (req, res) => {
  const revokedCount = await withTransaction((client) =>
    revokeOtherDevices(client, req.auth!.userId, req.auth!.deviceId),
  );
  await logSecurityEvent({
    userId: req.auth!.userId,
    deviceId: req.auth!.deviceId,
    type: "device_revoked",
    ip: clientIp(req),
    metadata: { revokedCount, scope: "others" },
  });
  res.json({ revokedCount });
});

// ---------------------------------------------------------------------------
// GET /auth/security-events   🔒
// ---------------------------------------------------------------------------
authRouter.get("/security-events", requireAccessToken, async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 20, 100);
  const before = typeof req.query.before === "string" ? req.query.before : undefined;

  const events = await listSecurityEvents(req.auth!.userId, limit, before);
  res.json({
    events: events.map((e) => ({
      id: e.id,
      type: e.event_type,
      severity: e.severity,
      deviceName: e.device_name,
      createdAt: e.created_at,
    })),
  });
});

// ---------------------------------------------------------------------------
// POST /auth/transaction-pin   🔒
// ---------------------------------------------------------------------------
authRouter.post("/transaction-pin", requireAccessToken, validateBody(transactionPinSchema), async (req, res) => {
  const body = req.body as import("zod").infer<typeof transactionPinSchema>;
  const ip = clientIp(req);

  const { getTransactionCredentials } = await import("../services/pinService.js");
  const existing = await getTransactionCredentials(req.auth!.userId);

  if (existing) {
    if (!body.currentTransactionPin) throw Errors.validation({ field: "currentTransactionPin" });
    const ok = await verifyTransactionPin(req.auth!.userId, body.currentTransactionPin, ip);
    if (!ok) throw Errors.invalidCredentials();
  }

  assertPinStrength(body.newTransactionPin, body.newTransactionPinConfirmation);
  await setTransactionPin(req.auth!.userId, body.newTransactionPin);

  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// POST /auth/step-up   🔒
// ---------------------------------------------------------------------------
authRouter.post("/step-up", requireAccessToken, validateBody(stepUpSchema), async (req, res) => {
  const ip = clientIp(req);
  const ok = await verifyTransactionPin(req.auth!.userId, req.body.transactionPin, ip);
  if (!ok) throw Errors.invalidCredentials();

  const amr = ["transaction_pin"];
  const stepUpToken = signStepUpToken({ sub: req.auth!.userId, deviceId: req.auth!.deviceId, amr });

  res.json({ stepUpToken, expiresIn: 300, amr });
});

// Exemple d'usage de requireStepUp, exposé pour la Phase 3 des futures
// fonctionnalités financières — non routé publiquement, juste pour référence :
// authRouter.post('/wallet/transfer', requireAccessToken, requireStepUp(['transaction_pin']), ...)
void requireStepUp; // évite un import inutilisé tant qu'aucun endpoint ne l'exploite encore
