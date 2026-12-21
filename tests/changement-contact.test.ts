import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app, resetDb, registerFreshUser, freshPhone } from "./helpers.js";
import { sentEmails, sentNotices } from "./setup.js";
import { pool } from "../src/db/pool.js";

// « Modifier mon profil », étape 2 : changer l'e-mail ou le téléphone,
// toujours avec le PIN de connexion puis un code reçu par e-mail.
beforeEach(async () => {
  await resetDb();
  sentEmails.clear();
  sentNotices.clear();
});

let n = 0;
const freshEmail = () => `change.${Date.now()}.${++n}@exemple.com`;

async function connecte(opts: { email?: string } = {}) {
  const u = await registerFreshUser();
  const auth = { Authorization: `Bearer ${u.body.accessToken}` };
  if (opts.email) {
    await pool.query(`UPDATE user_profiles SET email = $2 WHERE user_id = $1`, [u.body.user.id, opts.email]);
  }
  return { ...u, auth };
}

const me = async (auth: Record<string, string>) => (await request(app).get("/auth/me").set(auth).expect(200)).body;

describe("Changer l'adresse e-mail", () => {
  it("PIN + code envoyé à la NOUVELLE adresse, puis l'ancienne est prévenue", async () => {
    const ancienne = freshEmail();
    const { auth, pin } = await connecte({ email: ancienne });
    const nouvelle = freshEmail();

    const r = await request(app).post("/auth/email/change/request-code").set(auth).send({ pin, newEmail: nouvelle }).expect(200);
    expect(r.body.sentTo).toMatch(/\*\*\*@exemple\.com$/);
    expect(r.body).not.toHaveProperty("code");
    const code = sentEmails.get(nouvelle);
    expect(code).toMatch(/^\d{6}$/);
    // Rien ne change avant le code.
    expect((await me(auth)).email).toBe(ancienne);

    const res = await request(app).post("/auth/email/change/confirm").set(auth).send({ code }).expect(200);
    expect(res.body.user.email).toBe(nouvelle);
    expect((await me(auth)).email).toBe(nouvelle);
    expect(sentNotices.get(ancienne)).toMatch(/a changé/);

    const ev = await pool.query(`SELECT 1 FROM security_events WHERE event_type = 'email_changed'`);
    expect(ev.rows.length).toBe(1);
  });

  it("un mauvais PIN est refusé et aucun code n'est envoyé", async () => {
    const { auth } = await connecte({ email: freshEmail() });
    const nouvelle = freshEmail();
    const res = await request(app)
      .post("/auth/email/change/request-code")
      .set(auth)
      .send({ pin: "000111", newEmail: nouvelle })
      .expect(401);
    expect(res.body.error.code).toBe("INVALID_CREDENTIALS");
    expect(sentEmails.has(nouvelle)).toBe(false);
  });

  it("un mauvais code est refusé et l'adresse ne change pas", async () => {
    const ancienne = freshEmail();
    const { auth, pin } = await connecte({ email: ancienne });
    const nouvelle = freshEmail();
    await request(app).post("/auth/email/change/request-code").set(auth).send({ pin, newEmail: nouvelle }).expect(200);
    const bon = sentEmails.get(nouvelle)!;
    const faux = bon === "000000" ? "111111" : "000000";
    await request(app).post("/auth/email/change/confirm").set(auth).send({ code: faux }).expect(400);
    expect((await me(auth)).email).toBe(ancienne);
  });

  it("un code ne sert qu'une fois", async () => {
    const { auth, pin } = await connecte({ email: freshEmail() });
    const nouvelle = freshEmail();
    await request(app).post("/auth/email/change/request-code").set(auth).send({ pin, newEmail: nouvelle }).expect(200);
    const code = sentEmails.get(nouvelle)!;
    await request(app).post("/auth/email/change/confirm").set(auth).send({ code }).expect(200);
    await request(app).post("/auth/email/change/confirm").set(auth).send({ code }).expect(400);
  });

  it("refuse une adresse déjà utilisée par un autre compte", async () => {
    const prise = freshEmail();
    await connecte({ email: prise });
    const { auth, pin } = await connecte({ email: freshEmail() });
    const res = await request(app).post("/auth/email/change/request-code").set(auth).send({ pin, newEmail: prise }).expect(409);
    expect(res.body.error.code).toBe("EMAIL_ALREADY_REGISTERED");
  });

  it("fonctionne aussi pour un compte qui n'avait pas d'adresse (aucun e-mail d'information)", async () => {
    const { auth, pin } = await connecte();
    const nouvelle = freshEmail();
    await request(app).post("/auth/email/change/request-code").set(auth).send({ pin, newEmail: nouvelle }).expect(200);
    await request(app).post("/auth/email/change/confirm").set(auth).send({ code: sentEmails.get(nouvelle) }).expect(200);
    expect((await me(auth)).email).toBe(nouvelle);
    expect(sentNotices.size).toBe(0);
  });

  it("le code d'un compte ne vaut rien pour un autre compte", async () => {
    const a = await connecte({ email: freshEmail() });
    const bAncienne = freshEmail();
    const b = await connecte({ email: bAncienne });
    const nouvelle = freshEmail();
    await request(app).post("/auth/email/change/request-code").set(a.auth).send({ pin: a.pin, newEmail: nouvelle }).expect(200);
    await request(app).post("/auth/email/change/confirm").set(b.auth).send({ code: sentEmails.get(nouvelle) }).expect(400);
    expect((await me(b.auth)).email).toBe(bAncienne);
  });

  it("refuse sans jeton", async () => {
    await request(app).post("/auth/email/change/request-code").send({ pin: "482913", newEmail: freshEmail() }).expect(401);
    await request(app).post("/auth/email/change/confirm").send({ code: "123456" }).expect(401);
  });
});

