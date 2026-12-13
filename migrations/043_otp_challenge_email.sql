-- maj42 : le code de vérification peut partir par e-mail (OTP_CHANNEL=email).
-- On garde l'adresse à laquelle le code a été envoyé : c'est elle, et elle
-- seule, que le ticket de vérification certifie, et donc elle qui est
-- enregistrée sur le compte à l'inscription (le formulaire ne peut pas en
-- substituer une autre après coup).
ALTER TABLE otp_challenges ADD COLUMN IF NOT EXISTS email CITEXT;
