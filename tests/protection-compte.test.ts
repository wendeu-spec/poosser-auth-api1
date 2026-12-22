import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app, resetDb, registerFreshUser, VALID_DEVICE } from "./helpers.js";
import { sentEmails, sentPinResetLinks } from "./setup.js";
import { pool } from "../src/db/pool.js";
import { purgeOldRecords } from "../src/services/maintenanceService.js";
import { inlineScriptHashes, APP_PAGE } from "../src/lib/pageCsp.js";

beforeEach(async () => {
  await resetDb();
  sentEmails.clear();
});

const WRONG = "300100";
type Device = ReturnType<typeof VALID_DEVICE>;
const login = (phone: string, pin: string, device: Device) => request(app).post("/auth/login").send({ phone, pin, device });

describe("Blocage par appareil", () => {
  it("les erreurs d'un inconnu ne bloquent pas l'appareil du titulaire", async () => {
    const { phone, pin } = await registerFreshUser();
    const mine = VALID_DEVICE();
    await login(phone, pin, mine).expect(200);
    for (let i = 0; i < 5; i++) await login(phone, WRONG, VALID_DEVICE()).expect(401);
    await login(phone, pin, VALID_DEVICE()).expect(423);
    await login(phone, pin, mine).expect(200);
    // Se connecter chez soi ne rend pas d'essais à l'inconnu.
    await login(phone, WRONG, VALID_DEVICE()).expect(423);
  });

  it("l'appareil connu est limité lui aussi, à la connexion comme une fois connecté", async () => {
    const { phone, pin } = await registerFreshUser();
    const mine = VALID_DEVICE();
    const { body } = await login(phone, pin, mine).expect(200);
    for (let i = 0; i < 3; i++) await login(phone, WRONG, mine).expect(401);
    for (let i = 0; i < 2; i++) {
      await request(app).post("/auth/change-pin").set("Authorization", `Bearer ${body.accessToken}`)
        .send({ currentPin: WRONG, newPin: "739284", newPinConfirmation: "739284" }).expect(401);
    }
    await login(phone, pin, mine).expect(423);
  });

  it("un appareil déconnecté à distance redevient un inconnu", async () => {
    const { phone, pin, body } = await registerFreshUser();
    const old = VALID_DEVICE();
    await login(phone, pin, old).expect(200);
    await request(app).post("/auth/devices/revoke-others").set("Authorization", `Bearer ${body.accessToken}`).expect(200);
    for (let i = 0; i < 5; i++) await login(phone, WRONG, VALID_DEVICE()).expect(401);
    await login(phone, pin, old).expect(423);
  });
});

describe("Lien « PIN oublié » déjà envoyé", () => {
  const pending = async (phone: string, userId: string, email: string) => {
    await pool.query(`UPDATE user_profiles SET email = $2 WHERE user_id = $1`, [userId, email]);
    await request(app).post("/auth/forgot-pin-link").send({ phone }).expect(202);
    const token = sentPinResetLinks.get(email)!.split("nouveau-pin=").pop()!;
    expect((await request(app).post("/auth/pin-reset-link/check").send({ token })).body.valid).toBe(true);
    return token;
  };

  it("ne vaut plus rien une fois l'adresse changée", async () => {
    const { phone, pin, body } = await registerFreshUser();
    const token = await pending(phone, body.user.id, "avant@exemple.com");
    const auth = { Authorization: `Bearer ${body.accessToken}` };
    await request(app).post("/auth/email/change/request-code").set(auth).send({ newEmail: "apres@exemple.com", pin }).expect(200);
    await request(app).post("/auth/email/change/confirm").set(auth).send({ code: sentEmails.get("apres@exemple.com") }).expect(200);
    expect((await request(app).post("/auth/pin-reset-link/check").send({ token })).body.valid).toBe(false);
  });

  it("ni une fois le PIN changé", async () => {
    const { phone, pin, body } = await registerFreshUser();
    const token = await pending(phone, body.user.id, "avant@exemple.com");
    await request(app).post("/auth/change-pin").set("Authorization", `Bearer ${body.accessToken}`)
      .send({ currentPin: pin, newPin: "739284", newPinConfirmation: "739284" }).expect(200);
    expect((await request(app).post("/auth/pin-reset-link/check").send({ token })).body.valid).toBe(false);
  });
});

describe("Compte suspendu", () => {
  it("perd tout de suite l'accès, y compris le renouvellement de session", async () => {
    const { body } = await registerFreshUser();
    await pool.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [body.user.id]);
    await request(app).get("/auth/me").set("Authorization", `Bearer ${body.accessToken}`).expect(401);
    await request(app).post("/auth/refresh").send({ refreshToken: body.refreshToken }).expect(401);
  });
});

describe("Requêtes mal formées", () => {
  it("répond 400, pas une erreur du serveur", async () => {
    const { body } = await registerFreshUser();
    const bad = await request(app).post("/auth/login").set("Content-Type", "application/json").send("{pas du json");
    expect([bad.status, bad.body.error.code]).toEqual([400, "VALIDATION_ERROR"]);
    await request(app).delete("/auth/devices/pas-un-id").set("Authorization", `Bearer ${body.accessToken}`).expect(400);
  });
});

describe("Ménage des journaux", () => {
  it("efface les vieux journaux et garde les récents", async () => {
    await pool.query(`INSERT INTO login_attempts (phone_e164, success, created_at)
      VALUES ('+237600000001', false, now() - interval '91 days'), ('+237600000002', false, now() - interval '89 days')`);
    await pool.query(`INSERT INTO security_events (event_type, created_at)
      VALUES ('logout', now() - interval '13 months'), ('logout', now() - interval '11 months')`);
    expect(await purgeOldRecords()).toMatchObject({ login_attempts: 1, security_events: 1 });
    expect(await purgeOldRecords()).toMatchObject({ login_attempts: 0, security_events: 0 });
    expect((await pool.query(`SELECT phone_e164 FROM login_attempts`)).rows).toEqual([{ phone_e164: "+237600000002" }]);
  });
});

describe("Scripts autorisés dans les pages", () => {
  it("n'autorise que nos propres scripts", async () => {
    const res = await request(app).get("/app/").expect(200);
    const scripts = res.headers["content-security-policy"]!.split(";").find((d) => d.startsWith("script-src "))!;
    const hashes = inlineScriptHashes(APP_PAGE);
    expect(hashes).toHaveLength(1);
    expect(scripts).toContain(hashes[0]);
    expect(scripts).not.toMatch(/unsafe-inline|https?:/);
    const external = [...res.text.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]!);
    expect(external).toHaveLength(3);
    for (const src of external) await request(app).get(`/app/${src}`).expect(200);
  });
});
