import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app, resetDb, registerFreshUser, freshPhone } from "./helpers.js";
import { sentEmails, sentNotices } from "./setup.js";
import { pool } from "../src/db/pool.js";
import { emailProvider } from "../src/services/email/index.js";
import { env } from "../src/config/env.js";
import { suggestArchetype } from "../src/lib/projectArchetypes.js";

// POOSSER en anglais côté serveur : e-mails, assistant et reconnaissance des
// projets. Le français reste la langue par défaut partout.
beforeEach(async () => {
  await resetDb();
  sentEmails.clear();
  sentNotices.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

let n = 0;
const freshEmail = () => `langue.${Date.now()}.${++n}@exemple.com`;

async function compte(locale: "fr" | "en") {
  const u = await registerFreshUser();
  const email = freshEmail();
  await pool.query(`UPDATE user_profiles SET email = $2, locale = $3 WHERE user_id = $1`, [u.body.user.id, email, locale]);
  return { ...u, email, auth: { Authorization: `Bearer ${u.body.accessToken}` } };
}

describe("Contenu des e-mails", () => {
  async function envoyer(action: (p: import("../src/services/email/BrevoEmailProvider.js").BrevoEmailProvider) => Promise<void>) {
    vi.stubEnv("BREVO_API_KEY", "cle-de-test");
    vi.resetModules();
    const { BrevoEmailProvider } = await import("../src/services/email/BrevoEmailProvider.js");
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}", { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    await action(new BrevoEmailProvider());
    return JSON.parse(fetchMock.mock.calls[0]![1].body as string) as { subject: string; textContent: string; htmlContent: string };
  }

  it("le code part en anglais quand on le demande, en français sinon", async () => {
    const en = await envoyer((p) => p.sendOtp("a@b.com", "123456", "registration", "en"));
    expect(en.subject).toBe("123456 is your POOSSER code");
    expect(en.textContent).toContain("Do not share it with anyone");
    expect(en.textContent + en.htmlContent).not.toMatch(/votre|Voici|Il expire/);
    const fr = await envoyer((p) => p.sendOtp("a@b.com", "123456", "registration"));
    expect(fr.subject).toBe("123456 est votre code POOSSER");
  });

  it("le lien de nouveau PIN aussi", async () => {
    const lien = "https://exemple.com/app/#nouveau-pin=abc";
    const en = await envoyer((p) => p.sendPinResetLink("a@b.com", lien, 30, "en"));
    expect(en.subject).toBe("Choose a new POOSSER PIN");
    expect(en.textContent).toContain(lien);
    expect(en.textContent).toContain("30 minutes");
    expect(en.textContent + en.htmlContent).not.toMatch(/votre|Ce lien|valable/);
  });
});

describe("Langue choisie pour chaque e-mail", () => {
  it.each([
    ["en", "en"],
    ["fr", "fr"],
  ])("inscription : la langue de l'écran (%s)", async (entete, attendu) => {
    const envoi = vi.spyOn(emailProvider, "sendOtp");
    const email = freshEmail();
    const canal = env.OTP_CHANNEL;
    env.OTP_CHANNEL = "email";
    await request(app).post("/auth/request-otp").set("Accept-Language", entete).send({ phone: freshPhone(), purpose: "registration", email });
    env.OTP_CHANNEL = canal;
    expect(envoi.mock.calls[0]?.[3]).toBe(attendu);
  });

  it("PIN oublié : la langue du compte, quel que soit l'appareil", async () => {
    const envoi = vi.spyOn(emailProvider, "sendPinResetLink");
    const { phone } = await compte("en");
    await request(app).post("/auth/forgot-pin-link").set("Accept-Language", "fr").send({ phone }).expect(202);
    await vi.waitFor(() => expect(envoi).toHaveBeenCalled());
    expect(envoi.mock.calls[0]![3]).toBe("en");
  });

  it("changement d'adresse : code et avertissement dans la langue du compte", async () => {
    const envoi = vi.spyOn(emailProvider, "sendOtp");
    const { auth, pin, email } = await compte("en");
    const nouvelle = freshEmail();
    await request(app).post("/auth/email/change/request-code").set(auth).send({ pin, newEmail: nouvelle }).expect(200);
    expect(envoi.mock.calls[0]![3]).toBe("en");
    await request(app).post("/auth/email/change/confirm").set(auth).send({ code: sentEmails.get(nouvelle) }).expect(200);
    expect(sentNotices.get(email)).toBe("The email address of your POOSSER account has changed");
  });
});

describe("Assistant", () => {
  it.each([
    ["en", /en anglais simple/],
    ["fr", /Réponds toujours en français/],
  ] as const)("consigne de langue (%s)", async (locale, attendu) => {
    vi.stubEnv("ANTHROPIC_API_KEY", "cle-de-test");
    vi.resetModules();
    const { AnthropicAssistantProvider } = await import("../src/services/assistant/AnthropicAssistantProvider.js");
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await new AnthropicAssistantProvider().ask("What is my balance?", {}, locale);
    expect((JSON.parse(fetchMock.mock.calls[0]![1].body as string) as { system: string }).system).toMatch(attendu);
  });
});

describe("Projets nommés en anglais", () => {
  it.each([
    ["Building a house", "un chantier de construction"],
    ["Poultry farm", "un élevage"],
    ["My sister's wedding", "un événement familial"],
    ["Holiday in Kribi", "un voyage"],
    ["University fees", "des études ou une formation"],
  ])("« %s » est reconnu", (nom, label) => {
    expect(suggestArchetype(nom)?.label).toBe(label);
  });

  it("un nom qui n'évoque rien ne propose toujours rien", () => {
    expect(suggestArchetype("Things to do")).toBeNull();
  });
});
