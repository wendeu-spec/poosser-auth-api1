import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app, resetDb, registerFreshUser } from "./helpers.js";
import { pool } from "../src/db/pool.js";
import { env } from "../src/config/env.js";

// Mot de passe de TEST uniquement (jamais celui de la production, qui ne vit
// que sur Render).
const PASSWORD = "mot-de-passe-de-test-tres-long";

beforeEach(async () => {
  await resetDb();
  env.ADMIN_PASSWORD = PASSWORD;
});
afterEach(() => {
  env.ADMIN_PASSWORD = "";
});
afterAll(() => {
  env.ADMIN_PASSWORD = "";
});

async function adminToken(): Promise<string> {
  const res = await request(app).post("/admin/api/login").send({ password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.token as string;
}

describe("Espace administrateur : accès", () => {
  it("est fermé (404) quand ADMIN_PASSWORD est vide", async () => {
    env.ADMIN_PASSWORD = "";
    expect((await request(app).get("/admin")).status).toBe(404);
    expect((await request(app).post("/admin/api/login").send({ password: "x" })).status).toBe(404);
    expect((await request(app).get("/admin/api/stats")).status).toBe(404);
  });

  it("est fermé (404) quand ADMIN_PASSWORD est trop court", async () => {
    env.ADMIN_PASSWORD = "court";
    expect((await request(app).post("/admin/api/login").send({ password: "court" })).status).toBe(404);
    expect((await request(app).get("/admin")).status).toBe(404);
  });

  it("sert la page /admin quand il est ouvert", async () => {
    const res = await request(app).get("/admin");
    expect(res.status).toBe(200);
    expect(res.text).toContain("Espace administrateur");
    expect(res.headers["x-robots-tag"]).toContain("noindex");
  });

  it("refuse un mauvais mot de passe", async () => {
    const res = await request(app).post("/admin/api/login").send({ password: "pas-le-bon-mot-de-passe" });
    expect(res.status).toBe(401);
    expect(res.body.token).toBeUndefined();
  });

  it("refuse les chiffres sans jeton, avec un faux jeton, ou avec un jeton d'utilisateur ordinaire", async () => {
    expect((await request(app).get("/admin/api/stats")).status).toBe(401);
    expect((await request(app).get("/admin/api/stats").set("Authorization", "Bearer abc.def.ghi")).status).toBe(401);
    const user = await registerFreshUser();
    const res = await request(app).get("/admin/api/stats").set("Authorization", `Bearer ${user.body.accessToken}`);
    expect(res.status).toBe(401);
  });

  it("un jeton admin n'ouvre pas les données d'un utilisateur", async () => {
    const token = await adminToken();
    expect((await request(app).get("/api/transactions").set("Authorization", `Bearer ${token}`)).status).toBe(401);
  });

  it("changer le mot de passe sur Render déconnecte la session admin ouverte", async () => {
    const token = await adminToken();
    expect((await request(app).get("/admin/api/stats").set("Authorization", `Bearer ${token}`)).status).toBe(200);
    env.ADMIN_PASSWORD = "un-tout-nouveau-mot-de-passe-long";
    expect((await request(app).get("/admin/api/stats").set("Authorization", `Bearer ${token}`)).status).toBe(401);
  });

  it("bloque après 5 essais ratés depuis la même adresse, même avec le bon mot de passe ensuite", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await request(app).post("/admin/api/login").send({ password: `faux-${i}` })).status).toBe(401);
    }
    const res = await request(app).post("/admin/api/login").send({ password: PASSWORD });
    expect(res.status).toBe(429);
  });
});

describe("Espace administrateur : chiffres", () => {
  it("compte inscrits, actifs et forfaits, sans aucune donnée personnelle ni financière", async () => {
    const a = await registerFreshUser();
    const b = await registerFreshUser();
    const c = await registerFreshUser();
    await registerFreshUser();

    // b : Premium payé ; c : Standard en essai ; d : rien (Gratuit).
    await pool.query(
      `INSERT INTO subscriptions (user_id, plan_code, status, current_period_end)
       VALUES ($1, 'premium', 'active', now() + interval '20 days'),
              ($2, 'standard', 'trialing', now() + interval '10 days')`,
      [b.body.user.id, c.body.user.id],
    );
    // a : abonnement Premium échu depuis longtemps → retombé au Gratuit.
    await pool.query(
      `INSERT INTO subscriptions (user_id, plan_code, status, current_period_end)
       VALUES ($1, 'premium', 'active', now() - interval '60 days')`,
      [a.body.user.id],
    );
    // a ne s'est plus connecté depuis 10 jours : on vieillit ses sessions.
    await pool.query(
      `UPDATE sessions SET created_at = now() - interval '10 days' WHERE user_id = $1`,
      [a.body.user.id],
    );

    const token = await adminToken();
    const res = await request(app).get("/admin/api/stats").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toContain("no-store");

    const s = res.body;
    expect(s.users.registered).toBe(4);
    expect(s.users.registeredLast7Days).toBe(4);
    expect(s.activity.onlineNow).toBe(3);
    expect(s.activity.last7Days).toBe(3);
    expect(s.activity.last30Days).toBe(4);

    const byCode = Object.fromEntries(s.plans.map((p: { code: string; count: number }) => [p.code, p.count]));
    expect(byCode).toEqual({ gratuit: 2, standard: 1, premium: 1, famille: 0, executive: 0 });
    expect(s.paidBreakdown).toEqual({ trialing: 1, courtesy: 0, paid: 1 });

    // Règle d'or : rien de personnel dans la réponse.
    const raw = JSON.stringify(s);
    for (const u of [a, b, c]) {
      expect(raw).not.toContain(u.phone);
      expect(raw).not.toContain(u.phone.replace("+", ""));
      expect(raw).not.toContain(u.body.user.id);
    }
    expect(raw).not.toMatch(/Yannis|Test/);
  });

  it("ne compte pas les comptes supprimés ni les inscriptions inachevées", async () => {
    const a = await registerFreshUser();
    await registerFreshUser();
    await pool.query(`UPDATE users SET status = 'deleted' WHERE id = $1`, [a.body.user.id]);
    await pool.query(`INSERT INTO users (phone_e164) VALUES ('+237699999999')`);

    const token = await adminToken();
    const s = (await request(app).get("/admin/api/stats").set("Authorization", `Bearer ${token}`)).body;
    expect(s.users.registered).toBe(1);
    expect(s.activity.today).toBe(1);
    expect(s.plans.reduce((n: number, p: { count: number }) => n + p.count, 0)).toBe(1);
  });
});
