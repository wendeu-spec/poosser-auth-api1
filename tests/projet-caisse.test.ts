import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app, resetDb, registerFreshUser } from "./helpers.js";

/**
 * Caisse d'un projet (migrations/050) : sortir l'argent d'un compte pour
 * alimenter un projet, sans jamais le compter deux fois.
 */
beforeEach(resetDb);

const D = "2026-12-01";
async function setup() {
  const { body } = await registerFreshUser();
  const H = { Authorization: `Bearer ${body.accessToken as string}` };
  const post = (u: string, b: object) => request(app).post(`/api/${u}`).set(H).send(b);
  const get = async (u: string) => (await request(app).get(`/api/${u}`).set(H).expect(200)).body;
  const bank = (await post("accounts", { name: "Banque", type: "banque", openingBalance: 500000 }).expect(201)).body.account.id as string;
  const project = (await post("projects", { name: "Maison" }).expect(201)).body.project.id as string;
  const move = (sens: string, amount: number, x: object = {}) =>
    post(`projects/${project}/caisse/${sens}`, { accountId: bank, amount, occurredOn: D, ...x });
  const spend = (accountId: string, amount: number, x: object = {}) =>
    post("transactions", { type: "depense", amount, occurredOn: D, method: "Espèces", accountId, projectId: project, ...x });
  const bal = async (id: string) =>
    Number((await get("accounts")).accounts.find((a: { id: string }) => a.id === id).balance);
  return { H, post, get, bank, project, move, spend, bal };
}

