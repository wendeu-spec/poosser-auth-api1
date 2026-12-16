import { withTransaction } from "../db/pool.js";

/**
 * Suppression complète d'un compte utilisateur, à sa propre demande
 * (Paramètres → « Supprimer mon compte », PIN redemandé par la route).
 *
 * Définitif : rien n'est archivé ni gardé « au cas où ».
 *
 * Pourquoi un ordre explicite plutôt qu'un simple `DELETE FROM users` :
 * toutes les tables portent bien `user_id … ON DELETE CASCADE`, mais
 * plusieurs liens internes sont en `ON DELETE RESTRICT` (une opération
 * protège son compte, un virement protège la cotisation de tontine qui
 * l'a créé, etc.). PostgreSQL vérifie un RESTRICT immédiatement, au milieu
 * de la cascade : selon l'ordre dans lequel il parcourt les tables, la
 * suppression pourrait échouer pour un compte bien rempli. On efface donc
 * d'abord ce qui « pointe vers », puis ce qui est pointé, dans une seule
 * transaction : soit tout part, soit rien ne bouge.
 *
 * Restent volontairement :
 *   - le journal de l'administrateur (admin_actions) : il ne contient qu'un
 *     numéro masqué, et son lien vers le compte passe à vide (SET NULL) ;
 *   - les compteurs anti-abus (rate_limit_buckets), anonymes et éphémères.
 */
export async function deleteUserAccount(userId: string): Promise<boolean> {
  return withTransaction(async (client) => {
    const found = await client.query<{ phone_e164: string; email: string | null }>(
      `SELECT u.phone_e164, p.email
         FROM users u
         LEFT JOIN user_profiles p ON p.user_id = u.id
        WHERE u.id = $1
        FOR UPDATE OF u`,
      [userId],
    );
    const user = found.rows[0];
    if (!user) return false;

    const q = (sql: string, params: unknown[] = [userId]) => client.query(sql, params);

    // 1. Ce qui s'appuie sur des opérations, virements et comptes.
    await q(`DELETE FROM tontine_caisse_movements WHERE user_id = $1`);
    await q(`DELETE FROM tontines WHERE user_id = $1`); // membres, cotisations, tours
    await q(`DELETE FROM savings_goal_contributions WHERE user_id = $1`);
    await q(`DELETE FROM savings_goals WHERE user_id = $1`);
    await q(`DELETE FROM planner_events WHERE user_id = $1`);
    await q(`DELETE FROM transaction_favorites WHERE user_id = $1`);
    await q(`DELETE FROM budget_proposals WHERE user_id = $1`);
    await q(`DELETE FROM budgets WHERE user_id = $1`);

    // 2. Opérations, puis virements, puis comptes.
    await q(`DELETE FROM transactions WHERE user_id = $1`);
    await q(`DELETE FROM transfers WHERE user_id = $1`);
    await q(`DELETE FROM accounts WHERE user_id = $1`);

    // 3. Projets (et leurs rubriques), catégories personnelles.
    await q(`DELETE FROM projects WHERE user_id = $1`);
    await q(`DELETE FROM categories WHERE user_id = $1`);

    // 4. Traces liées au numéro ou à l'adresse, qui ne disparaîtraient pas
    //    avec le compte (pas de lien direct, ou lien qui passe à vide).
    await q(`DELETE FROM security_events WHERE user_id = $1`);
    await q(`DELETE FROM login_attempts WHERE user_id = $1 OR phone_e164 = $2`, [userId, user.phone_e164]);
    await q(`DELETE FROM otp_challenges WHERE phone_e164 = $1`, [user.phone_e164]);
    if (user.email) await q(`DELETE FROM otp_challenges WHERE email = $1`, [user.email]);

    // 5. Le compte lui-même : la cascade emporte le reste (profil, appareils,
    //    sessions, PIN de transaction, abonnement, avis envoyés, liens et
    //    codes e-mail en cours).
    await q(`DELETE FROM users WHERE id = $1`);
    return true;
  });
}
