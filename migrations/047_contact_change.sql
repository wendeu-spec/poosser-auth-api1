-- Écran « Modifier mon profil », étape 2 : changer l'adresse e-mail ou le
-- numéro de téléphone du compte. Les deux exigent le PIN, puis un code :
--   - e-mail : code envoyé à la NOUVELLE adresse (on prouve qu'elle est lue) ;
--   - téléphone : code envoyé à l'adresse e-mail du compte (plus de SMS).
-- On réutilise email_verifications : `email` reste l'adresse qui reçoit le
-- code, `purpose` dit à quoi sert le code, `new_phone` porte le numéro demandé.
ALTER TABLE email_verifications
  ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'email_add'
    CHECK (purpose IN ('email_add', 'email_change', 'phone_change')),
  ADD COLUMN IF NOT EXISTS new_phone TEXT;

ALTER TABLE security_events DROP CONSTRAINT security_events_event_type_check;
ALTER TABLE security_events ADD CONSTRAINT security_events_event_type_check CHECK (event_type IN (
  'login_success', 'login_failed', 'otp_requested', 'otp_invalid', 'otp_expired',
  'pin_incorrect', 'pin_changed', 'account_created', 'account_recovered',
  'account_locked_temporarily', 'new_device', 'device_revoked', 'logout',
  'global_logout', 'refresh_reuse_detected', 'suspicious_attempt', 'step_up_granted',
  'step_up_denied', 'transaction_pin_set', 'email_added', 'email_changed', 'phone_changed'
));
