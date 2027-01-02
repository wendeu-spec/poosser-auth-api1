-- « Aide » : un message envoyé à l'équipe devient une conversation. Le premier
-- message reste dans feedback ; les suites et les réponses de l'équipe sont ici.
CREATE TABLE feedback_messages (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  feedback_id  UUID NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  author       TEXT NOT NULL CHECK (author IN ('user', 'equipe')),
  message      TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 1000),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX feedback_messages_thread_idx ON feedback_messages (feedback_id, created_at);

ALTER TABLE feedback
  -- Réponse de l'équipe pas encore lue : pastille rouge dans l'application.
  ADD COLUMN unread BOOLEAN NOT NULL DEFAULT false,
  -- Bouton « Répondre » sous une annonce : de laquelle la personne parle.
  ADD COLUMN announcement_id UUID REFERENCES announcements(id) ON DELETE SET NULL;

ALTER TABLE admin_actions DROP CONSTRAINT admin_actions_action_check;
ALTER TABLE admin_actions ADD CONSTRAINT admin_actions_action_check
  CHECK (action IN ('login', 'login_failed', 'search', 'unlock', 'feedback_status', 'feedback_reply',
                    'announcement_create', 'announcement_update', 'announcement_stop', 'email_added'));
