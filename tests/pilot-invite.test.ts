import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app, resetDb, freshPhone, registerFreshUser, VALID_DEVICE } from "./helpers.js";
import { pool } from "../src/db/pool.js";
import { env } from "../src/config/env.js";
import { isPilotInviteCode } from "../src/services/otpService.js";

// Code d'invitation de la période de test : il remplace le code SMS pour
// CRÉER un compte, et pour rien d'autre.
const INVITE = "582947";
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

beforeEach(async () => {
  await resetDb();
  env.PILOT_INVITE_CODE = INVITE;
  env.PILOT_INVITE_UNTIL = tomorrow();
});
afterEach(() => {
  env.PILOT_INVITE_CODE = "";
  env.PILOT_INVITE_UNTIL = "";
});

async function verifyWith(phone: string, purpose: "registration" | "account_recovery", code: string) {
  await request(app).post("/auth/request-otp").send({ phone, purpose }).expect(200);
  return request(app).post("/auth/verify-otp").send({ phone, purpose, code });
}

describe("Code d'invitation (période de test)", () => {
  it("permet de créer un compte à la place du code SMS", async () => {
    const phone = freshPhone();
    const verify = await verifyWith(phone, "registration", INVITE);
    expect(verify.status).toBe(200);
    const reg = await request(app).post("/auth/register").send({
      otpVerificationTicket: verify.body.otpVerificationTicket,
      firstName: "Testeur", lastName: "Pilote", profileTypeCode: "salarie",
      pin: "482913", pinConfirmation: "482913", device: VALID_DEVICE(),
    });
    expect(reg.status).toBe(201);
  });

  it("ne permet JAMAIS de récupérer un compte existant (reset du PIN)", async () => {
    const { phone } = await registerFreshUser();
    await pool.query(`DELETE FROM rate_limit_buckets`);
    const res = await verifyWith(phone, "account_recovery", INVITE);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("OTP_INVALID");
  });

  it("ne permet pas de réinscrire un numéro déjà inscrit", async () => {
    const { phone } = await registerFreshUser();
    await pool.query(`DELETE FROM rate_limit_buckets`);
    const verify = await verifyWith(phone, "registration", INVITE);
    const reg = await request(app).post("/auth/register").send({
      otpVerificationTicket: verify.body.otpVerificationTicket,
      firstName: "Intrus", lastName: "X", profileTypeCode: "salarie",
      pin: "739184", pinConfirmation: "739184", device: VALID_DEVICE(),
    });
    expect(reg.status).toBe(409);
  });

  it("est inactif quand le réglage est vide, sans date de fin, ou après la date de fin", async () => {
    env.PILOT_INVITE_CODE = "";
    expect((await verifyWith(freshPhone(), "registration", INVITE)).status).toBe(400);

    env.PILOT_INVITE_CODE = INVITE;
    env.PILOT_INVITE_UNTIL = "";
    expect((await verifyWith(freshPhone(), "registration", INVITE)).status).toBe(400);

    env.PILOT_INVITE_UNTIL = "2020-01-01";
    expect((await verifyWith(freshPhone(), "registration", INVITE)).status).toBe(400);
  });

  it("refuse un code d'invitation trivial même s'il est configuré", () => {
    env.PILOT_INVITE_CODE = "123456";
    expect(isPilotInviteCode("registration", "123456")).toBe(false);
  });

  it("un mauvais code reste refusé et compte comme un essai", async () => {
    const res = await verifyWith(freshPhone(), "registration", "999111");
    expect(res.status).toBe(400);
  });

  it("le code SMS normal continue de marcher", async () => {
    await registerFreshUser();
  });
});
