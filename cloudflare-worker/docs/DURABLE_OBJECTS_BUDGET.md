# Quotas Durable Objects et supervision

Le plafond Workers Free est journalier et repart à 00 h UTC, soit 1 h à Paris en hiver et 2 h en été. La cible de 65 % représente 8 450 GB-s, 65 000 requêtes, 3 250 000 lignes SQLite lues et 65 000 lignes écrites par jour. Pour le stockage, la cible correspond à 3,25 Go au total. [Barème Cloudflare](https://developers.cloudflare.com/durable-objects/platform/pricing/)

## Point de départ du 13 décembre 2026

Les chiffres transmis depuis le 9 décembre sont de 48 700 GB-s, 78 210 requêtes, 351 800 lignes lues, 98 700 lignes écrites et 15,63 Mo de stockage. Les valeurs cumulées ne donnent pas la consommation de chaque journée ni la contribution de chaque namespace. Les alertes des 10, 11 et 12 décembre et le code rendent la durée accumulée prioritaire dans le diagnostic.

Le coordinateur attend le calendrier et les réponses marchandes. Cloudflare comptabilise cette durée en plus du temps d'activité des objets appelés. Chaque seconde moyenne gagnée par tick minute représente environ 184 GB-s par jour sur le coordinateur. Le gain réel doit être mesuré en production. Le maintien de six appels simultanés avec réattribution immédiate des places réduit l'attente entre lots. Les passages automatiques et de secours renvoient des résultats marchands compacts après le traitement et la mise à jour de la santé. Les diagnostics et le cockpit conservent leurs détails.

La production lie Store Monitor, Calendar Coordinator, Web Scout, Protected Store Scout et Cockpit Auth. Le runtime de test lie ses propres Store Monitor et Calendar Coordinator. Le preview d'audit normal ne lie aucun Durable Object. Le runtime de test signalait son scheduler désactivé lors du contrôle public. Les tests automatiques disposent désormais de 30 minutes par phase. Une alarme résiduelle cesse de relancer des contrôles marchands à l'expiration, même si le runner GitHub n'a pas terminé le nettoyage.

Le rapport de cadence isolé inclut une invocation supplémentaire et le temps mural du coordinateur par cycle. Ce rapport couvre le calendrier, le coordinateur et les marchands. Les scouts, les accès au cockpit, les alarmes, les heartbeats et les ressources hors OP Watch doivent être mesurés dans Cloudflare.

## Vérification après activation

- Utiliser le workflow d'activation manuelle OP Watch et en conserver le lien. Vérifier la révision déployée et la réussite du smoke LIVE.
- Sur 24 h UTC complètes avant et après le déploiement, relever les GB-s, requêtes, lectures et écritures SQLite par namespace. Regrouper les cinq namespaces de production, les deux de test et les éventuelles autres ressources du compte. Comparer les jours complets et conserver les pics horaires.
- Vérifier les derniers cycles Fast Watch et Discovery, le dernier Web Scout, la réception du heartbeat programmé et l'état du secours dans le cockpit. Le smoke automatique de la CI vérifie aussi le fallback par alarme séparément.
- Vérifier le statut du watchdog externe et son dernier run planifié. Il s'exécute toutes les cinq minutes, signale les échecs de la sonde et l'absence de cycle marchand terminé malgré des ticks récents, avec au plus une alerte Discord par heure. GitHub peut de nouveau suspendre le cron après une période d'inactivité du dépôt. [Règles GitHub Actions](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
- Vérifier le plan Workers Free et les alertes de consommation du compte sans changer de formule ni toucher aux ressources d'Odelli. Conserver toute la couverture existante et les cadences dans l'analyse du quota.
