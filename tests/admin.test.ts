import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app, resetDb, registerFreshUser } from "./helpers.js";
import { pool } from "../src/db/pool.js";
import { env } from "../src/config/env.js";
import { recordServerError, resetHealthMonitor } from "../src/lib/healthMonitor.js";

// Mot de passe de TEST uniquement (jamais celui de la production, qui ne vit
// que sur Render).
const PASSWORD = "mot-de-passe-de-test-tres-long";

// Ces tests posent eux-mêmes les abonnements de leurs comptes : on coupe
// l'essai offert à l'inscription pour partir de comptes sans abonnement.
const TRIAL_DAYS = env.PLAN_TRIAL_DAYS;

beforeEach(async () => {
  await resetDb();
  env.ADMIN_PASSWORD = PASSWORD;
  (env as { PLAN_TRIAL_DAYS: number }).PLAN_TRIAL_DAYS = 0;
});
afterEach(() => {
  env.ADMIN_PASSWORD = "";
  (env as { PLAN_TRIAL_DAYS: number }).PLAN_TRIAL_DAYS = TRIAL_DAYS;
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
    expect(byCode).toEqual({ gratuit: 2, standard: 1, premium: 1 });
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

describe("Espace administrateur : aide aux utilisateurs et journal", () => {
  async function lockByWrongPins(phone: string) {
    for (let i = 0; i < 5; i++) {
      await request(app).post("/auth/login").send({ phone, pin: "000111", device: { fingerprint: "fp-lock-test-0001", name: "T", platform: "web" } });
    }
  }

  it("refuse recherche, déblocage et journal sans jeton admin, ou avec un jeton d'utilisateur", async () => {
    const user = await registerFreshUser();
    for (const [method, path] of [["post", "/admin/api/users/search"], ["post", "/admin/api/users/unlock"], ["get", "/admin/api/journal"]] as const) {
      expect((await request(app)[method](path).send({ phone: user.phone })).status).toBe(401);
      expect(
        (await request(app)[method](path).set("Authorization", `Bearer ${user.body.accessToken}`).send({ phone: user.phone })).status,
      ).toBe(401);
    }
  });

  it("trouve un compte et ne montre que la fiche d'aide, sans aucune donnée financière", async () => {
    const user = await registerFreshUser();
    // Une opération financière existe pour ce compte : elle ne doit jamais apparaître.
    await request(app)
      .post("/api/transactions")
      .set("Authorization", `Bearer ${user.body.accessToken}`)
      .send({ type: "depense", category: "Alimentation", amount: 987654, occurredOn: "2026-12-01", method: "Espèces", note: "Marché secret" })
      .expect(201);

    const token = await adminToken();
    const res = await request(app).post("/admin/api/users/search").set("Authorization", `Bearer ${token}`).send({ phone: user.phone });
    expect(res.status).toBe(200);
    expect(res.body.found).toBe(true);
    const a = res.body.account;
    expect(Object.keys(a).sort()).toEqual(
      ["firstName", "hasEmail", "lastActiveAt", "locked", "lockedUntil", "phoneMasked", "plan", "registeredAt", "status"].sort(),
    );
    expect(a.firstName).toBe("Yannis");
    expect(a.plan).toBe("Gratuit");
    expect(a.locked).toBe(false);
    expect(a.phoneMasked).toMatch(/^\+237 6•• ••• •\d\d$/);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain(user.phone);
    expect(raw).not.toContain(user.body.user.id);
    expect(raw).not.toMatch(/987654|Marché|Test/); // ni montant, ni libellé, ni nom de famille
  });

  it("répond « aucun compte » pour un numéro inconnu, et refuse un numéro invalide", async () => {
    const token = await adminToken();
    const none = await request(app).post("/admin/api/users/search").set("Authorization", `Bearer ${token}`).send({ phone: "+237699123456" });
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ found: false });
    const bad = await request(app).post("/admin/api/users/search").set("Authorization", `Bearer ${token}`).send({ phone: "12" });
    expect(bad.status).toBe(400);
  });

  it("débloque un compte bloqué après trop d'erreurs de PIN, et la personne peut se reconnecter", async () => {
    const user = await registerFreshUser();
    await lockByWrongPins(user.phone);
    const device = { fingerprint: "fp-lock-test-0001", name: "T", platform: "web" };
    expect((await request(app).post("/auth/login").send({ phone: user.phone, pin: user.pin, device })).status).toBe(423);

    const token = await adminToken();
    const found = await request(app).post("/admin/api/users/search").set("Authorization", `Bearer ${token}`).send({ phone: user.phone });
    expect(found.body.account.locked).toBe(true);

    const res = await request(app).post("/admin/api/users/unlock").set("Authorization", `Bearer ${token}`).send({ phone: user.phone });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ unlocked: true });

    expect((await request(app).post("/auth/login").send({ phone: user.phone, pin: user.pin, device })).status).toBe(200);
  });

  it("voit et débloque aussi un compte bloqué sur son propre appareil", async () => {
    const user = await registerFreshUser();
    const device = { fingerprint: "fp-lock-test-0001", name: "T", platform: "web" };
    await request(app).post("/auth/login").send({ phone: user.phone, pin: user.pin, device }).expect(200);
    await lockByWrongPins(user.phone);

    const auth = { Authorization: `Bearer ${await adminToken()}` };
    const found = await request(app).post("/admin/api/users/search").set(auth).send({ phone: user.phone });
    expect(found.body.account.locked).toBe(true);
    const res = await request(app).post("/admin/api/users/unlock").set(auth).send({ phone: user.phone });
    expect(res.body).toEqual({ unlocked: true });
    await request(app).post("/auth/login").send({ phone: user.phone, pin: user.pin, device }).expect(200);
  });

  it("ne touche ni au PIN ni aux autres comptes", async () => {
    const a = await registerFreshUser();
    const b = await registerFreshUser();
    await lockByWrongPins(a.phone);
    await lockByWrongPins(b.phone);
    const before = await pool.query(`SELECT id, pin_hash FROM users ORDER BY id`);

    const token = await adminToken();
    await request(app).post("/admin/api/users/unlock").set("Authorization", `Bearer ${token}`).send({ phone: a.phone }).expect(200);

    const after = await pool.query(`SELECT id, pin_hash, pin_locked_until FROM users ORDER BY id`);
    for (let i = 0; i < after.rows.length; i++) expect(after.rows[i].pin_hash).toBe(before.rows[i].pin_hash);
    const bRow = after.rows.find((r) => r.id === b.body.user.id);
    expect(bRow.pin_locked_until).not.toBeNull(); // b reste bloqué
  });

  it("débloquer un numéro inconnu répond 404 ; un compte non bloqué répond unlocked=false", async () => {
    const user = await registerFreshUser();
    const token = await adminToken();
    expect((await request(app).post("/admin/api/users/unlock").set("Authorization", `Bearer ${token}`).send({ phone: "+237699123456" })).status).toBe(404);
    const res = await request(app).post("/admin/api/users/unlock").set("Authorization", `Bearer ${token}`).send({ phone: user.phone });
    expect(res.body).toEqual({ unlocked: false });
  });

  it("inscrit chaque action au journal, numéro masqué, sans aucun secret", async () => {
    const user = await registerFreshUser();
    await request(app).post("/admin/api/login").send({ password: "pas-le-bon-mot-de-passe" });
    const token = await adminToken();
    await request(app).post("/admin/api/users/search").set("Authorization", `Bearer ${token}`).send({ phone: user.phone });
    await request(app).post("/admin/api/users/search").set("Authorization", `Bearer ${token}`).send({ phone: "+237699123456" });
    await request(app).post("/admin/api/users/unlock").set("Authorization", `Bearer ${token}`).send({ phone: user.phone });

    const res = await request(app).get("/admin/api/journal").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    const entries = res.body.entries as Array<{ action: string; outcome: string | null; phoneMasked: string | null }>;
    expect(entries.map((e) => `${e.action}:${e.outcome ?? ""}`)).toEqual([
      "unlock:not_locked",
      "search:not_found",
      "search:found",
      "login:",
      "login_failed:",
    ]);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain(user.phone);
    expect(raw).not.toContain(PASSWORD);
    expect(raw).not.toContain("pas-le-bon-mot-de-passe");
    const db = JSON.stringify((await pool.query(`SELECT * FROM admin_actions`)).rows);
    expect(db).not.toContain(user.phone);
    expect(db).not.toContain(PASSWORD);
  });
});

