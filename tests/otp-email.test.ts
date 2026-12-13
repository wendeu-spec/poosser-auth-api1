import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app, resetDb, freshPhone, registerFreshUser, VALID_DEVICE, sentOtps } from "./helpers.js";
import { sentEmails } from "./setup.js";
import { pool } from "../src/db/pool.js";
import { env } from "../src/config/env.js";

// maj42 : le code de vérification part par e-mail quand OTP_CHANNEL=email.
let n = 0;
const freshEmail = () => `testeur.${Date.now()}.${++n}@exemple.com`;

beforeEach(async () => {
  await resetDb();
  sentEmails.clear();
  sentOtps.clear();
  env.OTP_CHANNEL = "email";
});
afterEach(() => {
  env.OTP_CHANNEL = "sms";
});

async function inscrire(phone: string, email: string, formEmail?: string) {
  await request(app).post("/auth/request-otp").send({ phone, purpose: "registration", email }).expect(200);
  const code = sentEmails.get(email.toLowerCase());
  expect(code).toBeTruthy();
  const verify = await request(app)
    .post("/auth/verify-otp")
    .send({ phone, purpose: "registration", code })
    .expect(200);
  return request(app).post("/auth/register").send({
    otpVerificationTicket: verify.body.otpVerificationTicket,
    firstName: "Awa", lastName: "Testeuse", profileTypeCode: "salarie",
    ...(formEmail ? { email: formEmail } : {}),
    pin: "482913", pinConfirmation: "482913", device: VALID_DEVICE(),
  });
}

describe("Code de vérification par e-mail (OTP_CHANNEL=email)", () => {
  it("annonce le canal à l'écran d'inscription", async () => {
    const res = await request(app).get("/auth/otp-channel").expect(200);
    expect(res.body).toEqual({ channel: "email" });
  });

  it("envoie le code à l'adresse saisie, pas par SMS, et crée le compte avec cette adresse", async () => {
    const phone = freshPhone();
    const email = freshEmail();
    const reg = await inscrire(phone, email);
    expect(reg.status).toBe(201);
    expect(reg.body.user.email).toBe(email);
    expect(sentOtps.size).toBe(0);

    // Le numéro n'a pas été prouvé : phone_verified_at reste vide.
    const { rows } = await pool.query(`SELECT phone_verified_at FROM users WHERE phone_e164 = $1`, [phone]);
    expect(rows[0].phone_verified_at).toBeNull();
  });

  it("le code n'est jamais renvoyé dans la réponse", async () => {
    const email = freshEmail();
    const res = await request(app)
      .post("/auth/request-otp")
      .send({ phone: freshPhone(), purpose: "registration", email })
      .expect(200);
    expect(JSON.stringify(res.body)).not.toContain(sentEmails.get(email)!);
  });

  it("refuse une inscription sans adresse e-mail", async () => {
    const res = await request(app).post("/auth/request-otp").send({ phone: freshPhone(), purpose: "registration" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("enregistre l'adresse vérifiée, jamais une autre glissée dans le formulaire final", async () => {
    const email = freshEmail();
    const reg = await inscrire(freshPhone(), email, "autre.adresse@exemple.com");
    expect(reg.status).toBe(201);
    expect(reg.body.user.email).toBe(email);
  });

  it("refuse une adresse déjà utilisée par un autre compte", async () => {
    const email = freshEmail();
    expect((await inscrire(freshPhone(), email)).status).toBe(201);
    await pool.query(`DELETE FROM rate_limit_buckets`);
    const second = await inscrire(freshPhone(), email);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe("EMAIL_ALREADY_REGISTERED");
  });

  it("PIN oublié : le code part à l'e-mail du compte", async () => {
    const phone = freshPhone();
    const email = freshEmail();
    expect((await inscrire(phone, email)).status).toBe(201);
    sentEmails.clear();
    await pool.query(`DELETE FROM rate_limit_buckets`);
    await request(app).post("/auth/forgot-pin").send({ phone }).expect(200);
    expect(sentEmails.get(email)).toBeTruthy();
    expect(sentOtps.has(phone)).toBe(false);
  });

  it("PIN oublié sur un ancien compte sans e-mail : repli sur le SMS", async () => {
    env.OTP_CHANNEL = "sms";
    const { phone } = await registerFreshUser();
    env.OTP_CHANNEL = "email";
    sentOtps.clear();
    await pool.query(`DELETE FROM rate_limit_buckets`);
    await request(app).post("/auth/forgot-pin").send({ phone }).expect(200);
    expect(sentOtps.has(phone)).toBe(true);
    expect(sentEmails.size).toBe(0);
  });

  it("ne permet pas d'inonder une même adresse en changeant de numéro", async () => {
    const email = freshEmail();
    const statuses: number[] = [];
    for (let i = 0; i < env.RATE_LIMIT_OTP_REQUEST_PER_PHONE + 1; i++) {
      const r = await request(app).post("/auth/request-otp").send({ phone: freshPhone(), purpose: "registration", email });
      statuses.push(r.status);
    }
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("Canal SMS (par défaut) inchangé", () => {
  it("n'exige pas d'adresse e-mail et envoie par SMS", async () => {
    env.OTP_CHANNEL = "sms";
    const phone = freshPhone();
    await request(app).post("/auth/request-otp").send({ phone, purpose: "registration" }).expect(200);
    expect(sentOtps.has(phone)).toBe(true);
    expect(sentEmails.size).toBe(0);
  });
});
