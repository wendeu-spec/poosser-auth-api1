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

describe("Date de naissance et jour de paie (PATCH /auth/me)", () => {
  const patch = (token: string, body: object) =>
    request(app).patch("/auth/me").set("Authorization", `Bearer ${token}`).send(body);

  it("vides au départ, enregistrés, relus, puis effacés avec null", async () => {
    const { body } = await registerFreshUser();
    expect(body.user.birthDate).toBeNull();
    expect(body.user.payDay).toBeNull();

    const res = await patch(body.accessToken, { birthDate: "1992-02-29", payDay: 31 }).expect(200);
    expect(res.body.user.birthDate).toBe("1992-02-29");
    expect(res.body.user.payDay).toBe(31);
    expect(res.body.user.firstName).toBe(body.user.firstName);

    const vide = await patch(body.accessToken, { birthDate: null, payDay: null }).expect(200);
    expect(vide.body.user.birthDate).toBeNull();
    expect(vide.body.user.payDay).toBeNull();
  });

  it("refuse une date impossible, future ou trop ancienne, et un jour hors du mois", async () => {
    const { body } = await registerFreshUser();
    const futur = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    for (const birthDate of ["1993-02-29", "1992-13-01", "14/03/1992", "", "1899-12-31", futur])
      await patch(body.accessToken, { birthDate }).expect(400);
    // 18 ans au moins : anniversaire des 18 ans dans quelques jours → refusé,
    // passé depuis quelques jours → accepté.
    const ilYa18Ans = (jours: number) => {
      const d = new Date(Date.now() + jours * 86_400_000);
      d.setUTCFullYear(d.getUTCFullYear() - 18);
      return d.toISOString().slice(0, 10);
    };
    await patch(body.accessToken, { birthDate: ilYa18Ans(5) }).expect(400);
    await patch(body.accessToken, { birthDate: ilYa18Ans(-5) }).expect(200);
    for (const payDay of [0, 32, 1.5, "28"]) await patch(body.accessToken, { payDay }).expect(400);
  });
});

describe("Photo de profil (/auth/me/photo)", () => {
  const jpeg = (taille: number) => {
    const b = Buffer.alloc(taille, 1);
    b.set([0xff, 0xd8, 0xff, 0xe0]);
    return b.toString("base64");
  };
  const appel = (m: "get" | "put" | "delete", token: string) =>
    request(app)[m]("/auth/me/photo").set("Authorization", `Bearer ${token}`);

  it("ajoute, remplace, relit et retire la photo ; un autre compte ne la voit pas", async () => {
    const a = (await registerFreshUser()).body.accessToken;
    const b = (await registerFreshUser()).body.accessToken;
    expect((await appel("get", a).expect(200)).body.photo).toBeNull();

    await appel("put", a).send({ photo: jpeg(500) }).expect(200);
    await appel("put", a).send({ photo: jpeg(22_000) }).expect(200);
    expect((await appel("get", a).expect(200)).body.photo).toBe(jpeg(22_000));
    expect((await appel("get", b).expect(200)).body.photo).toBeNull();

    await appel("delete", b).expect(200);
    expect((await appel("get", a).expect(200)).body.photo).toBe(jpeg(22_000));
    await appel("delete", a).expect(200);
    expect((await appel("get", a).expect(200)).body.photo).toBeNull();
  });

  it("refuse ce qui n'est pas un JPEG ou dépasse la taille", async () => {
    const token = (await registerFreshUser()).body.accessToken;
    const svg = Buffer.from("<svg onload=alert(1)>").toString("base64");
    for (const photo of ["", "pas du base64 !", svg, jpeg(22_001)]) await appel("put", token).send({ photo }).expect(400);
  });

  it("refuse sans jeton", async () => {
    await request(app).get("/auth/me/photo").expect(401);
    await request(app).put("/auth/me/photo").send({ photo: jpeg(100) }).expect(401);
    await request(app).delete("/auth/me/photo").expect(401);
  });
});