describe("Espace administrateur : abonnements et revenus", () => {
  it("refuse l'accès sans jeton admin ou avec un jeton d'utilisateur", async () => {
    const user = await registerFreshUser();
    expect((await request(app).get("/admin/api/subscriptions")).status).toBe(401);
    expect(
      (await request(app).get("/admin/api/subscriptions").set("Authorization", `Bearer ${user.body.accessToken}`)).status,
    ).toBe(401);
  });

  it("affiche des zéros tant qu'aucun paiement n'existe", async () => {
    await registerFreshUser();
    const token = await adminToken();
    const res = await request(app).get("/admin/api/subscriptions").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.revenue.thisMonth).toEqual([]);
    expect(res.body.revenue.lastMonth).toEqual([]);
    expect(res.body.revenue.failedThisMonth).toBe(0);
    expect(res.body.byPlan.every((p: { total: number }) => p.total === 0)).toBe(true);
    expect(res.body.byPlan.map((p: { code: string }) => p.code)).toEqual(["standard", "premium"]);
  });

  it("compte abonnés, essais, offerts, échéances et revenus, sans rien de personnel", async () => {
    const a = await registerFreshUser();
    const b = await registerFreshUser();
    const c = await registerFreshUser();
    const d = await registerFreshUser();
    const e = await registerFreshUser();
    await pool.query(
      `INSERT INTO subscriptions (user_id, plan_code, status, current_period_end) VALUES
         ($1, 'premium',  'active',   now() + interval '3 days'),
         ($2, 'premium',  'trialing', now() + interval '20 days'),
         ($3, 'standard', 'courtesy', now() + interval '200 days'),
         ($4, 'standard', 'active',   now() - interval '2 days'),
         ($5, 'premium',  'active',   now() - interval '60 days')`,
      [a.body.user.id, b.body.user.id, c.body.user.id, d.body.user.id, e.body.user.id],
    );
    // Paiements : 2 payés ce mois, 1 payé il y a 2 mois (hors fenêtre), 1 échoué, 1 en attente.
    await pool.query(
      `INSERT INTO subscription_payments (user_id, plan_code, period, amount, currency, provider, idempotency_key, status, paid_at, created_at) VALUES
         ($1, 'premium',  'monthly', 2500, 'XAF', 'test', 'k1', 'paid', now(), now()),
         ($2, 'standard', 'monthly', 1000, 'XAF', 'test', 'k2', 'paid', now(), now()),
         ($1, 'premium',  'monthly', 2500, 'XAF', 'test', 'k3', 'paid', now() - interval '70 days', now() - interval '70 days'),
         ($2, 'standard', 'monthly', 1000, 'XAF', 'test', 'k4', 'failed', NULL, now()),
         ($2, 'standard', 'monthly', 1000, 'XAF', 'test', 'k5', 'pending', NULL, now())`,
      [a.body.user.id, d.body.user.id],
    );

    const token = await adminToken();
    const res = await request(app).get("/admin/api/subscriptions").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    const by = Object.fromEntries(res.body.byPlan.map((p: { code: string }) => [p.code, p]));
    expect(by.premium).toMatchObject({ paid: 1, trialing: 1, courtesy: 0, total: 2 }); // e, échu depuis longtemps, est retombé au Gratuit
    expect(by.standard).toMatchObject({ paid: 1, trialing: 0, courtesy: 1, total: 2 }); // d en délai de grâce
    expect(res.body.expiringIn7Days).toBe(1);
    expect(res.body.inGracePeriod).toBe(1);
    expect(res.body.revenue.thisMonth).toEqual([{ currency: "XAF", amount: 3500, count: 2 }]);
    expect(res.body.revenue.failedThisMonth).toBe(1);
    expect(res.body.revenue.pending).toBe(1);

    const raw = JSON.stringify(res.body);
    for (const u of [a, b, c, d, e]) {
      expect(raw).not.toContain(u.phone);
      expect(raw).not.toContain(u.body.user.id);
    }
  });
});

