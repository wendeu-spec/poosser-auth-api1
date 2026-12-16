import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { pool } from "../src/db/pool.js";
import { app, resetDb, registerFreshUser } from "./helpers.js";

/**
 * Paramètres → « Supprimer mon compte » (POST /auth/delete-account).
 *
 * Ce que ces tests verrouillent :
 *   - rien ne part sans le bon PIN ET le mot SUPPRIMER ;
 *   - un compte bien rempli (tontine avec caisse et secours, épargne,
 *     virements avec frais, projet et rubriques, favoris, agenda, budgets,
 *     catégories, avis) part entièrement, sans buter sur les liens internes ;
 *   - il ne reste aucune ligne au nom du compte, dans aucune table ;
 *   - les autres utilisateurs ne perdent rien ;
 *   - le numéro peut ensuite recréer un compte neuf, vide.
 */

beforeEach(resetDb);

const auth = (access: string) => ({ Authorization: `Bearer ${access}` });
const ok = (res: request.Response) => {
  if (res.status >= 300) throw new Error(`${(res as any).req?.method} ${(res as any).req?.path} → ${res.status} ${JSON.stringify(res.body)}`);
  return res;
};

async function remplir(access: string) {
  const accounts = (await request(app).get("/api/accounts").set(auth(access)).expect(200)).body.accounts as Array<{
    id: string;
    name: string;
  }>;
  const especes = accounts.find((a) => a.name === "Espèces")!;
  const momo = ok(
    await request(app).post("/api/accounts").set(auth(access)).send({ name: "MoMo", type: "mobile_money" }),
  ).body.account;

  ok(
    await request(app).post("/api/transactions").set(auth(access)).send({
      type: "revenu", category: "Salaire", amount: 900_000, occurredOn: "2026-11-01", method: "Espèces", accountId: especes.id,
    }),
  );
  ok(
    await request(app).post("/api/transactions").set(auth(access)).send({
      type: "depense", category: "Alimentation", amount: 5_000, fee: 100, occurredOn: "2026-11-02", method: "Espèces", accountId: especes.id,
    }),
  );
  ok(
    await request(app).post("/api/transfers").set(auth(access)).send({
      fromAccountId: especes.id, toAccountId: momo.id, amount: 50_000, fee: 500, occurredOn: "2026-11-03",
    }),
  );

  // Tontine avec caisse : cotisation (virement vers la cagnotte), cotisation
  // sociale (virement vers la caisse), puis un secours sorti de la caisse.
  const t = ok(
    await request(app).post("/api/tontines").set(auth(access)).send({
      name: "COEUR JOYEUX", contributionAmount: 50_000, frequency: "mensuelle", members: ["Awa", "Bello", "Moi"],
      myMemberPosition: 3, solidarityAmount: 20_000,
    }),
  ).body.tontine;
  ok(
    await request(app).post(`/api/tontines/${t.id}/contributions`).set(auth(access)).send({
      memberId: t.members[2].id, paid: true, accountId: especes.id, occurredOn: "2026-11-05",
    }),
  );
  ok(
    await request(app).post(`/api/tontines/${t.id}/caisse/versements`).set(auth(access)).send({
      amount: 60_000, motif: "Autre", accountId: especes.id, occurredOn: "2026-11-06",
    }),
  );
  ok(
    await request(app).post(`/api/tontines/${t.id}/caisse/secours`).set(auth(access)).send({
      amount: 10_000, memberId: t.members[2].id, motif: "Maladie", accountId: especes.id, occurredOn: "2026-11-12",
    }),
  );

  // Épargne rattachée à un compte, avec un versement.
  const goal = ok(
    await request(app).post("/api/savings-goals").set(auth(access)).send({
      name: "Fonds d'urgence", targetAmount: 500_000, deadline: "2027-06-30", accountId: momo.id,
    }),
  ).body.goal ?? null;
  if (goal?.id) {
    ok(
      await request(app).post(`/api/savings-goals/${goal.id}/contributions`).set(auth(access)).send({
        amount: 10_000, occurredOn: "2026-11-06",
      }),
    );
  }

  // Projet, rubrique, opération de projet, favori.
  const project = ok(await request(app).post("/api/projects").set(auth(access)).send({ name: "Maison" })).body.project;
  const rubrique = ok(
    await request(app).post(`/api/projects/${project.id}/rubriques`).set(auth(access)).send({ name: "Ciment" }),
  ).body.rubrique;
  ok(
    await request(app).post("/api/transactions").set(auth(access)).send({
      type: "depense", amount: 20_000, occurredOn: "2026-11-07", method: "Espèces", accountId: especes.id,
      projectId: project.id, rubriqueId: rubrique.id,
    }),
  );
  ok(
    await request(app).post("/api/transaction-favorites").set(auth(access)).send({
      label: "Ciment", type: "depense", amount: 20_000, method: "Espèces", projectId: project.id, rubriqueId: rubrique.id,
    }),
  );

  ok(await request(app).post("/api/categories").set(auth(access)).send({ name: "Église" }));
  ok(await request(app).post("/api/budgets").set(auth(access)).send({ category: "Alimentation", monthlyLimit: 60_000 }));
  ok(
    await request(app).post("/api/planner-events").set(auth(access)).send({
      title: "Loyer", eventDate: "2026-12-30", eventTime: "09:00", durationMinutes: 30, type: "depense",
      category: "Logement", amount: 75_000, accountId: especes.id,
    }),
  );
  ok(await request(app).post("/api/feedback").set(auth(access)).send({ kind: "bug", message: "Petit souci" }));
}

