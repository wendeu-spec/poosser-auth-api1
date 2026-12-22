import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app, resetDb, registerFreshUser } from "./helpers.js";
import { env } from "../src/config/env.js";

/**
 * Tontine en pause (TONTINE_ENABLED=false) : invisible et refusée en écriture,
 * mais rien n'est effacé et aucun solde ne bouge.
 */
const setEnabled = (on: boolean) => {
  (env as { TONTINE_ENABLED: boolean }).TONTINE_ENABLED = on;
};
const auth = (access: string) => ({ Authorization: `Bearer ${access}` });

beforeEach(resetDb);
afterEach(() => setEnabled(true));

async function userWithPaidTontine() {
  const { body } = await registerFreshUser();
  const access = body.accessToken as string;
  const accounts = await request(app).get("/api/accounts").set(auth(access)).expect(200);
  const cash = accounts.body.accounts[0].id as string;
  await request(app).post("/api/transactions").set(auth(access))
    .send({ type: "revenu", category: "Salaire", amount: 100_000, occurredOn: "2026-11-01", method: "Espèces", accountId: cash })
    .expect(201);
  const created = await request(app).post("/api/tontines").set(auth(access))
    .send({ name: "Njangi", contributionAmount: 10_000, frequency: "mensuelle", members: ["Awa", "Bella"], myMemberPosition: 1 })
    .expect(201);
  const { id, members } = created.body.tontine;
  await request(app).post(`/api/tontines/${id}/contributions`).set(auth(access))
    .send({ memberId: members[0].id, paid: true, accountId: cash }).expect(200);
  return { access, id: id as string, memberId: members[1].id as string };
}

describe("Tontine en pause", () => {
  it("cache les groupes, garde les soldes, puis rend tout au retour", async () => {
    const { access, id } = await userWithPaidTontine();
    const read = (path: string) => request(app).get(path).set(auth(access)).expect(200).then((r) => r.body);
    const before = { accounts: await read("/api/accounts"), transfers: await read("/api/transfers"), tx: await read("/api/transactions") };
    const group = (await read("/api/tontines")).tontines[0];

    setEnabled(false);
    expect(await read("/api/tontines")).toEqual({ tontines: [], enabled: false, paused: 1 });
    expect({ accounts: await read("/api/accounts"), transfers: await read("/api/transfers"), tx: await read("/api/transactions") }).toEqual(before);

    setEnabled(true);
    const back = await read("/api/tontines");
    expect(back.enabled).toBe(true);
    expect(back.tontines).toEqual([group]);
    expect(group.id).toBe(id);
  });

  it("refuse toute autre route avec TONTINE_PAUSED", async () => {
    const { access, id, memberId } = await userWithPaidTontine();
    setEnabled(false);
    const calls = [
      request(app).get(`/api/tontines/${id}`),
      request(app).post("/api/tontines").send({ name: "X", contributionAmount: 1, frequency: "mensuelle", members: ["A", "B"] }),
      request(app).patch(`/api/tontines/${id}`).send({ name: "Y" }),
      request(app).post(`/api/tontines/${id}/contributions`).send({ memberId, paid: true }),
      request(app).post(`/api/tontines/${id}/close-round`).send({}),
      request(app).post(`/api/tontines/${id}/caisse/versements`).send({ amount: 1 }),
      request(app).delete(`/api/tontines/${id}`),
    ];
    for (const call of calls) {
      const res = await call.set(auth(access));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("TONTINE_PAUSED");
    }
  });

  it("exige toujours d'être connecté", async () => {
    setEnabled(false);
    await request(app).get("/api/tontines").expect(401);
    await request(app).post("/api/tontines").send({}).expect(401);
  });
});