describe("Espace administrateur : santé du système", () => {
  it("refuse l'accès sans jeton admin ou avec un jeton d'utilisateur", async () => {
    const user = await registerFreshUser();
    expect((await request(app).get("/admin/api/health")).status).toBe(401);
    expect((await request(app).get("/admin/api/health").set("Authorization", `Bearer ${user.body.accessToken}`)).status).toBe(401);
  });

  it("donne l'état du serveur, de la base et des SMS, sans aucun secret", async () => {
    resetHealthMonitor();
    env.PILOT_INVITE_CODE = "582947";
    env.PILOT_INVITE_UNTIL = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    try {
      const user = await registerFreshUser(); // une demande de code + un envoi (capturé en test)
      const token = await adminToken();
      const res = await request(app).get("/admin/api/health").set("Authorization", `Bearer ${token}`);
      expect(res.status).toBe(200);
      const h = res.body;
      expect(h.database.ok).toBe(true);
      expect(h.database.migrations).toBeGreaterThanOrEqual(40);
      expect(h.sms.otpRequests24h).toBe(1);
      expect(h.sms.sinceStart.sent).toBe(1);
      expect(h.sms.pilotInvite.active).toBe(true);
      expect(h.errors.last24h).toBe(0);
      expect(["ok", "attention", "probleme"]).toContain(h.overall);

      const raw = JSON.stringify(h);
      for (const secret of [PASSWORD, "582947", env.JWT_ACCESS_SECRET, env.DATABASE_URL, user.phone]) {
        expect(raw).not.toContain(secret);
      }
    } finally {
      env.PILOT_INVITE_CODE = "";
      env.PILOT_INVITE_UNTIL = "";
    }
  });

  it("compte les erreurs serveur, adresse nettoyée de tout identifiant", async () => {
    resetHealthMonitor();
    recordServerError("INTERNAL_ERROR", "GET", "/api/transactions/3f2b8c1e-1234-4abc-9def-0123456789ab");
    const token = await adminToken();
    const h = (await request(app).get("/admin/api/health").set("Authorization", `Bearer ${token}`)).body;
    expect(h.errors.lastHour).toBe(1);
    expect(h.errors.last.where).toBe("GET /api/transactions/:id");
    expect(h.checks.errors).toBe("attention");
  });
});

