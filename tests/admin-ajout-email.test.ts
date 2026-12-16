import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app, resetDb, registerFreshUser, sentPinResetLinks } from "./helpers.js";
import { pool } from "../src/db/pool.js";
import { env } from "../src/config/env.js";

// maj45 : l'admin ajoute une adresse e-mail à un compte qui n'en a pas.
const PASSWORD = "mot-de-passe-de-test-tres-long";

beforeEach(async () => {
  await resetDb();
  env.ADMIN_PASSWORD = PASSWORD;
});
afterEach(() => {
  env.ADMIN_PASSWORD = "";
});

async function adminAuth() {
  const res = await request(app).post("/admin/api/login").send({ password: PASSWORD }).expect(200);
  return { Authorization: `Bearer ${res.body.token}` };
}

const emailOf = async (userId: string) =>
  (await pool.query(`SELECT email FROM user_profiles WHERE user_id = $1`, [userId])).rows[0].email as string | null;

describe("Admin : ajout d'une adresse e-mail à un compte qui n'en a pas", () => {
  it("la fiche dit si le compte a une adresse, sans la montrer", async () => {
    const auth = await adminAuth();
    const { phone } = await registerFreshUser();
    const res = await request(app).post("/admin/api/users/search").set(auth).send({ phone }).expect(200);
    expect(res.body.account.hasEmail).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain("@");
  });

  it("ajoute l'adresse, note l'action aux deux journaux, et « PIN oublié » marche ensuite", async () => {
    const auth = await adminAuth();
    const { phone, body } = await registerFreshUser();
    await request(app)
      .post("/admin/api/users/add-email").set(auth)
      .send({ phone, email: "Contact@Exemple.com", password: PASSWORD })
      .expect(200);
    expect(await emailOf(body.user.id)).toBe("contact@exemple.com");

    const journal = await request(app).get("/admin/api/journal").set(auth);
    expect(journal.body.entries.some((e: { action: string; outcome: string }) => e.action === "email_added" && e.outcome === "added")).toBe(true);
    const ev = await pool.query(`SELECT 1 FROM security_events WHERE user_id = $1 AND event_type = 'email_added'`, [body.user.id]);
    expect(ev.rows).toHaveLength(1);

    await request(app).post("/auth/forgot-pin-link").send({ phone }).expect(202);
    expect(sentPinResetLinks.get("contact@exemple.com")).toBeTruthy();
  });

  it("ne remplace JAMAIS une adresse déjà enregistrée", async () => {
    const auth = await adminAuth();
    const { phone, body } = await registerFreshUser();
    await pool.query(`UPDATE user_profiles SET email = 'vraie@exemple.com' WHERE user_id = $1`, [body.user.id]);
    const res = await request(app).post("/admin/api/users/add-email").set(auth)
      .send({ phone, email: "pirate@exemple.com", password: PASSWORD });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EMAIL_ALREADY_SET");
    expect(await emailOf(body.user.id)).toBe("vraie@exemple.com");
  });

  it("exige le mot de passe admin retapé (une session admin seule ne suffit pas), sans fermer la session", async () => {
    const auth = await adminAuth();
    const { phone, body } = await registerFreshUser();
    const res = await request(app).post("/admin/api/users/add-email").set(auth)
      .send({ phone, email: "x@exemple.com", password: "mauvais" });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("ADMIN_PASSWORD_INVALID");
    expect(await emailOf(body.user.id)).toBeNull();
    // La session admin reste valable.
    await request(app).get("/admin/api/journal").set(auth).expect(200);
  });

  it("refuse une adresse déjà utilisée par un autre compte", async () => {
    const auth = await adminAuth();
    const a = await registerFreshUser();
    await pool.query(`UPDATE user_profiles SET email = 'prise@exemple.com' WHERE user_id = $1`, [a.body.user.id]);
    const b = await registerFreshUser();
    const res = await request(app).post("/admin/api/users/add-email").set(auth)
      .send({ phone: b.phone, email: "prise@exemple.com", password: PASSWORD });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EMAIL_ALREADY_REGISTERED");
  });

  it("exige une session admin", async () => {
    const { phone } = await registerFreshUser();
    await request(app).post("/admin/api/users/add-email").send({ phone, email: "x@exemple.com", password: PASSWORD }).expect(401);
  });

  it("limite les essais de mot de passe", async () => {
    const auth = await adminAuth(); // 1 essai consommé par la connexion
    const { phone } = await registerFreshUser();
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) {
      codes.push((await request(app).post("/admin/api/users/add-email").set(auth).send({ phone, email: "x@exemple.com", password: "mauvais" })).status);
    }
    expect(codes).toContain(429);
  });
});
