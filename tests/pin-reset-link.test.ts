import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app, resetDb, registerFreshUser, freshPhone, freshFingerprint, sentPinResetLinks } from "./helpers.js";
import { pool } from "../src/db/pool.js";
import { env } from "../src/config/env.js";
import { buildPinResetLink } from "../src/services/pinResetLinkService.js";

// maj43 : PIN oublié par lien e-mail.
beforeEach(resetDb);

let n = 0;
async function userWithEmail() {
  const user = await registerFreshUser();
  const email = `oubli.${Date.now()}.${++n}@exemple.com`;
  const { rowCount } = await pool.query(
    `UPDATE user_profiles SET email = $2 WHERE user_id = (SELECT id FROM users WHERE phone_e164 = $1)`,
    [user.phone, email],
  );
  expect(rowCount).toBe(1);
  return { ...user, email };
}

function askLink(phone: string) {
  return request(app).post("/auth/forgot-pin-link").send({ phone });
}

function tokenOf(link: string | undefined): string {
  expect(link).toBeTruthy();
  const m = /#nouveau-pin=([A-Za-z0-9_-]{43})$/.exec(link!);
  expect(m).not.toBeNull();
  return m![1]!;
}

function resetWith(token: string, pin = "918273") {
  return request(app)
    .post("/auth/pin-reset-link")
    .send({
      token,
      newPin: pin,
      newPinConfirmation: pin,
      device: { fingerprint: freshFingerprint("lien"), name: "Téléphone neuf", platform: "web" },
    });
}

describe("PIN oublié par lien e-mail", () => {
  it("envoie un lien vers l'application, à l'adresse du compte", async () => {
    const { phone, email } = await userWithEmail();
    const res = await askLink(phone);
    expect(res.status).toBe(202);
    expect(res.body.expiresInSeconds).toBe(1800);
    const link = sentPinResetLinks.get(email);
    expect(link!.startsWith(`${env.APP_PUBLIC_URL}/app/#nouveau-pin=`)).toBe(true);
    // Seule l'empreinte du jeton est en base, jamais le jeton lui-même.
    const token = tokenOf(link);
    const { rows } = await pool.query(`SELECT token_hash FROM pin_reset_links`);
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).not.toContain(token);
  });

  it("répond exactement pareil pour un numéro inconnu ou un compte sans e-mail, sans rien envoyer", async () => {
    const { phone: withEmail } = await userWithEmail();
    const { phone: noEmail } = await registerFreshUser();
    const known = await askLink(withEmail);
    const unknown = await askLink(freshPhone());
    const withoutEmail = await askLink(noEmail);
    expect(unknown.status).toBe(known.status);
    expect(withoutEmail.status).toBe(known.status);
    expect(unknown.body).toEqual(known.body);
    expect(withoutEmail.body).toEqual(known.body);
    expect(sentPinResetLinks.size).toBe(1);
  });

  it("change le PIN, ferme toutes les anciennes connexions et connecte sur le nouvel appareil", async () => {
    const { phone, pin: oldPin, email, body } = await userWithEmail();
    await askLink(phone);
    const token = tokenOf(sentPinResetLinks.get(email));

    expect((await request(app).post("/auth/pin-reset-link/check").send({ token })).body).toEqual({ valid: true });

    const res = await resetWith(token);
    expect(res.status).toBe(200);
    expect(res.body.accessToken).toEqual(expect.any(String));
    expect(res.body.user.phone).toBe(phone);

    // Ancienne session fermée.
    await request(app).post("/auth/refresh").send({ refreshToken: body.refreshToken }).expect(401);
    // Ancien PIN refusé, nouveau accepté.
    const dev = { fingerprint: freshFingerprint(), name: "Autre", platform: "web" };
    await request(app).post("/auth/login").send({ phone, pin: oldPin, device: dev }).expect(401);
    await request(app).post("/auth/login").send({ phone, pin: "918273", device: dev }).expect(200);
  });

  it("le lien ne sert qu'une fois", async () => {
    const { phone, email } = await userWithEmail();
    await askLink(phone);
    const token = tokenOf(sentPinResetLinks.get(email));
    await resetWith(token).expect(200);
    const again = await resetWith(token, "736251");
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe("PIN_RESET_LINK_INVALID");
    expect((await request(app).post("/auth/pin-reset-link/check").send({ token })).body).toEqual({ valid: false });
  });

  it("un lien expiré est refusé", async () => {
    const { phone, email } = await userWithEmail();
    await askLink(phone);
    const token = tokenOf(sentPinResetLinks.get(email));
    await pool.query(`UPDATE pin_reset_links SET expires_at = now() - interval '1 second'`);
    const res = await resetWith(token);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("PIN_RESET_LINK_INVALID");
  });

  it("un nouveau lien annule le précédent", async () => {
    const { phone, email } = await userWithEmail();
    await askLink(phone);
    const first = tokenOf(sentPinResetLinks.get(email));
    await pool.query(`DELETE FROM rate_limit_buckets`); // passer le délai entre deux demandes
    await askLink(phone);
    const second = tokenOf(sentPinResetLinks.get(email));
    expect(second).not.toBe(first);
    expect((await resetWith(first)).status).toBe(400);
    expect((await resetWith(second)).status).toBe(200);
  });

  it("un PIN trop simple est refusé sans gâcher le lien", async () => {
    const { phone, email } = await userWithEmail();
    await askLink(phone);
    const token = tokenOf(sentPinResetLinks.get(email));
    const weak = await resetWith(token, "123456");
    expect(weak.status).toBe(400);
    expect(weak.body.error.code).toBe("PIN_TOO_WEAK");
    await resetWith(token).expect(200);
  });

  it("un compte suspendu ne reçoit pas de lien", async () => {
    const { phone } = await userWithEmail();
    await pool.query(`UPDATE users SET status = 'suspended' WHERE phone_e164 = $1`, [phone]);
    await askLink(phone).expect(202);
    expect(sentPinResetLinks.size).toBe(0);
  });

  it("limite les demandes répétées pour un même numéro", async () => {
    const { phone } = await userWithEmail();
    await askLink(phone).expect(202);
    const second = await askLink(phone);
    expect(second.status).toBe(429);
  });

  it("le lien utilise l'adresse configurée, jamais l'en-tête Host de la requête", async () => {
    const { phone, email } = await userWithEmail();
    await request(app).post("/auth/forgot-pin-link").set("Host", "pirate.example").send({ phone }).expect(202);
    expect(sentPinResetLinks.get(email)!.startsWith(env.APP_PUBLIC_URL)).toBe(true);
    expect(buildPinResetLink("x")).toBe(`${env.APP_PUBLIC_URL}/app/#nouveau-pin=x`);
  });
});