describe("Espace administrateur : santé du système en période de test", () => {
  it("ne signale pas les SMS comme une alerte tant que le code d'invitation est actif", async () => {
    resetHealthMonitor();
    const token = await adminToken();
    const before = (await request(app).get("/admin/api/health").set("Authorization", `Bearer ${token}`)).body;
    expect(before.checks.sms).toBe("attention"); // mode console, hors période de test

    env.PILOT_INVITE_CODE = "582947";
    env.PILOT_INVITE_UNTIL = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    try {
      const during = (await request(app).get("/admin/api/health").set("Authorization", `Bearer ${token}`)).body;
      expect(during.checks.sms).toBe("ok");
      expect(during.sms.pilotInvite.active).toBe(true);
      expect(JSON.stringify(during)).not.toContain("582947");
    } finally {
      env.PILOT_INVITE_CODE = "";
      env.PILOT_INVITE_UNTIL = "";
    }
  });
});

describe("Retours des utilisateurs (Aide) et fenêtre Messages", () => {
  it("un utilisateur envoie un retour ; il faut être connecté", async () => {
    const user = await registerFreshUser();
    expect((await request(app).post("/api/feedback").send({ kind: "bug", message: "x" })).status).toBe(401);
    const res = await request(app)
      .post("/api/feedback")
      .set("Authorization", `Bearer ${user.body.accessToken}`)
      .send({ kind: "bug", message: "Le bouton ne marche pas" });
    expect(res.status).toBe(201);
    const bad = await request(app)
      .post("/api/feedback")
      .set("Authorization", `Bearer ${user.body.accessToken}`)
      .send({ kind: "autre", message: "" });
    expect(bad.status).toBe(400);
  });

  it("le retour est rattaché au compte du jeton, même si un autre identifiant est envoyé", async () => {
    const a = await registerFreshUser();
    const b = await registerFreshUser();
    await request(app)
      .post("/api/feedback")
      .set("Authorization", `Bearer ${a.body.accessToken}`)
      .send({ kind: "idee", message: "Idée", userId: b.body.user.id })
      .expect(201);
    const { rows } = await pool.query(`SELECT user_id FROM feedback`);
    expect(rows).toEqual([{ user_id: a.body.user.id }]);
  });

  it("l'admin voit les retours : numéro masqué, ou entier seulement si la personne l'accepte", async () => {
    const a = await registerFreshUser();
    const b = await registerFreshUser();
    await request(app).post("/api/feedback").set("Authorization", `Bearer ${a.body.accessToken}`)
      .send({ kind: "question", message: "Comment exporter ?" }).expect(201);
    await request(app).post("/api/feedback").set("Authorization", `Bearer ${b.body.accessToken}`)
      .send({ kind: "bug", message: "Écran blanc", contactOk: true }).expect(201);

    expect((await request(app).get("/admin/api/feedback")).status).toBe(401);
    expect((await request(app).get("/admin/api/feedback").set("Authorization", `Bearer ${a.body.accessToken}`)).status).toBe(401);

    const token = await adminToken();
    const res = await request(app).get("/admin/api/feedback").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ nouveau: 2, traite: 0, bug: 1, question: 1, idee: 0 });
    const byMsg = Object.fromEntries(res.body.items.map((i: { message: string }) => [i.message, i]));
    expect(byMsg["Comment exporter ?"].phone).not.toBe(a.phone);
    expect(byMsg["Comment exporter ?"].phone).toMatch(/•/);
    expect(byMsg["Écran blanc"].phone).toBe(b.phone);
    expect(JSON.stringify(res.body)).not.toContain(a.phone);
    expect(JSON.stringify(res.body)).not.toContain(a.body.user.id);
  });

  it("la version de l'application accompagne le retour ; absente ou illisible, le retour passe quand même", async () => {
    const user = await registerFreshUser();
    const envoyer = (message: string, appVersion?: unknown) =>
      request(app).post("/api/feedback").set("Authorization", `Bearer ${user.body.accessToken}`)
        .send({ kind: "bug", message, appVersion }).expect(201);
    await envoyer("avec", "0.9");
    await envoyer("correction", "1.1.2");
    await envoyer("sans");
    await envoyer("illisible", "<b>9</b>");

    const token = await adminToken();
    const res = await request(app).get("/admin/api/feedback").set("Authorization", `Bearer ${token}`);
    const versions = Object.fromEntries(res.body.items.map((i: { message: string; appVersion: string | null }) => [i.message, i.appVersion]));
    expect(versions).toEqual({ avec: "0.9", correction: "1.1.2", sans: null, illisible: null });
  });

  it("l'admin marque un retour traité, c'est inscrit au journal ; les utilisateurs ne le peuvent pas", async () => {
    const user = await registerFreshUser();
    await request(app).post("/api/feedback").set("Authorization", `Bearer ${user.body.accessToken}`)
      .send({ kind: "bug", message: "Souci" }).expect(201);
    const { rows } = await pool.query<{ id: string }>(`SELECT id FROM feedback`);
    const id = rows[0]!.id;

    expect((await request(app).post(`/admin/api/feedback/${id}/status`).set("Authorization", `Bearer ${user.body.accessToken}`).send({ status: "traite" })).status).toBe(401);

    const token = await adminToken();
    const res = await request(app).post(`/admin/api/feedback/${id}/status`).set("Authorization", `Bearer ${token}`).send({ status: "traite" });
    expect(res.status).toBe(200);
    const list = (await request(app).get("/admin/api/feedback?status=nouveau").set("Authorization", `Bearer ${token}`)).body;
    expect(list.items).toHaveLength(0);
    expect(list.summary.traite).toBe(1);

    const unknown = await request(app).post("/admin/api/feedback/3f2b8c1e-1234-4abc-9def-0123456789ab/status").set("Authorization", `Bearer ${token}`).send({ status: "traite" });
    expect(unknown.status).toBe(404);

    const journal = (await request(app).get("/admin/api/journal").set("Authorization", `Bearer ${token}`)).body.entries;
    expect(journal[0]).toMatchObject({ action: "feedback_status", outcome: "traite" });
    expect(JSON.stringify(journal)).not.toContain(user.phone);
  });
});

