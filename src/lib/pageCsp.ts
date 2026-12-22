import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

export const APP_PAGE = path.join(process.cwd(), "public", "app", "index.html");
export const ADMIN_PAGE = path.join(process.cwd(), "public", "admin", "index.html");

/**
 * Empreintes des scripts écrits dans une page HTML, au format attendu par la
 * CSP : le navigateur n'exécute que ceux-là. Calculées au démarrage à partir du
 * fichier servi, donc toujours à jour après une modification de la page.
 */
export function inlineScriptHashes(file: string): string[] {
  const html = readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, code]) => `'sha256-${createHash("sha256").update(code!).digest("base64")}'`,
  );
}
