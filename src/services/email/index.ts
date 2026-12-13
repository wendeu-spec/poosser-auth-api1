import { env } from "../../config/env.js";
import type { EmailProvider } from "./EmailProvider.js";
import { ConsoleEmailProvider } from "./ConsoleEmailProvider.js";
import { BrevoEmailProvider } from "./BrevoEmailProvider.js";

function buildEmailProvider(): EmailProvider {
  switch (env.EMAIL_PROVIDER) {
    case "brevo":
      return new BrevoEmailProvider();
    case "console":
    default:
      return new ConsoleEmailProvider();
  }
}

export const emailProvider: EmailProvider = buildEmailProvider();
export type { EmailProvider } from "./EmailProvider.js";