describe("Aide : conversations entre une personne et l'équipe", () => {
  const as = (t: string) => ({ Authorization: `Bearer ${t}` });
  const ecrire = async (t: string, body: object = {}) =>
    (await request(app).post("/api/feedback").set(as(t)).send({ kind: "question", message: "Comment faire ?", ...body }).expect(201)).body.id as string;
  const lire = async (t: string) => (await request(app).get("/api/feedback").set(as(t)).expect(200)).body.items;

  it("réponse de l'équipe : signalée, lue, puis une suite remet la conversation à traiter", async () => {
    const user = (await registerFreshUser()).body.accessToken;
    const token = await adminToken();
    const id = await ecrire(user);
    expect(await lire(user)).toMatchObject([{ id, unread: false, handled: false, announcement: null, messages: [] }]);

    await request(app).post(`/admin/api/feedback/${id}/reply`).set(as(token)).send({ message: "  Ouvrez Comptes. ", seen: 0 }).expect(201);
    const [recu] = await lire(user);
    expect(recu).toMatchObject({ unread: true, handled: true, messages: [{ author: "equipe", message: "Ouvrez Comptes." }] });
    expect(new Date(recu.messages[0].createdAt).getTime()).toBeGreaterThan(Date.now() - 60_000);

    const lu = await request(app).post(`/api/feedback/${id}/read`).set(as(user)).send({}).expect(200);
    expect(lu.body.item.unread).toBe(false);
    expect((await lire(user))[0].unread).toBe(false);

    const suite = await request(app).post(`/api/feedback/${id}/messages`).set(as(user)).send({ message: "Merci, et ensuite ?" }).expect(201);
    expect(suite.body.item.messages.map((m: { author: string }) => m.author)).toEqual(["equipe", "user"]);
    const liste = (await request(app).get("/admin/api/feedback?status=nouveau").set(as(token))).body;
    expect(liste.items[0].messages[1]).toMatchObject({ author: "user", message: "Merci, et ensuite ?" });

    const journal = (await request(app).get("/admin/api/journal").set(as(token))).body.entries;
    expect(journal[0]).toMatchObject({ action: "feedback_reply" });
    expect(JSON.stringify(journal)).not.toContain("Ouvrez Comptes");
  });

  it("l'équipe ne peut pas répondre sans avoir vu le dernier message", async () => {
    const user = (await registerFreshUser()).body.accessToken;
    const token = await adminToken();
    const id = await ecrire(user);
    await request(app).post(`/api/feedback/${id}/messages`).set(as(user)).send({ message: "J'ajoute un détail" }).expect(201);
    const refus = await request(app).post(`/admin/api/feedback/${id}/reply`).set(as(token)).send({ message: "Réponse", seen: 0 });
    expect(refus.status).toBe(409);
    expect(await lire(user)).toMatchObject([{ unread: false, handled: false, messages: [{ author: "user" }] }]);
    await request(app).post(`/admin/api/feedback/${id}/reply`).set(as(token)).send({ message: "Réponse", seen: 1 }).expect(201);
  });

  it("personne ne lit ni n'écrit dans la conversation d'un autre, et seul l'admin répond", async () => {
    const a = (await registerFreshUser()).body.accessToken;
    const b = (await registerFreshUser()).body.accessToken;
    const id = await ecrire(a);
    expect(await lire(b)).toEqual([]);
    expect((await request(app).get("/api/feedback")).status).toBe(401);
    expect((await request(app).post(`/api/feedback/${id}/read`).set(as(b)).send({})).status).toBe(404);
    expect((await request(app).post(`/api/feedback/${id}/messages`).set(as(b)).send({ message: "x" })).status).toBe(404);
    expect((await request(app).post(`/api/feedback/pas-un-id/read`).set(as(a)).send({})).status).toBe(404);
    expect((await request(app).post(`/admin/api/feedback/${id}/reply`).set(as(a)).send({ message: "x", seen: 0 })).status).toBe(401);
    const token = await adminToken();
    expect((await request(app).post(`/admin/api/feedback/${id}/reply`).set(as(token)).send({ message: " ", seen: 0 })).status).toBe(400);
    expect((await request(app).post("/admin/api/feedback/3f2b8c1e-1234-4abc-9def-0123456789ab/reply").set(as(token)).send({ message: "x", seen: 0 })).status).toBe(404);
    expect((await lire(a))[0].messages).toEqual([]);
  });

  it("répondre à une annonce : son titre suit le message ; annonce inconnue, le message passe quand même", async () => {
    const user = (await registerFreshUser()).body.accessToken;
    const token = await adminToken();
    const annonce = (await request(app).post("/admin/api/announcements").set(as(token)).send({ title: "Budget plus simple", message: "Votre avis ?" }).expect(201)).body.id;
    await ecrire(user, { message: "lié", announcementId: annonce });
    await ecrire(user, { message: "inconnue", announcementId: "3f2b8c1e-1234-4abc-9def-0123456789ab" });
    await ecrire(user, { message: "illisible", announcementId: "x" });
    const attendu = { "lié": { title: "Budget plus simple" }, inconnue: null, illisible: null };
    const parMessage = (items: { message: string; announcement: unknown }[]) => Object.fromEntries(items.map((i) => [i.message, i.announcement]));
    expect(parMessage(await lire(user))).toEqual(attendu);
    expect(parMessage((await request(app).get("/admin/api/feedback").set(as(token))).body.items)).toEqual(attendu);
  });
});

