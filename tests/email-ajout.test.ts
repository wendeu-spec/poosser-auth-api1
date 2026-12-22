import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app, resetDb, registerFreshUser } from "./helpers.js";
import { sentEmails } from "./setup.js";
import { pool } from "../src/db/pool.js";

// maj44 : ajout d'une adresse e-mail aux comptes créés sans.
beforeEach(async () => {
  await resetDb();
  sentEmails.clear();
});

const PIN = "482913"; // celui de registerFreshUser
let n = 0;
const freshEmail = () => `ancien.${Date.now()}.${++n}@exemple.com`;

async function connecte() {
  const u = await registerFreshUser();
  return { ...u, auth: { Authorization: `Bearer ${u.body.accessToken}` } };
}

describe("Ajout d'une adresse e-mail à un ancien compte", () => {
  it("envoie un code à l'adresse, puis l'enregistre une fois le code tapé", async () => {
    const { auth } = await connecte();
    const email = freshEmail();
    await request(app).post("/auth/email/request-code").set(auth).send({ email, pin: PIN }).expect(200);
    const code = sentEmails.get(email);
    expect(code).toMatch(/^\d{6}$/);

    // Pas encore enregistrée tant que le code n'est pas tapé.
    expect((await request(app).get("/auth/me").set(auth)).body.email).toBeNull();

    const res = await request(app).post("/auth/email/confirm").set(auth).send({ code }).expect(200);
    expect(res.body.user.email).toBe(email);
    expect((await request(app).get("/auth/me").set(auth)).body.email).toBe(email);
  });

  it("un mauvais code est refusé, et le compte reste sans adresse", async () => {
    const { auth } = await connecte();
    const email = freshEmail();
    await request(app).post("/auth/email/request-code").set(auth).send({ email, pin: PIN }).expect(200);
    const wrong = sentEmails.get(email) === "000001" ? "000002" : "000001";
    const res = await request(app).post("/auth/email/confirm").set(auth).send({ code: wrong });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("OTP_INVALID");
    expect((await request(app).get("/auth/me").set(auth)).body.email).toBeNull();
  });

  it("bloque après trop d'essais", async () => {
    const { auth } = await connecte();
    const email = freshEmail();
    await request(app).post("/auth/email/request-code").set(auth).send({ email, pin: PIN }).expect(200);
    const code = sentEmails.get(email)!;
    const wrong = code === "000001" ? "000002" : "000001";
    for (let i = 0; i < 5; i++) await request(app).post("/auth/email/confirm").set(auth).send({ code: wrong }).expect(400);
    await request(app).post("/auth/email/confirm").set(auth).send({ code }).expect(400);
  });

  it("refuse une adresse déjà utilisée par un autre compte", async () => {
    const a = await connecte();
    const email = freshEmail();
    await pool.query(`UPDATE user_profiles SET email = $2 WHERE user_id = $1`, [a.body.user.id, email]);
    const b = await connecte();
    const res = await request(app).post("/auth/email/request-code").set(b.auth).send({ email: email.toUpperCase(), pin: PIN });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EMAIL_ALREADY_REGISTERED");
    expect(sentEmails.size).toBe(0);
  });

  it("refuse de remplacer une adresse déjà enregistrée", async () => {
    const { auth, body } = await connecte();
    await pool.query(`UPDATE user_profiles SET email = $2 WHERE user_id = $1`, [body.user.id, freshEmail()]);
    const res = await request(app).post("/auth/email/request-code").set(auth).send({ email: freshEmail(), pin: PIN });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EMAIL_ALREADY_SET");
  });

  it("exige le PIN : une session ouverte ne suffit pas", async () => {
    const { auth } = await connecte();
    const email = freshEmail();
    await request(app).post("/auth/email/request-code").set(auth).send({ email }).expect(400);
    const res = await request(app).post("/auth/email/request-code").set(auth).send({ email, pin: "300100" }).expect(401);
    expect(res.body.error.code).toBe("INVALID_CREDENTIALS");
    expect(sentEmails.size).toBe(0);
  });

  it("des essais de code simultanés ne dépassent pas le maximum", async () => {
    const { auth, body } = await connecte();
    const email = freshEmail();
    await request(app).post("/auth/email/request-code").set(auth).send({ email, pin: PIN }).expect(200);
    await Promise.all(Array.from({ length: 15 }, (_, i) =>
      request(app).post("/auth/email/confirm").set(auth).send({ code: String(100000 + i) })));
    const { rows } = await pool.query(`SELECT attempts, max_attempts FROM email_verifications WHERE user_id = $1`, [body.user.id]);
    expect(rows[0].attempts).toBe(rows[0].max_attempts);
    await request(app).post("/auth/email/confirm").set(auth).send({ code: sentEmails.get(email) }).expect(400);
  });

  it("exige d'être connecté", async () => {
    await request(app).post("/auth/email/request-code").send({ email: freshEmail() }).expect(401);
    await request(app).post("/auth/email/confirm").send({ code: "123456" }).expect(401);
  });

  it("une fois l'adresse ajoutée, le lien « PIN oublié » part bien", async () => {
    const { auth, phone } = await connecte();
    const email = freshEmail();
    await request(app).post("/auth/email/request-code").set(auth).send({ email, pin: PIN }).expect(200);
    await request(app).post("/auth/email/confirm").set(auth).send({ code: sentEmails.get(email) }).expect(200);
    const { sentPinResetLinks } = await import("./setup.js");
    await request(app).post("/auth/forgot-pin-link").send({ phone }).expect(202);
    expect(sentPinResetLinks.get(email)).toBeTruthy();
  });
});