describe("Changer le numéro de téléphone", () => {
  it("PIN + code envoyé à l'e-mail du compte ; on se connecte ensuite avec le nouveau numéro", async () => {
    const email = freshEmail();
    const { auth, pin, phone, device } = await connecte({ email });
    const nouveau = freshPhone();

    const r = await request(app).post("/auth/phone/change/request-code").set(auth).send({ pin, newPhone: nouveau }).expect(200);
    expect(r.body.sentTo).toMatch(/\*\*\*@exemple\.com$/);
    const code = sentEmails.get(email);
    expect(code).toMatch(/^\d{6}$/);
    expect((await me(auth)).phone).toBe(phone);

    const res = await request(app).post("/auth/phone/change/confirm").set(auth).send({ code }).expect(200);
    expect(res.body.user.phone).toBe(nouveau);
    expect(sentNotices.get(email)).toMatch(/numéro/);

    await request(app).post("/auth/login").send({ phone: nouveau, pin, device }).expect(200);
    await request(app).post("/auth/login").send({ phone, pin, device }).expect(401);

    const ev = await pool.query(`SELECT 1 FROM security_events WHERE event_type = 'phone_changed'`);
    expect(ev.rows.length).toBe(1);
  });

  it("exige une adresse e-mail sur le compte", async () => {
    const { auth, pin } = await connecte();
    const res = await request(app).post("/auth/phone/change/request-code").set(auth).send({ pin, newPhone: freshPhone() }).expect(409);
    expect(res.body.error.code).toBe("EMAIL_REQUIRED");
  });

  it("refuse un numéro déjà utilisé par un autre compte", async () => {
    const autre = await connecte();
    const { auth, pin } = await connecte({ email: freshEmail() });
    const res = await request(app).post("/auth/phone/change/request-code").set(auth).send({ pin, newPhone: autre.phone }).expect(409);
    expect(res.body.error.code).toBe("PHONE_ALREADY_REGISTERED");
  });

  it("refuse un numéro invalide et un mauvais PIN", async () => {
    const { auth, pin } = await connecte({ email: freshEmail() });
    await request(app).post("/auth/phone/change/request-code").set(auth).send({ pin, newPhone: "123456" }).expect(400);
    const res = await request(app).post("/auth/phone/change/request-code").set(auth).send({ pin: "000111", newPhone: freshPhone() }).expect(401);
    expect(res.body.error.code).toBe("INVALID_CREDENTIALS");
  });

  it("un code d'e-mail ne peut pas servir à changer le numéro", async () => {
    const email = freshEmail();
    const { auth, pin, phone } = await connecte({ email });
    const nouvelle = freshEmail();
    await request(app).post("/auth/email/change/request-code").set(auth).send({ pin, newEmail: nouvelle }).expect(200);
    await request(app).post("/auth/phone/change/confirm").set(auth).send({ code: sentEmails.get(nouvelle) }).expect(400);
    expect((await me(auth)).phone).toBe(phone);
  });
});