describe("Annonces dans l'application", () => {
  it("l'admin publie une annonce, les utilisateurs connectés la voient, puis plus après l'arrêt", async () => {
    const user = await registerFreshUser();
    const token = await adminToken();

    expect((await request(app).post("/admin/api/announcements").send({ message: "x" })).status).toBe(401);
    expect((await request(app).post("/admin/api/announcements").set("Authorization", `Bearer ${user.body.accessToken}`).send({ message: "x" })).status).toBe(401);
    expect((await request(app).get("/api/announcements")).status).toBe(401);

    const created = await request(app).post("/admin/api/announcements").set("Authorization", `Bearer ${token}`)
      .send({ message: "Maintenance ce soir de 22 h à 23 h.", level: "maintenance", days: 1 });
    expect(created.status).toBe(201);
    expect(created.body.active).toBe(true);

    const seen = await request(app).get("/api/announcements").set("Authorization", `Bearer ${user.body.accessToken}`);
    expect(seen.body.announcements).toEqual([{ id: created.body.id, message: "Maintenance ce soir de 22 h à 23 h.", level: "maintenance" }]);

    expect((await request(app).post(`/admin/api/announcements/${created.body.id}/stop`).set("Authorization", `Bearer ${token}`).send({})).status).toBe(200);
    expect((await request(app).post(`/admin/api/announcements/${created.body.id}/stop`).set("Authorization", `Bearer ${token}`).send({})).status).toBe(404);
    const after = await request(app).get("/api/announcements").set("Authorization", `Bearer ${user.body.accessToken}`);
    expect(after.body.announcements).toEqual([]);

    const journal = (await request(app).get("/admin/api/journal").set("Authorization", `Bearer ${token}`)).body.entries;
    expect(journal.slice(0, 2).map((e: { action: string }) => e.action)).toEqual(["announcement_stop", "announcement_create"]);
  });

  it("refuse un message vide ou trop long, et une durée hors limites", async () => {
    const token = await adminToken();
    for (const body of [{ message: "" }, { message: "a".repeat(281) }, { message: "ok", days: 0 }, { message: "ok", days: 31 }, { message: "ok", level: "urgent" }]) {
      expect((await request(app).post("/admin/api/announcements").set("Authorization", `Bearer ${token}`).send(body)).status).toBe(400);
    }
  });

  it("une annonce programmée reste invisible, se modifie, puis apparaît d'elle-même", async () => {
    const user = await registerFreshUser();
    const token = await adminToken();
    const post = (path: string, body: object) =>
      request(app).post(`/admin/api/announcements${path}`).set("Authorization", `Bearer ${token}`).send(body);
    const seen = async () =>
      (await request(app).get("/api/announcements").set("Authorization", `Bearer ${user.body.accessToken}`)).body.announcements;

    const startsAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const created = await post("", { message: "Bonne année", days: 3, startsAt });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ startsAt, days: 3, active: false, scheduled: true });
    expect(await seen()).toEqual([]);

    expect((await request(app).post(`/admin/api/announcements/${created.body.id}`).send({ message: "x" })).status).toBe(401);
    const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
    const edited = await post(`/${created.body.id}`, { message: "Bonne année à tous", days: 1, startsAt: inAnHour });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ id: created.body.id, message: "Bonne année à tous", startsAt: inAnHour, days: 1, scheduled: true });

    // L'heure passe : visible sans aucune action, et plus modifiable.
    await pool.query(`UPDATE announcements SET starts_at = starts_at - interval '2 hours', ends_at = ends_at - interval '2 hours'`);
    expect((await seen()).map((a: { message: string }) => a.message)).toEqual(["Bonne année à tous"]);
    expect((await post(`/${created.body.id}`, { message: "Trop tard" })).status).toBe(409);

    const journal = (await request(app).get("/admin/api/journal").set("Authorization", `Bearer ${token}`)).body.entries;
    expect(journal[0].action).toBe("announcement_update");
  });

  it("une annonce programmée peut être annulée ou publiée tout de suite, et l'admin voit la plus proche en tête", async () => {
    const user = await registerFreshUser();
    const token = await adminToken();
    const post = (path: string, body: object) =>
      request(app).post(`/admin/api/announcements${path}`).set("Authorization", `Bearer ${token}`).send(body);
    const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
    await post("", { message: "En cours" });
    const far = await post("", { message: "Loin", startsAt: inDays(9) });
    const near = await post("", { message: "Proche", startsAt: inDays(1) });
    const list = async () =>
      (await request(app).get("/admin/api/announcements").set("Authorization", `Bearer ${token}`)).body.announcements as { message: string }[];
    expect((await list()).map((a) => a.message)).toEqual(["Proche", "Loin", "En cours"]);

    expect((await post(`/${near.body.id}/stop`, {})).status).toBe(200);
    expect((await post(`/${near.body.id}`, { message: "Encore" })).status).toBe(409);
    const now = await post(`/${far.body.id}`, { message: "Loin, avancée" });
    expect(now.body).toMatchObject({ active: true, scheduled: false });
    const seen = await request(app).get("/api/announcements").set("Authorization", `Bearer ${user.body.accessToken}`);
    expect(seen.body.announcements.map((a: { message: string }) => a.message)).toEqual(["Loin, avancée", "En cours"]);
  });

  it("refuse une date de publication passée, trop lointaine ou illisible", async () => {
    const token = await adminToken();
    for (const startsAt of [new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() + 400 * 86_400_000).toISOString(), "demain", "2027-01-01T08:00"]) {
      const res = await request(app).post("/admin/api/announcements").set("Authorization", `Bearer ${token}`).send({ message: "ok", startsAt });
      expect(res.status).toBe(400);
    }
  });

  it("une annonce de fête porte un titre et un décor, qu'on peut changer avant l'heure", async () => {
    const user = await registerFreshUser();
    const token = await adminToken();
    const post = (path: string, body: object) =>
      request(app).post(`/admin/api/announcements${path}`).set("Authorization", `Bearer ${token}`).send(body);
    const fete = { message: "Santé et réussite.", level: "fete", title: "🎉 Bonne année 2027 !", decor: "fleurs" };

    // Une fête a un titre et un décor ; les autres annonces n'ont jamais de décor.
    for (const bad of [{ ...fete, title: undefined }, { ...fete, title: "  " }, { ...fete, title: "a".repeat(41) }, { ...fete, decor: undefined }, { ...fete, decor: "neige" }, { ...fete, level: "info" }]) {
      expect((await post("", bad)).status).toBe(400);
    }

    // Information et maintenance : le titre seul.
    for (const level of ["info", "maintenance"]) {
      const t = await post("", { message: "Texte", level, title: "Un titre" });
      expect(t.body).toMatchObject({ level, title: "Un titre" });
      const vu = await request(app).get("/api/announcements").set("Authorization", `Bearer ${user.body.accessToken}`);
      expect(vu.body.announcements).toEqual([{ id: t.body.id, message: "Texte", level, title: "Un titre" }]);
      await post(`/${t.body.id}/stop`, {});
    }

    const startsAt = new Date(Date.now() + 86_400_000).toISOString();
    const plain = await post("", { message: "Bonne année", startsAt });
    expect(plain.body).not.toHaveProperty("decor");
    // L'annonce ordinaire déjà programmée devient une fête, change de décor, puis paraît.
    expect((await post(`/${plain.body.id}`, { ...fete, startsAt })).body).toMatchObject({ title: fete.title, decor: "fleurs", scheduled: true });
    expect((await post(`/${plain.body.id}`, { ...fete, decor: "guirlande" })).status).toBe(200);
    const seen = await request(app).get("/api/announcements").set("Authorization", `Bearer ${user.body.accessToken}`);
    expect(seen.body.announcements).toEqual([{ id: plain.body.id, ...fete, decor: "guirlande" }]);
  });

  it("une annonce terminée n'est plus montrée", async () => {
    const user = await registerFreshUser();
    await pool.query(`INSERT INTO announcements (message, starts_at, ends_at) VALUES ('Ancienne', now() - interval '3 days', now() - interval '1 day')`);
    const res = await request(app).get("/api/announcements").set("Authorization", `Bearer ${user.body.accessToken}`);
    expect(res.body.announcements).toEqual([]);
  });
});