describe("caisse d'un projet", () => {
  it("alimente sans créer de dépense, puis compte la dépense une seule fois", async () => {
    const s = await setup();
    const res = await s.move("alimenter", 300000).expect(201);
    const caisse = res.body.project.caisse_account_id as string;
    expect([await s.bal(s.bank), await s.bal(caisse)]).toEqual([200000, 300000]);
    expect((await s.get("transactions")).transactions).toHaveLength(0);
    let p = (await s.get(`projects/${s.project}`)).project;
    expect([Number(p.total_in), Number(p.total_out)]).toEqual([0, 0]);

    await s.spend(caisse, 120000).expect(201);
    expect([await s.bal(s.bank), await s.bal(caisse)]).toEqual([200000, 180000]);
    p = (await s.get(`projects/${s.project}`)).project;
    expect(Number(p.total_out)).toBe(120000);

    // Une seule caisse par projet ; l'argent non utilisé revient au compte.
    expect((await s.move("alimenter", 1000).expect(201)).body.project.caisse_account_id).toBe(caisse);
    await s.move("rendre", 181000).expect(201);
    expect([await s.bal(s.bank), await s.bal(caisse)]).toEqual([380000, 0]);
  });

  it("n'entame ni un compte vide ni l'argent réservé à l'épargne", async () => {
    const s = await setup();
    await s.post("savings-goals", { name: "Moto", targetAmount: 400000, currentAmount: 400000, accountId: s.bank }).expect(201);
    const res = await s.move("alimenter", 99000, { fee: 1500 }).expect(409);
    expect(res.body.error.code).toBe("PROJECT_FUND_EXCEEDS_ACCOUNT");
    // Refus = rien n'est créé, pas même une caisse vide.
    expect((await s.get("projects")).projects[0].caisse_account_id).toBeNull();
    const ok = await s.move("alimenter", 99000, { fee: 1000 }).expect(201);
    expect(Number(ok.body.feeTransaction.amount)).toBe(1000);
  });

  it("la caisse ne devient jamais négative (dépense, modification, frais, rendu, annulation)", async () => {
    const s = await setup();
    const { body } = await s.move("alimenter", 1000).expect(201);
    const caisse = body.project.caisse_account_id as string;
    expect((await s.spend(caisse, 1001).expect(409)).body.error.code).toBe("PROJECT_CAISSE_INSUFFICIENT");
    await s.spend(caisse, 1000, { fee: 1 }).expect(409);
    const tx = (await s.spend(caisse, 600).expect(201)).body.transaction.id as string;
    const patch = (b: object) => request(app).patch(`/api/transactions/${tx}`).set(s.H).send(b);
    await patch({ amount: 1001 }).expect(409);
    await patch({ amount: 900 }).expect(200);
    await s.move("rendre", 101).expect(409);
    await request(app).delete(`/api/transfers/${body.transfer.id}`).set(s.H).expect(409);
    expect(await s.bal(caisse)).toBe(100);
    await request(app).delete(`/api/transactions/${tx}`).set(s.H).expect(204);
    await request(app).delete(`/api/transfers/${body.transfer.id}`).set(s.H).expect(204);
    expect([await s.bal(caisse), await s.bal(s.bank)]).toEqual([0, 500000]);
  });

  it("deux dépenses simultanées ne vident pas deux fois la caisse", async () => {
    const s = await setup();
    const caisse = (await s.move("alimenter", 1000).expect(201)).body.project.caisse_account_id as string;
    const codes = (await Promise.all([s.spend(caisse, 700), s.spend(caisse, 700)])).map((r) => r.status).sort();
    expect(codes).toEqual([201, 409]);
  });

  it("ne sert qu'aux dépenses de son projet", async () => {
    const s = await setup();
    const caisse = (await s.move("alimenter", 5000).expect(201)).body.project.caisse_account_id as string;
    const autre = (await s.post("projects", { name: "Autre" }).expect(201)).body.project.id as string;
    await s.spend(caisse, 10, { projectId: autre }).expect(409);
    await s.spend(caisse, 10, { projectId: undefined, category: "Transport" }).expect(409);
    await s.spend(caisse, 10, { type: "revenu" }).expect(409);
    await s.post("transfers", { fromAccountId: caisse, toAccountId: s.bank, amount: 10, occurredOn: D }).expect(409);
    await s.post("savings-goals", { name: "X", targetAmount: 10, accountId: caisse }).expect(409);
    const goal = (await s.post("savings-goals", { name: "Y", targetAmount: 10, accountId: s.bank }).expect(201)).body.savingsGoal.id;
    await s.post(`savings-goals/${goal}/contributions`, { amount: 5, mode: "virement", counterpartAccountId: caisse }).expect(409);
    await request(app).patch(`/api/accounts/${caisse}`).set(s.H).send({ archived: true }).expect(409);
    await request(app).delete(`/api/accounts/${caisse}`).set(s.H).expect(409);
    expect(await s.bal(caisse)).toBe(5000);
  });

  it("suit le nom du projet, et bloque sa suppression tant qu'il reste de l'argent", async () => {
    const s = await setup();
    const caisse = (await s.move("alimenter", 5000).expect(201)).body.project.caisse_account_id as string;
    await request(app).patch(`/api/projects/${s.project}`).set(s.H).send({ name: "Villa" }).expect(200);
    const compte = (await s.get("accounts")).accounts.find((a: { id: string }) => a.id === caisse);
    expect(compte.name).toBe("Caisse · Villa");
    const refus = await request(app).delete(`/api/projects/${s.project}`).set(s.H).expect(409);
    expect(refus.body.error.code).toBe("PROJECT_CAISSE_NOT_EMPTY");
    await s.move("rendre", 5000).expect(201);
    await request(app).delete(`/api/projects/${s.project}`).set(s.H).expect(204);
    expect(await s.bal(s.bank)).toBe(500000);
  });

  it("un autre utilisateur ne peut ni alimenter ni vider la caisse", async () => {
    const s = await setup();
    await s.move("alimenter", 5000).expect(201);
    const { body } = await registerFreshUser({ phone: "+237699000222" } as never);
    const H2 = { Authorization: `Bearer ${body.accessToken as string}` };
    const mien = (await request(app).get("/api/accounts").set(H2).expect(200)).body.accounts[0].id;
    await request(app).post(`/api/projects/${s.project}/caisse/rendre`).set(H2).send({ accountId: mien, amount: 1, occurredOn: D }).expect(404);
  });
});
