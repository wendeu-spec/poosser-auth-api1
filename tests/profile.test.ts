import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app, resetDb, registerFreshUser } from "./helpers.js";

beforeEach(resetDb);

describe("Devise du compte (GET/PATCH /auth/me)", () => {
  it("un compte fraîchement créé a 'XAF' comme devise par défaut", async () => {
    const { body } = await registerFreshUser();
    expect(body.user.currency).toBe("XAF");

    const res = await request(app)
      .get("/auth/me")
      .set("Authorization", `Bearer ${body.accessToken}`)
      .expect(200);
    expect(res.body.currency).toBe("XAF");
  });

  it("change la devise du compte et la renvoie dans la réponse", async () => {
    const { body } = await registerFreshUser();
    const res = await request(app)
      .patch("/auth/me")
      .set("Authorization", `Bearer ${body.accessToken}`)
      .send({ currency: "EUR" })
      .expect(200);
    expect(res.body.user.currency).toBe("EUR");
    // le reste du profil ne doit pas bouger au passage
    expect(res.body.user.id).toBe(body.user.id);
    expect(res.body.user.firstName).toBe(body.user.firstName);
  });

  it("la nouvelle devise persiste : un GET /me ultérieur la confirme", async () => {
    const { body } = await registerFreshUser();
    await request(app)
      .patch("/auth/me")
      .set("Authorization", `Bearer ${body.accessToken}`)
      .send({ currency: "USD" })
      .expect(200);

    const res = await request(app)
      .get("/auth/me")
      .set("Authorization", `Bearer ${body.accessToken}`)
      .expect(200);
    expect(res.body.currency).toBe("USD");
  });

  it("refuse un code devise inconnu", async () => {
    const { body } = await registerFreshUser();
    const res = await request(app)
      .patch("/auth/me")
      .set("Authorization", `Bearer ${body.accessToken}`)
      .send({ currency: "JPY" })
      .expect(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("refuse une devise vide ou absente", async () => {
    const { body } = await registerFreshUser();
    await request(app)
      .patch("/auth/me")
      .set("Authorization", `Bearer ${body.accessToken}`)
      .send({})
      .expect(400);
  });

  it("refuse sans jeton d'authentification", async () => {
    await request(app).patch("/auth/me").send({ currency: "EUR" }).expect(401);
  });

  it("changer la devise d'un compte n'affecte pas les autres comptes", async () => {
    const userA = await registerFreshUser();
    const userB = await registerFreshUser();

    await request(app)
      .patch("/auth/me")
      .set("Authorization", `Bearer ${userA.body.accessToken}`)
      .send({ currency: "GBP" })
      .expect(200);

    const resB = await request(app)
      .get("/auth/me")
      .set("Authorization", `Bearer ${userB.body.accessToken}`)
      .expect(200);
    expect(resB.body.currency).toBe("XAF");
  });
});

describe("Langue du compte (PATCH /auth/me)", () => {
  it("un compte naît en français, passe en anglais et le reste au prochain GET /me", async () => {
    const { body } = await registerFreshUser();
    expect(body.user.locale).toBe("fr");
    const auth = `Bearer ${body.accessToken}`;
    const res = await request(app).patch("/auth/me").set("Authorization", auth).send({ locale: "en" }).expect(200);
    expect(res.body.user.locale).toBe("en");
    expect(res.body.user.currency).toBe(body.user.currency);
    const me = await request(app).get("/auth/me").set("Authorization", auth).expect(200);
    expect(me.body.locale).toBe("en");
  });

  it("refuse une langue non prise en charge", async () => {
    const { body } = await registerFreshUser();
    const res = await request(app)
      .patch("/auth/me")
      .set("Authorization", `Bearer ${body.accessToken}`)
      .send({ locale: "de" })
      .expect(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("Modifier mon profil : prénom, nom, type de profil (PATCH /auth/me)", () => {
  it("change le prénom, le nom et le type de profil, et les garde au prochain GET /me", async () => {
    const { body } = await registerFreshUser();
    const res = await request(app)
      .patch("/auth/me")
      .set("Authorization", `Bearer ${body.accessToken}`)
      .send({ firstName: "  Awa ", lastName: "Ndiaye", profileTypeCode: "commercant" })
      .expect(200);
    expect(res.body.user.firstName).toBe("Awa");
    expect(res.body.user.lastName).toBe("Ndiaye");
    expect(res.body.user.profileType).toBe("commercant");
    // la devise et le téléphone ne bougent pas
    expect(res.body.user.currency).toBe(body.user.currency);
    expect(res.body.user.phone).toBe(body.user.phone);

    const me = await request(app)
      .get("/auth/me")
      .set("Authorization", `Bearer ${body.accessToken}`)
      .expect(200);
    expect(me.body.firstName).toBe("Awa");
    expect(me.body.profileType).toBe("commercant");
  });

  it("ne change que le champ envoyé", async () => {
    const { body } = await registerFreshUser();
    const res = await request(app)
      .patch("/auth/me")
      .set("Authorization", `Bearer ${body.accessToken}`)
      .send({ lastName: "Mbarga" })
      .expect(200);
    expect(res.body.user.lastName).toBe("Mbarga");
    expect(res.body.user.firstName).toBe(body.user.firstName);
    expect(res.body.user.profileType).toBe(body.user.profileType);
  });

  it("refuse un prénom ou un nom vide", async () => {
    const { body } = await registerFreshUser();
    for (const payload of [{ firstName: "   " }, { lastName: "" }]) {
      const res = await request(app)
        .patch("/auth/me")
        .set("Authorization", `Bearer ${body.accessToken}`)
        .send(payload)
        .expect(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("refuse un type de profil inconnu", async () => {
    const { body } = await registerFreshUser();
    const res = await request(app)
      .patch("/auth/me")
      .set("Authorization", `Bearer ${body.accessToken}`)
      .send({ profileTypeCode: "pirate" })
      .expect(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("refuse de changer l'e-mail ou le téléphone par ce chemin", async () => {
    const { body } = await registerFreshUser();
    for (const payload of [
      { email: "autre@exemple.com" },
      { phone: "+237699999999" },
      { firstName: "Awa", phone: "+237699999999" },
    ]) {
      await request(app)
        .patch("/auth/me")
        .set("Authorization", `Bearer ${body.accessToken}`)
        .send(payload)
        .expect(400);
    }
    const me = await request(app)
      .get("/auth/me")
      .set("Authorization", `Bearer ${body.accessToken}`)
      .expect(200);
    expect(me.body.phone).toBe(body.user.phone);
    expect(me.body.email).toBe(body.user.email);
    expect(me.body.firstName).toBe(body.user.firstName);
  });

  it("modifier son profil ne touche jamais celui d'un autre compte", async () => {
    const userA = await registerFreshUser();
    const userB = await registerFreshUser();
    await request(app)
      .patch("/auth/me")
      .set("Authorization", `Bearer ${userA.body.accessToken}`)
      .send({ firstName: "Changé", lastName: "Aussi", profileTypeCode: "etudiant" })
      .expect(200);

    const resB = await request(app)
      .get("/auth/me")
      .set("Authorization", `Bearer ${userB.body.accessToken}`)
      .expect(200);
    expect(resB.body.firstName).toBe(userB.body.user.firstName);
    expect(resB.body.lastName).toBe(userB.body.user.lastName);
    expect(resB.body.profileType).toBe(userB.body.user.profileType);
  });

  it("refuse sans jeton d'authentification", async () => {
    await request(app).patch("/auth/me").send({ firstName: "Awa" }).expect(401);
  });
});
