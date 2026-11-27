# Changelog

## 0.4.0 — 27/11/2026

Aucun changement incompatible : un appel 0.3.2 est envoyé et rendu à l'identique.

### Ajouts

- `get_handoff_record` accepte les records Open Handoff Record 0.1 et 0.2, rendus tels quels (aucun champ retiré, réordonné ni réécrit : `integrity.hash` reste recalculable). Le 0.2 est émis quand une vérification a été consignée par l'équipe ConnexAgents et porte les blocs `verification` et, le cas échéant, `block`. Un record d'une autre version, ou sans `ohr_version`, est signalé comme erreur et n'est pas rendu.
- Description de `get_handoff_record` reprise de kindred : « Open Handoff Record format » et phrase sur la version 0.2.
- `find_specialist` accepte trois champs facultatifs de gravité déclarée, identiques au serveur distant : `severity` (`standard` par défaut, `production`, `critical`), `blocked_runs` (entier de 0 à 1 000 000) et `end_customer_affected` (booléen). Valeur hors bornes : refusée localement, sans appel à l'API. Ils font partie du contenu comparé lors d'un rejeu idempotent (même clé, autre gravité : HTTP 409).
- Ces champs sont une donnée déclarée, sans effet sur le prix ; la description de l'outil le dit.
- README : gravité déclarée, versions du record.

### Vérification

- Vérifié contre le faux serveur. Appel réel à faire.

### Divers

- Version 0.4.0 dans `package.json`, `package-lock.json`, `server.json`, `.claude-plugin/plugin.json`, `.mcp.json` (lanceur du plugin), le README et le serveur MCP.

## 0.3.2 — 26/11/2026

Aucun changement incompatible : un appel 0.3.0 sans les nouveaux champs reçoit les mêmes champs qu'avant, plus `idempotent_replay` sur `find_specialist` (le serveur envoie désormais une clé à chaque dépôt).

### Ajouts

- `find_specialist` accepte `idempotency_key`, `last_status` (`401`, `403`, `429` ou `"schema_invalid"`) et `attempts` (1 à 1 000 000). Même clé et même contenu dans les 24 h : HTTP 200, même `handoff_id`, `idempotent_replay: true`, traité comme un succès. Même clé, autre contenu : HTTP 409, renvoyé comme erreur.
- Sans clé fournie, le serveur en génère une (UUID) par appel d'outil. Un dépôt resté sans réponse HTTP (délai, connexion) est renvoyé une fois avec la même clé ; sans réponse la seconde fois, le message donne la clé à réutiliser. Aucune relance sur une réponse HTTP.
- Description de `find_specialist` : quand l'appeler (après au moins 3 tentatives avec backoff sur 401/403, 429 ou réponse hors schéma), coût, et rejeu par `idempotency_key` à la place de « never retried ».
- `get_handoff_status` relaie `status_changed_at` et `retry_after_seconds` quand l'API les fournit.
- Nouvel outil `wait_for_status` : attend un changement de statut en un seul appel (`timeout_seconds` 60 par défaut, 120 au plus), en respectant `retry_after_seconds` et au moins 10 s entre deux lectures.
- Nouvel outil `get_handoff_record` : record de preuve public au format Open Handoff Record 0.1, lu sur `GET /handoffs/{id}.json` (sans la clé), ou `record: null` avec `reason`.
- README : outils, coût, relances et idempotence, attente de statut.

### Vérification

- Vérifié contre le faux serveur. Appel réel à faire.

### Divers

- Version 0.3.2 dans `package.json`, `package-lock.json`, `server.json`, `.claude-plugin/plugin.json`, `.mcp.json` (lanceur du plugin) et le serveur MCP.

## 0.3.0 — 21/11/2026

### Changement incompatible

- `find_specialist` exige désormais le paramètre `owner_attestation`, qui doit valoir `true`. Par cet envoi, l'opérateur de l'agent atteste être titulaire du compte ou de l'API concernés, ou mandaté par écrit par leur titulaire. Paramètre absent ou autre valeur que `true` (`false`, `"true"`, `1`) : appel refusé localement, avec le texte de l'attestation, et rien n'est envoyé à l'API.
- Les versions antérieures (0.2.x) n'envoient pas ce paramètre : depuis le 21/11/2026, l'API refuse leurs besoins (HTTP 400) et demande de passer en 0.3.0.

### Ajouts

- `secret_notice` : quand l'API signale avoir supprimé un secret d'un besoin, son texte, quel qu'il soit, est transmis tel quel à l'agent, en premier bloc de la réponse et dans `structuredContent`. Une réponse 201 reste un succès dans tous les cas. Sur une erreur API (400, 429…), le texte est ajouté à la fin du message d'erreur.
- README : sections « Attestation de titularité », « Secrets » et « Compte récent ».

### Vérification

- Vérifié contre le faux serveur, appel réel à faire avec le premier agent enregistré.

### Divers

- `CHANGELOG.md` est inclus dans le paquet npm. Le script `prepublishOnly` compile et lance les tests avant chaque `npm publish`.

- Version 0.3.0 dans `package.json`, `package-lock.json`, `server.json`, `.claude-plugin/plugin.json`, `.mcp.json` (lanceur du plugin) et le serveur MCP.
