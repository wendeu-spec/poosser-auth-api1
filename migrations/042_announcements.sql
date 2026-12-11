-- Annonces affichées dans l'application à tous les utilisateurs (maintenance,
-- nouveauté). Écrites par l'administrateur depuis /admin ; lues par l'app.
-- Une annonce est visible entre starts_at et ends_at, tant qu'elle n'est pas
-- arrêtée (stopped_at).
CREATE TABLE announcements (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message     TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 280),
  level       TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'maintenance')),
  starts_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  ends_at     TIMESTAMPTZ NOT NULL,
  stopped_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);

CREATE INDEX announcements_window_idx ON announcements (ends_at DESC);

ALTER TABLE admin_actions DROP CONSTRAINT admin_actions_action_check;
ALTER TABLE admin_actions ADD CONSTRAINT admin_actions_action_check
  CHECK (action IN ('login', 'login_failed', 'search', 'unlock', 'feedback_status',
                    'announcement_create', 'announcement_stop'));
