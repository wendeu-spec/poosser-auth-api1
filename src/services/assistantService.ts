import { env } from "../config/env.js";
import { consumeQuota } from "./entitlementService.js";
import { checkRateLimit } from "./rateLimiter.js";
import { assistantProvider } from "./assistant/index.js";
import { Errors } from "../lib/errors.js";
import type { Locale } from "../i18n/index.js";

export interface AskAssistantResult {
  // "llm" : réponse produite par le fournisseur configuré (ex: Claude).
  // "fallback" : aucun LLM n'a répondu (mode console, clé absente, ou erreur
  // du fournisseur) — le client doit utiliser son moteur local existant.
  source: "llm" | "fallback";
  answer: string | null;
}

/**
 * Point d'entrée métier de l'Assistant IA. Applique la même limite de
 * fréquence par utilisateur que partout ailleurs dans le projet
 * (RATE_LIMIT_* configurable, jamais codé en dur) puis délègue au fournisseur
 * actif. Ne renvoie jamais d'erreur côté LLM lui-même : un souci du
 * fournisseur se traduit par `source: "fallback"`, jamais par une exception
 * qui casserait le chat pour l'utilisateur.
 */
export async function askAssistant(
  userId: string,
  question: string,
  context: unknown,
  locale: Locale = "fr",
): Promise<AskAssistantResult> {
  const limit = await checkRateLimit(
    `assistant:user:${userId}`,
    env.RATE_LIMIT_ASSISTANT_PER_USER,
    env.RATE_LIMIT_ASSISTANT_PER_USER_WINDOW_SECONDS,
  );
  if (!limit.allowed) {
    throw Errors.rateLimited(limit.retryAfterSeconds);
  }

  // Quota mensuel de la formule, en plus du filet anti-abus horaire ci-dessus :
  // l'un protège le service, l'autre fait partie de l'offre commerciale.
  // Consommé AVANT l'appel au fournisseur : c'est lui qui coûte de l'argent.
  await consumeQuota(userId, "assistant");

  const result = await assistantProvider.ask(question, context, locale);
  if (!result) {
    return { source: "fallback", answer: null };
  }
  return { source: "llm", answer: result.answer };
}