/** Toutes les tables qui ont une colonne user_id, et combien de lignes y portent ce compte. */
async function lignesRestantes(userId: string) {
  const tables = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'user_id'`,
  );
  const restes: Record<string, number> = {};
  for (const { table_name } of tables.rows) {
    const r = await pool.query(`SELECT count(*)::int AS n FROM "${table_name}" WHERE user_id = $1`, [userId]);
    if (r.rows[0].n > 0) restes[table_name] = r.rows[0].n;
  }
  const u = await pool.query(`SELECT count(*)::int AS n FROM users WHERE id = $1`, [userId]);
  if (u.rows[0].n > 0) restes["users"] = u.rows[0].n;
  return restes;
}

describe("POST /auth/delete-account", () => {
  it("supprime un compte bien rempli, sans laisser une seule ligne à son nom", async () => {
    const { phone, body } = await registerFreshUser();
    const userId = body.user.id as string;
    await remplir(body.accessToken);
    expect(Object.keys(await lignesRestantes(userId)).length).toBeGreaterThan(10);

    const res = await request(app)
      .post("/auth/delete-account")
      .set(auth(body.accessToken))
      .send({ pin: "482913", confirmation: "SUPPRIMER" })
      .expect(200);
    expect(res.body).toEqual({ deleted: true });

    expect(await lignesRestantes(userId)).toEqual({});
    const traces = await pool.query(
      `SELECT (SELECT count(*) FROM otp_challenges WHERE phone_e164 = $1)::int
            + (SELECT count(*) FROM login_attempts WHERE phone_e164 = $1)::int AS n`,
      [phone],
    );
    expect(traces.rows[0].n).toBe(0);
  });

  it("ne touche à rien chez les autres utilisateurs", async () => {
    const a = await registerFreshUser();
    const b = await registerFreshUser();
    await remplir(a.body.accessToken);
    await remplir(b.body.accessToken);
    const avant = await lignesRestantes(b.body.user.id);

    await request(app)
      .post("/auth/delete-account")
      .set(auth(a.body.accessToken))
      .send({ pin: "482913", confirmation: "SUPPRIMER" })
      .expect(200);

    expect(await lignesRestantes(b.body.user.id)).toEqual(avant);
    await request(app).get("/api/transactions").set(auth(b.body.accessToken)).expect(200);
  });

  it("refuse un mauvais PIN, et le compte reste intact", async () => {
    const { body } = await registerFreshUser();
    await remplir(body.accessToken);
    const avant = await lignesRestantes(body.user.id);

    const res = await request(app)
      .post("/auth/delete-account")
      .set(auth(body.accessToken))
      .send({ pin: "000000", confirmation: "SUPPRIMER" })
      .expect(401);
    expect(res.body.error.code).toBe("INVALID_CREDENTIALS");
    const apres = await lignesRestantes(body.user.id);
    // Seul le journal de sécurité peut bouger (essai raté) ; les données, non.
    delete avant["security_events"];
    delete apres["security_events"];
    delete apres["login_attempts"];
    expect(apres).toEqual(avant);
  });

  it("refuse sans le mot SUPPRIMER", async () => {
    const { body } = await registerFreshUser();
    for (const confirmation of [undefined, "", "supprimer", "OUI"]) {
      await request(app)
        .post("/auth/delete-account")
        .set(auth(body.accessToken))
        .send({ pin: "482913", confirmation })
        .expect(400);
    }
    await request(app).get("/auth/me").set(auth(body.accessToken)).expect(200);
  });

  it("exige d'être connecté", async () => {
    await request(app).post("/auth/delete-account").send({ pin: "482913", confirmation: "SUPPRIMER" }).expect(401);
  });

  it("après suppression : plus de connexion possible, et le numéro peut recréer un compte vide", async () => {
    const { phone, device, body } = await registerFreshUser();
    await remplir(body.accessToken);
    await request(app)
      .post("/auth/delete-account")
      .set(auth(body.accessToken))
      .send({ pin: "482913", confirmation: "SUPPRIMER" })
      .expect(200);

    await request(app).post("/auth/login").send({ phone, pin: "482913", device }).expect(401);
    await request(app).post("/auth/refresh").send({ refreshToken: body.refreshToken }).expect(401);

    // Le délai anti-abus entre deux codes envoyés au même numéro (1 minute)
    // s'applique toujours : on le fait passer, comme si l'utilisateur attendait.
    await pool.query(`DELETE FROM rate_limit_buckets`);
    const again = await registerFreshUser({ phone });
    expect(again.body.user.id).not.toBe(body.user.id);
    const tx = await request(app).get("/api/transactions").set(auth(again.body.accessToken)).expect(200);
    expect(tx.body.transactions).toHaveLength(0);
  });
});
