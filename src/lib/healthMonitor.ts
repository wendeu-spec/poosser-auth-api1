/**
 * Compteurs de santé tenus EN MÉMOIRE depuis le dernier démarrage du serveur
 * (fenêtre « Santé du système » de l'espace administrateur).
 *
 * Volontairement sans base de données : ils doivent rester disponibles même
 * quand c'est justement la base qui a un souci, et ne rien coûter. Ils
 * repartent de zéro à chaque redémarrage (chaque déploiement Render), ce que
 * la page admin dit clairement.
 *
 * Aucune donnée personnelle n'y entre : ni numéro, ni identifiant, ni message
 * d'erreur détaillé. Seulement des dates, des codes d'erreur et des adresses
 * de pages dont les identifiants sont effacés.
 */
const startedAt = new Date();
const MAX_ERRORS = 500;

const sms = { sent: 0, failed: 0, lastFailureAt: null as Date | null, lastFailureCode: null as string | null };
const errors: Array<{ at: Date; code: string; where: string }> = [];

export function recordSmsSent(): void {
  sms.sent += 1;
}

export function recordSmsFailed(code: string | undefined): void {
  sms.failed += 1;
  sms.lastFailureAt = new Date();
  sms.lastFailureCode = code ?? "INCONNU";
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Enregistre une erreur serveur (5xx). L'adresse est nettoyée de tout identifiant ou chiffre long. */
export function recordServerError(code: string, method: string, path: string): void {
  const where = `${method} ${path.replace(UUID, ":id").replace(/\d{4,}/g, ":n")}`.slice(0, 120);
  errors.push({ at: new Date(), code, where });
  if (errors.length > MAX_ERRORS) errors.splice(0, errors.length - MAX_ERRORS);
}

export function healthSnapshot(now = new Date()) {
  const hourAgo = now.getTime() - 3_600_000;
  const dayAgo = now.getTime() - 86_400_000;
  const last = errors[errors.length - 1] ?? null;
  return {
    startedAt: startedAt.toISOString(),
    uptimeSeconds: Math.round((now.getTime() - startedAt.getTime()) / 1000),
    sms: {
      sent: sms.sent,
      failed: sms.failed,
      lastFailureAt: sms.lastFailureAt?.toISOString() ?? null,
      lastFailureCode: sms.lastFailureCode,
    },
    errors: {
      lastHour: errors.filter((e) => e.at.getTime() >= hourAgo).length,
      last24h: errors.filter((e) => e.at.getTime() >= dayAgo).length,
      last: last ? { at: last.at.toISOString(), code: last.code, where: last.where } : null,
    },
  };
}

/** Pour les tests uniquement. */
export function resetHealthMonitor(): void {
  sms.sent = 0;
  sms.failed = 0;
  sms.lastFailureAt = null;
  sms.lastFailureCode = null;
  errors.length = 0;
}