describe("Statistiques d'usage anonymes", () => {
  it("compte les personnes par module, sans montant, libellé ni identifiant", async () => {
    const a = await registerFreshUser();
    const b = await registerFreshUser();
    await registerFreshUser();
    for (const u of [a, b]) {
      await request(app).post("/api/transactions").set("Authorization", `Bearer ${u.body.accessToken}`)
        .send({ type: "depense", category: "Alimentation", amount: 4321987, occurredOn: "2026-12-01", method: "Espèces", note: "Libellé privé" })
        .expect(201);
    }
    expect((await request(app).get("/admin/api/usage")).status).toBe(401);
    expect((await request(app).get("/admin/api/usage").set("Authorization", `Bearer ${a.body.accessToken}`)).status).toBe(401);

    const token = await adminToken();
    const res = await request(app).get("/admin/api/usage").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.registered).toBe(3);
    const ops = res.body.modules.find((m: { code: string }) => m.code === "operations");
    expect(ops).toMatchObject({ users: 2, last30Days: 2 });
    const tontine = res.body.modules.find((m: { code: string }) => m.code === "tontine");
    expect(tontine).toMatchObject({ users: 0, last30Days: 0 });
    for (const m of res.body.modules) expect(Object.keys(m).sort()).toEqual(["code", "last30Days", "name", "users"]);

    const raw = JSON.stringify(res.body);
    expect(raw).not.toMatch(/4321987|4 321 987|Libellé privé|Alimentation/);
    for (const u of [a, b]) {
      expect(raw).not.toContain(u.phone);
      expect(raw).not.toContain(u.body.user.id);
    }
  });
});

