-- Déconnexion générale, une seule fois : les clés « Rester connecté » émises
-- jusqu'ici ne sont plus acceptées, chacun retape son PIN.
--
-- On les fait EXPIRER au lieu de les marquer « revoked » : présenter une clé
-- révoquée est traité comme un vol de clé (refresh_reuse_detected), ce qui
-- remplirait le journal de sécurité de fausses alertes.
UPDATE sessions SET expires_at = now() WHERE status = 'active' AND expires_at > now();
