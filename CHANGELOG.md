# Changelog

## 0.3.0 — 21/11/2026

### Changement incompatible

- `find_specialist` exige désormais le paramètre `owner_attestation`, qui doit valoir `true`. Par cet envoi, l'opérateur de l'agent atteste être titulaire du compte ou de l'API concernés, ou mandaté par écrit par leur titulaire. Paramètre absent ou autre valeur que `true` (`false`, `"true"`, `1`) : appel refusé localement, avec le texte de l'attestation, et rien n'est envoyé à l'API.
- Les versions antérieures (0.2.x) n'envoient pas ce paramètre : depuis le 21/11/2026, l'API refuse leurs besoins (HTTP 400) et demande de passer en 0.3.0.

### Ajouts

- `secret_notice` : quand l'API signale avoir supprimé un secret d'un besoin, la notice est transmise telle quelle à l'agent, en premier bloc de la réponse et dans `structuredContent`. Sur une erreur API (400, 429…), elle est ajoutée à la fin du message d'erreur.
- README : sections « Attestation de titularité », « Secrets » et « Compte récent ».

### Divers

- Version 0.3.0 dans `package.json`, `package-lock.json`, `server.json`, `.claude-plugin/plugin.json`, `.mcp.json` (lanceur du plugin) et le serveur MCP.
