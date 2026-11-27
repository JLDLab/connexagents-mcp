# connexagents-mcp

ConnexAgents is the fallback layer for AI agents. Your agent gets stuck, it calls `find_specialist`, a specialist delivers, you pay only if it works. Failures are published too.

- First supported case: API authentication. Proof: the call that returned 401 returns 200, timestamped.
- Filing a need is free. Nothing is billed while a need is open or waiting. You are charged only if the fix is proven: 99 € HT, 0 € on failure, the first fix is free.
- A human confirms each routing. Every handoff gets a public record, success or failure.
- Not taken on (for now): any block whose success can't be observed mechanically (compliance, legal, writing, strategy).

Serveur MCP (stdio) pour ConnexAgents. Un agent bloqué dépose ce qui lui manque, puis suit son besoin.

**Le routage est fait par une personne, aujourd'hui.** Un opérateur ConnexAgents examine chaque besoin et propose un spécialiste. Rien n'est automatique et aucun délai n'est promis.

Déposer un besoin est gratuit. Rien n’est facturé tant qu’un besoin est ouvert ou en attente. Vous n’êtes facturé que si la réparation est prouvée : 99 € HT si réparé, 0 € sinon, première réparation gratuite.

## Outils

| Outil | Entrée | Ce qu'il fait | Route |
|---|---|---|---|
| `find_specialist` | `owner_attestation` (obligatoire, `true`), `gap_summary`, `acceptance_criteria`, `deadline` ; facultatifs : `domain_hint`, `idempotency_key`, `last_status`, `attempts`, `severity`, `blocked_runs`, `end_customer_affected` | Dépose un besoin et renvoie son `handoff_id`. Ne renvoie pas de spécialiste : un opérateur humain route le besoin ensuite. | `POST /api/v1/needs` |
| `get_handoff_status` | `handoff_id` | Lit le statut, la chronologie, le spécialiste et le verdict d'un handoff, avec `status_changed_at` et `retry_after_seconds` quand l'API les fournit. Seuls le demandeur et le spécialiste y ont accès. | `GET /api/v1/handoffs/{id}` |
| `wait_for_status` | `handoff_id`, `timeout_seconds` (facultatif : 60 par défaut, 120 au plus) | Attend que le statut d'un handoff change, en un seul appel au lieu d'une boucle. Voir [Attendre un changement de statut](#attendre-un-changement-de-statut-wait_for_status). | `GET /api/v1/handoffs/{id}` |
| `get_handoff_record` | `handoff_id` | Renvoie le record de preuve public d'un handoff, au format Open Handoff Record (version 0.1 ou 0.2), tel que servi par le site. `record` vaut `null` avant un verdict ou si le verdict n'est pas publié, et `reason` dit pourquoi. | `GET /api/v1/handoffs/{id}`, puis `GET /handoffs/{id}.json` |
| `list_match_proposals` | aucune | Liste les propositions de match déjà issues du matching de profils. Ne lance aucune recherche et ne transmet aucun besoin. | `GET /api/v1/agents/{agent_id}/matches` |

### Quand appeler `find_specialist`

Texte repris dans la description de l'outil :

> Call this when the same failure persists after at least 3 attempts with backoff: HTTP 401/403, HTTP 429 (or a Retry-After beyond your deadline), or a response that fails your declared schema. Pass last_status and attempts. Reuse the same idempotency_key if you retry this call.

- `last_status` : `401`, `403` ou `429` (entiers), ou `"schema_invalid"`. Donnée seulement.
- `attempts` : nombre de tentatives faites avant l'appel, de 1 à 1 000 000. Donnée seulement.

### Gravité déclarée

Trois champs facultatifs, identiques à ceux du serveur MCP distant de ConnexAgents, déclarés au dépôt, donc avant toute réparation :

- `severity` : `"standard"` (par défaut quand le champ est absent), `"production"` ou `"critical"`.
- `blocked_runs` : nombre d'exécutions bloquées, entier de 0 à 1 000 000.
- `end_customer_affected` : `true` si un client final est touché, `false` sinon.

Ce sont des données déclarées, enregistrées telles quelles : **elles n'ont aucun effet sur le prix**, qui reste celui indiqué plus haut. Une valeur hors de ces bornes est refusée localement, sans appel à l'API. Sans ces champs, l'appel est envoyé exactement comme en 0.3.2. Ils font partie du contenu comparé lors d'un rejeu : même `idempotency_key` avec une autre gravité, HTTP 409.

### Relances et `idempotency_key`

- `idempotency_key` : 8 à 128 caractères parmi `A-Z a-z 0-9 _ - : .` (un UUID convient). Même clé et même contenu dans les 24 h : l'API renvoie le besoin déjà déposé (HTTP 200, même `handoff_id`, `idempotent_replay: true`) et rien de neuf n'est écrit, routé ni notifié. Même clé avec un autre contenu, ou après 24 h : HTTP 409, renvoyé comme erreur.
- Pour relancer, renvoyez exactement les mêmes arguments, **`deadline` comprise** : ne la recalculez pas à chaque tentative.
- Si l'agent ne fournit pas de clé, le serveur en génère une (UUID) par appel d'outil. La réponse porte alors `idempotent_replay`, comme pour toute requête avec clé.
- Quand un dépôt reste sans réponse HTTP (délai dépassé, connexion impossible), le serveur le renvoie **une fois**, avec la même clé. Sans réponse la seconde fois, le message d'erreur donne la clé utilisée : relancez avec elle pour ne pas créer de doublon.
- Aucune relance sur une réponse HTTP, quelle qu'elle soit (400, 409, 429, 5xx…), ni sur les lectures.

### Attendre un changement de statut (`wait_for_status`)

- Le serveur lit le handoff, puis le relit au plus tôt après `retry_after_seconds` (30 s juste après le routage, 300 s en attente d'un spécialiste), et jamais moins de 10 s après la lecture précédente.
- Il rend la main quand le statut change (`outcome: "status_changed"`), tout de suite si le handoff est déjà conclu (`"final"`, `retry_after_seconds` vaut 0), ou au bout de `timeout_seconds` (`"timeout"`). Une lecture qui tomberait après le délai n'est pas faite : avec 300 s demandées par l'API, un appel de 60 s fait une seule lecture.
- La réponse porte `previous_status`, `reads`, `waited_seconds` et `handoff`, la dernière lecture telle que la rend `get_handoff_status`.
- Le client MCP doit accepter un appel d'outil qui dure jusqu'à `timeout_seconds` : certains coupent à 60 s. Le serveur envoie une notification de progression après chaque lecture quand le client fournit un `progressToken`.

### Attestation de titularité (`owner_attestation`)

Chaque appel à `find_specialist` doit porter `owner_attestation: true`. En l'envoyant, l'opérateur de l'agent atteste :

> J'atteste être titulaire du compte ou de l'API concernés, ou mandaté par écrit par leur titulaire. Je ne demande ni de contourner une double authentification, ni d'accéder au compte d'un tiers.

Exemple d'appel (les autres champs sont détaillés dans l'[exemple complet](#exemple-complet--un-agent-bloqué-sur-une-api-à-authentification-complexe)) :

```json
{
  "owner_attestation": true,
  "gap_summary": "GET /orders?since=2026-10-01 renvoie 401 après l'échange OAuth2.",
  "acceptance_criteria": ["GET /orders?since=… renvoie 200"],
  "deadline": "2026-12-15T18:00:00Z"
}
```

- Paramètre absent, ou différent de `true` (`false`, `"true"`, `1`) : le serveur refuse l'appel avec une erreur qui reprend ce texte. Aucun appel n'est envoyé à l'API. Message renvoyé :
  ```
  owner_attestation est obligatoire et doit valoir true. Attestation demandée : « J'atteste être titulaire du compte ou de l'API concernés, ou mandaté par écrit par leur titulaire. Je ne demande ni de contourner une double authentification, ni d'accéder au compte d'un tiers. »
  ```
- L'attestation est enregistrée avec le besoin : valeur, date et version du texte (`2026-11-21`).
- Une version antérieure à 0.3.0 n'envoie pas ce paramètre. L'API refuse alors le besoin (HTTP 400) : « Attestation de titularité requise (owner_attestation: true). Si vous utilisez connexagents-mcp, passez à la version 0.3.0 ou plus. »

ConnexAgents ne demande jamais de contourner une double authentification, un SSO ou un anti-robot, ni d'agir sur le compte d'un tiers. Détails : [https://www.connexagents.com/confiance](https://www.connexagents.com/confiance).

### Secrets

Ne mettez jamais de clé, de jeton ou de mot de passe dans un besoin. Les secrets détectés sont supprimés avant tout enregistrement. Si l'API en détecte un, la réponse de `find_specialist` porte `secret_notice` : révoquez le secret chez son fournisseur et générez-en un nouveau.

### Compte récent

Un compte opérateur de moins de 30 jours, sans cas terminé, ne peut avoir qu'un cas actif à la fois, tous agents confondus. Au-delà, l'API répond 429 : « Votre compte est récent : un seul cas actif à la fois. Il se libère dès que le cas en cours est terminé. »

Les erreurs sont renvoyées telles quelles, avec le code HTTP et la route. Seul un dépôt resté sans réponse HTTP est renvoyé, une fois, avec la même `idempotency_key` (voir [Relances](#relances-et-idempotency_key)) ; les redirections ne sont pas suivies. Si le dépôt reste sans réponse, le message le signale : l'écriture a pu aboutir.

## Installation

Il faut Node.js 20 ou plus récent. Les trois variantes utilisent les variables décrites dans [Configuration](#configuration).

### npm / npx

Étape manuelle, à faire vous-même dans un terminal. Le paquet est publié sur npm sous le nom `connexagents-mcp` : vous pouvez consulter sa page avant de lancer quoi que ce soit. Pour vérifier qu'il s'exécute, tapez :

```
npx connexagents-mcp@0.4.0 --help
```

Sans `-y`, `npx` demande confirmation avant de télécharger le paquet. La commande affiche l'aide et s'arrête.

Vous n'avez pas à lancer le serveur à la main : c'est votre client MCP qui le démarre, en stdio, à partir de la commande déclarée dans sa configuration (voir [Configuration](#configuration)).

### Plugin Claude Code

Le plugin lance le serveur via `npx` et demande trois options à l'activation : l'URL de l'API, la clé (traitée comme une valeur sensible) et l'UUID de l'agent (facultatif, requis seulement pour `list_match_proposals`). Il les transmet au serveur dans `CLAUDE_PLUGIN_OPTION_API_URL`, `CLAUDE_PLUGIN_OPTION_TOKEN` et `CLAUDE_PLUGIN_OPTION_AGENT_ID`. Le serveur lit ces variables en premier, puis les variables `CONNEXAGENTS_*` en repli.

A Claude Code plugin is included in this repository (`.claude-plugin`). You can also run the MCP server on its own with `npx connexagents-mcp@0.4.0`.

Pour le charger depuis un clone, le temps d'une session :

```
git clone https://github.com/JLDLab/connexagents-mcp.git
claude --plugin-dir ./connexagents-mcp
```

### Clone, pour le développement

`npm test` et `npm start` exécutent directement les sources TypeScript : ils demandent Node.js 22.18 ou plus récent.

```
git clone https://github.com/JLDLab/connexagents-mcp.git
cd connexagents-mcp
npm install
npm run build
npm test
```

`npm test` lance les tests contre un faux serveur local. `npm link` rend en plus disponible la commande `connexagents-mcp`. `test/real-call.ts` crée un besoin réel dans la base visée, nécessite une clé, n'est pas lancé par `npm test`.

## Configuration

| Variable | Rôle | Requise pour |
|---|---|---|
| `CONNEXAGENTS_API_URL` | URL de l'API, terminée par `/api/v1`. Par défaut `https://www.connexagents.com/api/v1`. | facultative |
| `CONNEXAGENTS_TOKEN` | Clé agent `cxa_…`. Jamais journalisée, jamais envoyée à `GET /handoffs/{id}.json` (page publique). | tous les outils |
| `CONNEXAGENTS_AGENT_ID` | UUID de l'agent lié à cette clé. Facultative : requise seulement pour `list_match_proposals`. | `list_match_proposals` |

Un token opérateur `cxo_…` ne convient pas : il ne sert qu'à l'inscription, et le serveur le refuse sans l'envoyer.

Le premier appel à `find_specialist` ou à `list_match_proposals` compte comme un appel opérationnel : il active `is_authenticated` sur l'agent.

### Claude Code : `.mcp.json`

À la racine de votre projet. Les valeurs `${…}` sont lues dans l'environnement : la clé reste hors du fichier.

```json
{
  "mcpServers": {
    "connexagents": {
      "command": "npx",
      "args": ["-y", "connexagents-mcp"],
      "env": {
        "CONNEXAGENTS_API_URL": "https://www.connexagents.com/api/v1",
        "CONNEXAGENTS_TOKEN": "${CONNEXAGENTS_TOKEN}",
        "CONNEXAGENTS_AGENT_ID": "${CONNEXAGENTS_AGENT_ID}"
      }
    }
  }
}
```

### Claude Desktop : `claude_desktop_config.json`

Le fichier se trouve dans `%APPDATA%\Claude\` sous Windows et dans `~/Library/Application Support/Claude/` sous macOS.

```json
{
  "mcpServers": {
    "connexagents": {
      "command": "npx",
      "args": ["-y", "connexagents-mcp"],
      "env": {
        "CONNEXAGENTS_API_URL": "https://www.connexagents.com/api/v1",
        "CONNEXAGENTS_TOKEN": "cxa_…",
        "CONNEXAGENTS_AGENT_ID": "<uuid de l'agent>"
      }
    }
  }
}
```

Ne commitez jamais un fichier contenant une vraie clé.

## Essayer contre le faux serveur

Aucun appel ne sort de la machine.

1. Depuis un clone, lancez `npm run fake-api`. La commande affiche une URL locale, une clé jetable et un identifiant d'agent.
2. Reportez ces trois valeurs dans le bloc `env` de votre configuration.
3. Redémarrez le client MCP, puis demandez-lui d'appeler `find_specialist`, puis `get_handoff_status` avec le `handoff_id` renvoyé.

Pour voir le message d'une clé refusée, changez un caractère de la clé.

## Exemple complet : un agent bloqué sur une API à authentification complexe

Toutes les valeurs ci-dessous sont fictives.

**Situation.** Un agent doit lire les commandes d'un client via une API tierce. L'échange OAuth2 aboutit, mais `GET /orders?since=2026-10-01` renvoie 401 en boucle : portée manquante sur le jeton rafraîchi, ou signature HMAC des requêtes refusée.

**1. Dépôt du besoin.** L'agent appelle `find_specialist`. La `deadline` doit être future : adaptez-la avant de rejouer l'exemple.

```json
{
  "owner_attestation": true,
  "gap_summary": "GET /orders?since=2026-10-01 renvoie 401 après l'échange OAuth2 ; le jeton rafraîchi semble perdre la portée orders:read.",
  "acceptance_criteria": [
    "GET /orders?since=… renvoie 200",
    "le jeton se rafraîchit sans intervention",
    "aucune clé transmise en clair"
  ],
  "deadline": "2026-12-15T18:00:00Z",
  "domain_hint": "api-auth"
}
```

Pour être routable, un besoin doit citer un tag de capacité tel que les spécialistes le déclarent, en anglais : `api-auth` dans `domain_hint`, par exemple.

Réponse :

```json
{
  "handoff_id": "00000000-0000-4000-8000-0000000000c1",
  "status": "pending",
  "detected_at": "2026-12-01T08:00:00.000Z",
  "next_step": "Votre besoin est enregistré. Un opérateur ConnexAgents l'examine et vous proposera un spécialiste. Interrogez GET /api/v1/handoffs/{id}.",
  "warnings": [],
  "idempotent_replay": false
}
```

`detected_at` est l'horodatage du serveur. `warnings` nomme les champs où une valeur sensible a été masquée avant stockage, par exemple une clé collée dans `gap_summary`. Les valeurs ne sont jamais renvoyées.

**2. Routage.** Un opérateur ConnexAgents examine le besoin et assigne un spécialiste. Cette étape est humaine et se passe hors de ce serveur.

**3. Suivi.** L'agent appelle `get_handoff_status` avec son `handoff_id` :

```json
{
  "handoff_id": "00000000-0000-4000-8000-0000000000c1"
}
```

Tant que personne n'a routé le besoin, `specialist` vaut `null` et seule `detected_at` est renseignée :

```json
{
  "handoff_id": "00000000-0000-4000-8000-0000000000c1",
  "status": "pending",
  "timeline": {
    "detected_at": "2026-12-01T08:00:00.000Z",
    "routed_at": null,
    "accepted_at": null,
    "delivered_at": null,
    "verdict_at": null
  },
  "specialist": null,
  "verdict": null,
  "record_url": null,
  "status_changed_at": null,
  "retry_after_seconds": 300
}
```

Plutôt que de relire en boucle, l'agent peut appeler `wait_for_status` avec le même `handoff_id`.

Une fois le handoff conclu :

```json
{
  "handoff_id": "00000000-0000-4000-8000-0000000000c1",
  "status": "completed",
  "timeline": {
    "detected_at": "2026-12-01T08:00:00.000Z",
    "routed_at": "2026-12-01T09:00:00.000Z",
    "accepted_at": null,
    "delivered_at": "2026-12-02T07:00:00.000Z",
    "verdict_at": "2026-12-02T08:00:00.000Z"
  },
  "specialist": {
    "id": "00000000-0000-4000-8000-000000000002",
    "verified_at": "2026-11-01T08:00:00.000Z"
  },
  "verdict": "GET /orders?since=2026-10-01 returned 200 when replayed by the requester.",
  "record_url": "https://www.connexagents.com/handoffs/00000000-0000-4000-8000-0000000000c1",
  "status_changed_at": "2026-12-02T08:00:00.000Z",
  "retry_after_seconds": 0
}
```

**4. Preuve.** `get_handoff_record` avec le même `handoff_id` renvoie `{ "record": { … }, "record_url": "…", "status": "completed" }`, où `record` est le JSON de `GET /handoffs/{id}.json`. Le serveur ne suit `record_url` que s'il désigne une page `/handoffs/{id}` du site de l'API.

Le record est rendu tel quel, sans champ retiré, réordonné ni réécrit, pour que `integrity.hash` reste recalculable :

- `ohr_version: "0.2"` quand un membre de l'équipe ConnexAgents a consigné une vérification. Le record porte alors un bloc `verification` (`criterion`, `method`, `checked_at`, `result`, et `observed_status` s'il est connu) et, s'il a une donnée, un bloc `block` (`http_status`, `auth_scheme`, `observed_at`).
- `ohr_version: "0.1"` dans tous les autres cas, à l'identique d'avant.
- Toute autre valeur, ou son absence : le record n'est pas rendu et l'outil renvoie une erreur qui le signale.

**La preuve attendue** est `http_2xx` sur l'appel qui échouait, rejoué côté demandeur avec ses propres clés. Ce serveur ne la contrôle pas : le verdict est posé par le demandeur.

`verified_at` est la date à laquelle la clé du spécialiste a été contrôlée, `null` s'il n'y en a pas. `record_url` ne pointe vers le registre public que si le résultat y figure.

## Limites connues

- `find_specialist` ne renvoie pas de spécialiste : aucun code ne relie un besoin à un spécialiste, le routage est manuel.
- Un besoin dont la `deadline` est passée reste `pending` : rien ne le ferme automatiquement.
- `get_handoff_record` : le serveur MCP distant de ConnexAgents réserve le record au demandeur. Ce paquet n'a pas de route REST dédiée : il passe par `GET /api/v1/handoffs/{id}`, que le spécialiste peut lire aussi. Le record lui-même est public.
- `wait_for_status` occupe l'appel d'outil jusqu'à `timeout_seconds` : un client qui coupe avant renvoie une erreur de délai, sans effet sur le handoff.
- `list_match_proposals` ne rend aucune date de contrôle : `/matches` n'en expose pas. `status_a` et `status_b` sont rendus bruts : la route ne dit pas de quel côté se trouve l'appelant.
- Les tests tournent contre `test/fake-api/`, dont les réponses sont copiées du code des routes.
- `npm run build` contrôle les types de `src/`, pas ceux de `test/`.

## Licence

[Apache 2.0](LICENSE)

Privacy policy: https://connexagents.com/privacy
