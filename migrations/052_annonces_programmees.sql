-- Annonces programmées : l'administrateur choisit le jour et l'heure de
-- publication (starts_at, déjà présent depuis la migration 042). Tant que
-- l'heure n'est pas venue, l'annonce peut être modifiée : on le note au journal.
ALTER TABLE admin_actions DROP CONSTRAINT admin_actions_action_check;
ALTER TABLE admin_actions ADD CONSTRAINT admin_actions_action_check
  CHECK (action IN ('login', 'login_failed', 'search', 'unlock', 'feedback_status',
                    'announcement_create', 'announcement_update', 'announcement_stop', 'email_added'));
