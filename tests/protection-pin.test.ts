import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import pino from "pino";
import { app, resetDb, registerFreshUser, VALID_DEVICE } from "./helpers.js";
import { pool } from "../src/db/pool.js";
import { env } from "../src/config/env.js";
import { REDACTED_PATHS } from "../src/lib/logger.js";
import { isVisitorIp } from "../src/lib/clientIp.js";

beforeEach(resetDb);

const login = (phone: string, pin: string, forwardedFor?: string) => {
  const req = request(app).post("/auth/login");
  if (forwardedFor) req.set("X-Forwarded-For", forwardedFor);
  return req.send({ phone, pin, device: VALID_DEVICE() });
};

describe("Blocage du PIN", () => {
  it("compte chaque essai même quand ils arrivent tous en même temps", async () => {
    const { phone, pin } = await registerFreshUser();
    const res = await Promise.all(Array.from({ length: 25 }, (_, i) => login(phone, String(300100 + i))));
    const examined = res.filter((r) => r.body.error?.code === "INVALID_CREDENTIALS").length;
    expect(examined).toBe(env.RATE_LIMIT_LOGIN_PER_PHONE);
    expect(res.filter((r) => r.body.error?.code === "ACCOUNT_LOCKED")).toHaveLength(25 - examined);
    await login(phone, pin).expect(423);
  });

  it("vaut aussi pour le PIN transactionnel", async () => {
    const { body } = await registerFreshUser();
    const auth = `Bearer ${body.accessToken}`;
    await request(app).post("/auth/transaction-pin").set("Authorization", auth)
      .send({ newTransactionPin: "564738", newTransactionPinConfirmation: "564738" }).expect(200);
    const res = await Promise.all(Array.from({ length: 15 }, (_, i) =>
      request(app).post("/auth/step-up").set("Authorization", auth).send({ transactionPin: String(300100 + i) })));
    expect(res.filter((r) => r.status === 401)).toHaveLength(env.RATE_LIMIT_LOGIN_PER_PHONE);
    await request(app).post("/auth/step-up").set("Authorization", auth).send({ transactionPin: "564738" }).expect(423);
  });
});

describe("Limites par visiteur", () => {
  it("bloque une source qui échoue sur beaucoup de numéros, sans gêner les autres ni compter les réussites", async () => {
    const { phone, pin } = await registerFreshUser();
    for (let i = 0; i < 3; i++) await login(phone, pin, "41.202.1.1").expect(200);
    const { rows } = await pool.query(`SELECT count FROM rate_limit_buckets WHERE key = 'login_failed:ip:41.202.1.1'`);
    expect(rows[0].count).toBe(0);

    for (let i = 0; i < env.RATE_LIMIT_LOGIN_PER_IP; i++) {
      await login(`+2376999${String(10000 + i)}`, "907153", "41.202.1.1").expect(401);
    }
    await login(phone, pin, "41.202.1.1").expect(429);
    // Se faire passer pour une autre adresse ne sert à rien : Cloudflare ajoute la vraie à droite.
    await login(phone, pin, "9.9.9.9, 41.202.1.1, 172.69.10.4, 10.0.0.7").expect(429);
    await login(phone, pin, "41.202.1.2, 172.69.10.4, 10.0.0.7").expect(200);
  });

  it("ne prend jamais un intermédiaire pour un visiteur", () => {
    for (const ip of [null, "", "x", "127.0.0.1", "::ffff:10.1.2.3", "172.69.10.4", "2606:4700::1", "::1"]) {
      expect(isVisitorIp(ip)).toBe(false);
    }
    for (const ip of ["41.202.1.1", "::ffff:41.202.1.1", "2c0f:2a80::1"]) expect(isVisitorIp(ip)).toBe(true);
  });
});

describe("Changer son PIN", () => {
  it("ferme les autres connexions et garde la sienne", async () => {
    const { phone, pin, body } = await registerFreshUser();
    const other = await login(phone, pin).expect(200);
    await request(app).post("/auth/change-pin").set("Authorization", `Bearer ${body.accessToken}`)
      .send({ currentPin: pin, newPin: "739284", newPinConfirmation: "739284" }).expect(200);
    await request(app).get("/auth/me").set("Authorization", `Bearer ${other.body.accessToken}`).expect(401);
    await request(app).post("/auth/refresh").send({ refreshToken: other.body.refreshToken }).expect(401);
    await request(app).get("/auth/me").set("Authorization", `Bearer ${body.accessToken}`).expect(200);
    await request(app).post("/auth/refresh").send({ refreshToken: body.refreshToken }).expect(200);
  });
});

describe("Journal du serveur", () => {
  it("n'écrit jamais la clé « Rester connecté »", () => {
    let out = "";
    const log = pino({ redact: { paths: REDACTED_PATHS } }, { write: (s: string) => { out += s; } });
    log.info({
      req: { headers: { cookie: "poosser_rt=SECRET", authorization: "Bearer SECRET", "x-step-up-token": "SECRET" } },
      res: { headers: { "set-cookie": ["poosser_rt=SECRET; HttpOnly"] } },
    });
    expect(out).not.toContain("SECRET");
  });
});
