import { BlockList, isIP } from "node:net";

/**
 * Adresse réelle du visiteur derrière Render et Cloudflare.
 *
 * Le serveur ne reçoit jamais un visiteur en direct : la demande passe par
 * Cloudflare, puis par le répartiteur interne de Render. Sans réglage, toutes
 * les demandes semblent venir de la même adresse, et les limites « par adresse
 * IP » deviennent communes à tout le monde.
 *
 * On indique donc à Express les intermédiaires de CONFIANCE. Il lit alors
 * X-Forwarded-For de droite à gauche et s'arrête à la première adresse qui
 * n'en est pas un : c'est le visiteur. Ne JAMAIS remplacer par
 * `trust proxy: true` : ce réglage croit l'adresse la plus à gauche, que
 * n'importe qui peut inventer.
 *
 * Plages Cloudflare : https://www.cloudflare.com/ips/ (elles changent
 * rarement ; une plage manquante rendrait seulement la limite plus large).
 */
const CLOUDFLARE_RANGES = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
  "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
  "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32",
  "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];

// Réseaux internes : jamais l'adresse d'un visiteur venu d'Internet.
const INTERNAL_RANGES = [
  "127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10",
  "::1/128", "fc00::/7", "fe80::/10",
];

export const TRUSTED_PROXIES = [...INTERNAL_RANGES, ...CLOUDFLARE_RANGES];

const intermediaries = new BlockList();
for (const range of TRUSTED_PROXIES) {
  const [network, prefix] = range.split("/") as [string, string];
  intermediaries.addSubnet(network, Number(prefix), isIP(network) === 6 ? "ipv6" : "ipv4");
}

/**
 * Vrai si l'adresse est bien celle d'un visiteur, faux si elle est absente ou
 * si c'est celle d'un intermédiaire (visiteur non reconnu). Une limite qui
 * REFUSE des connexions ne doit pas s'appliquer dans ce second cas : elle
 * bloquerait tout le monde à la fois.
 */
export function isVisitorIp(ip: string | null | undefined): ip is string {
  if (!ip) return false;
  const plain = ip.replace(/^::ffff:(?=\d+\.)/i, "");
  const version = isIP(plain);
  if (version === 0) return false;
  return !intermediaries.check(plain, version === 6 ? "ipv6" : "ipv4");
}