describe("Sécurité", () => {
  it("compte connexions refusées et blocages, sans numéro, IP ni code d'invitation", async () => {
    const user = await registerFreshUser();
    const device = { fingerprint: "fp-sec-test-0001", name: "T", platform: "web" };
    for (let i = 0; i < 5; i++) await request(app).post("/auth/login").send({ phone: user.phone, pin: "000111", device });
    await request(app).post("/admin/api/login").send({ password: "pas-le-bon-mot-de-passe" });
    env.PILOT_INVITE_CODE = "582947";
    env.PILOT_INVITE_UNTIL = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    try {
      expect((await request(app).get("/admin/api/security")).status).toBe(401);
      expect((await request(app).get("/admin/api/security").set("Authorization", `Bearer ${user.body.accessToken}`)).status).toBe(401);
      const token = await adminToken();
      const res = await request(app).get("/admin/api/security").set("Authorization", `Bearer ${token}`);
      expect(res.status).toBe(200);
      const d = res.body;
      expect(d.userLogins.failed24h).toBe(5);
      expect(d.lockedNow).toBe(1);
      expect(d.events.account_locked_temporarily.last24h).toBe(1);
      expect(d.admin.failedLogins24h).toBe(1);
      expect(d.admin.logins7Days).toBe(1);
      expect(d.pilotInvite.active).toBe(true);
      const raw = JSON.stringify(d);
      for (const secret of ["582947", user.phone, user.body.user.id, PASSWORD, "127.0.0.1", "::ffff"]) expect(raw).not.toContain(secret);
    } finally {
      env.PILOT_INVITE_CODE = "";
      env.PILOT_INVITE_UNTIL = "";
    }
  });
});
