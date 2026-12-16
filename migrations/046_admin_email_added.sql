-- maj45 : l'administrateur peut ajouter une adresse e-mail à un compte qui n'en
-- a pas (personne qui a oublié son PIN, compte créé avant l'e-mail). Garde-fous
-- dans src/routes/admin.ts : comptes SANS adresse uniquement, mot de passe admin
-- retapé, et chaque usage noté ici ET dans le journal de sécurité du compte.
ALTER TABLE admin_actions DROP CONSTRAINT admin_actions_action_check;
ALTER TABLE admin_actions ADD CONSTRAINT admin_actions_action_check
  CHECK (action IN ('login', 'login_failed', 'search', 'unlock', 'feedback_status',
                    'announcement_create', 'announcement_stop', 'email_added'));

ALTER TABLE security_events DROP CONSTRAINT security_events_event_type_check;
ALTER TABLE security_events ADD CONSTRAINT security_events_event_type_check CHECK (event_type IN (
  'login_success', 'login_failed', 'otp_requested', 'otp_invalid', 'otp_expired',
  'pin_incorrect', 'pin_changed', 'account_created', 'account_recovered',
  'account_locked_temporarily', 'new_device', 'device_revoked', 'logout',
  'global_logout', 'refresh_reuse_detected', 'suspicious_attempt', 'step_up_granted',
  'step_up_denied', 'transaction_pin_set', 'email_added'
));
