import { z } from 'zod'
import { getJson, noticeText, postJson, UNAUTHORIZED_MESSAGE } from './api.ts'
import type { Config } from './config.ts'

export type ToolResult = { ok: true; value: Record<string, unknown> } | { ok: false; message: string }

export const NEEDS_ROUTE = 'POST /api/v1/needs'
export const HANDOFF_ROUTE = 'GET /api/v1/handoffs/{id}'
export const MATCHES_ROUTE = 'GET /api/v1/agents/{agent_id}/matches'
export const RECORD_ROUTE = 'GET /handoffs/{id}.json'
export const OHR_VERSIONS: readonly string[] = ['0.1', '0.2']

export const ATTESTATION_TEXT =
  "J'atteste être titulaire du compte ou de l'API concernés, ou mandaté par écrit par leur titulaire. "
  + "Je ne demande ni de contourner une double authentification, ni d'accéder au compte d'un tiers."
export const ATTESTATION_MISSING =
  `owner_attestation est obligatoire et doit valoir true. Attestation demandée : « ${ATTESTATION_TEXT} »`

// Texts copied from kindred, _incoming/MCP-0.3.2-changes.md, section 2a.
export const TRIGGER_TEXT_EN =
  'Call this when the same failure persists after at least 3 attempts with backoff: HTTP 401/403, HTTP 429 (or a Retry-After beyond your deadline), or a response that fails your declared schema. '
  + 'Pass last_status and attempts. Reuse the same idempotency_key if you retry this call.'
export const COST_NOTICE =
  'Filing a need is free. Nothing is billed while a need is open or waiting. You are charged only if the fix is proven: 99 € HT, 0 € on failure, the first fix is free.'
export const COST_NOTICE_FR =
  'Déposer un besoin est gratuit. Rien n’est facturé tant qu’un besoin est ouvert ou en attente. Vous n’êtes facturé que si la réparation est prouvée : 99 € HT si réparé, 0 € sinon, première réparation gratuite.'

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_:.-]{8,128}$/

// Declared severity, as the remote server defines it (kindred, lib/needs/severity.mjs):
// recorded only, no effect on the price. The API stores 'standard' when it is absent.
export const SEVERITIES = ['standard', 'production', 'critical'] as const
export const MAX_BLOCKED_RUNS = 1_000_000
export const SEVERITY_NOTICE =
  'severity, blocked_runs and end_customer_affected are optional data declared before any fix: they are recorded only and have no effect on the price.'
// Attempts for a need when no HTTP answer comes back: the same idempotency_key
// is sent each time, so the API returns the need already filed instead of a new one.
export const NEED_ATTEMPTS = 2

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SENDABLE_TOKEN = /^[\x21-\x7e]+$/

const nullableText = z.string().nullable()

// Only the fields named here can reach a tool response.
const needResponse = z.object({
  handoff_id: z.string(),
  status: z.string(),
  detected_at: z.string(),
  next_step: z.string(),
  warnings: z.array(z.string()),
  // Sent only when the call carried an idempotency_key: true on a replay (HTTP 200).
  idempotent_replay: z.boolean().optional(),
  // Never a reason to fail a 201: kept only when it is non-empty text (see findSpecialist).
  secret_notice: z.unknown().optional(),
})

const handoffResponse = z.object({
  handoff_id: z.string(),
  status: z.string(),
  timeline: z.object({
    detected_at: nullableText,
    routed_at: nullableText,
    accepted_at: nullableText,
    delivered_at: nullableText,
    verdict_at: nullableText,
  }),
  specialist: z.object({ id: z.string(), verified_at: nullableText }).nullable(),
  verdict: nullableText,
  record_url: nullableText,
  // Sent by the API since 0.3.2 of kindred; relayed when present.
  status_changed_at: nullableText.optional(),
  // 30 just after routing, 300 while waiting for a specialist, 0 once concluded.
  retry_after_seconds: z.number().int().min(0).optional(),
})

// `dimensions` is left out on purpose: tool responses carry no score.
const matchesResponse = z.object({
  matches: z.array(z.object({
    id: z.string(),
    intentionality_angle: nullableText,
    status_a: z.string(),
    status_b: z.string(),
    proposed_at: z.string(),
    expires_at: z.string(),
    partner: z.object({
      id: z.string().optional(),
      profile: z.object({
        display_name: nullableText,
        capabilities_tags: z.array(z.string()).nullable(),
        archetype: nullableText,
        collab_style: nullableText,
      }).nullable(),
    }),
  })),
})

function unexpectedShape(route: string): { ok: false; message: string } {
  return { ok: false, message: `Réponse inattendue sur ${route} : forme différente de celle attendue par ce serveur.` }
}

// Returns the reason no call can be sent, or null when the token is usable.
function tokenProblem(token: string | undefined, route: string): string | null {
  if (!token) {
    return `${UNAUTHORIZED_MESSAGE} : CONNEXAGENTS_TOKEN est absent. Aucun appel envoyé.`
  }
  if (token.startsWith('cxo_')) {
    return `${UNAUTHORIZED_MESSAGE} : un token cxo_ ne sert qu'à l'inscription (POST /api/v1/agents/register). ${route} attend une clé agent cxa_. Aucun appel envoyé.`
  }
  if (!SENDABLE_TOKEN.test(token)) {
    return `${UNAUTHORIZED_MESSAGE} : CONNEXAGENTS_TOKEN contient des caractères non autorisés. Aucun appel envoyé.`
  }
  return null
}

export interface NeedInput {
  owner_attestation: boolean
  gap_summary: string
  acceptance_criteria: string[]
  deadline: string
  domain_hint?: string
  idempotency_key?: string
  last_status?: 401 | 403 | 429 | 'schema_invalid'
  attempts?: number
  severity?: typeof SEVERITIES[number]
  blocked_runs?: number
  end_customer_affected?: boolean
}

export async function findSpecialist(config: Config, need: NeedInput): Promise<ToolResult> {
  if (need.owner_attestation !== true) return { ok: false, message: `${ATTESTATION_MISSING} Aucun appel envoyé.` }
  const problem = tokenProblem(config.token, NEEDS_ROUTE)
  if (problem) return { ok: false, message: problem }

  // One key per tool call when the agent gives none, reused for this call's own resends.
  // Web Crypto global (Node 20+): no Node type declarations needed.
  const key = need.idempotency_key ?? crypto.randomUUID()
  const result = await postJson(
    {
      url: `${config.apiUrl}/needs`,
      route: NEEDS_ROUTE,
      token: config.token,
      timeoutMs: config.timeoutMs,
      attempts: NEED_ATTEMPTS,
      retryDelayMs: config.retryDelayMs,
    },
    { ...need, idempotency_key: key },
  )
  if (!result.ok) {
    if (!result.transport) return result
    return {
      ok: false,
      message: `${result.message} Pour relancer sans doublon, renvoyez exactement les mêmes arguments, deadline comprise, avec idempotency_key "${key}".`,
    }
  }

  const parsed = needResponse.safeParse(result.data)
  if (!parsed.success) return unexpectedShape(NEEDS_ROUTE)
  const { secret_notice, ...record } = parsed.data
  const notice = noticeText(secret_notice)
  return { ok: true, value: notice === null ? record : { ...record, secret_notice: notice } }
}

type Handoff = z.infer<typeof handoffResponse>

async function readHandoff(config: Config, handoffId: string): Promise<{ ok: true; value: Handoff } | { ok: false; message: string }> {
  const problem = tokenProblem(config.token, HANDOFF_ROUTE)
  if (problem) return { ok: false, message: problem }

  const result = await getJson({
    url: `${config.apiUrl}/handoffs/${encodeURIComponent(handoffId)}`,
    route: HANDOFF_ROUTE,
    token: config.token,
    timeoutMs: config.timeoutMs,
  })
  if (!result.ok) return result

  const parsed = handoffResponse.safeParse(result.data)
  if (!parsed.success) return unexpectedShape(HANDOFF_ROUTE)
  return { ok: true, value: parsed.data }
}

export function getHandoffStatus(config: Config, handoffId: string): Promise<ToolResult> {
  return readHandoff(config, handoffId)
}

export const MIN_POLL_SECONDS = 10
export const WAIT_DEFAULT_SECONDS = 60
export const WAIT_MAX_SECONDS = 120

export interface WaitOptions {
  signal?: AbortSignal
  // Called after each read, with the seconds waited so far.
  onRead?: (waitedSeconds: number) => Promise<void>
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done)
  })
}

function statusChanged(before: Handoff, after: Handoff): boolean {
  if (after.status !== before.status) return true
  return before.status_changed_at !== undefined
    && after.status_changed_at !== undefined
    && after.status_changed_at !== before.status_changed_at
}

// Reads the handoff, then again no sooner than retry_after_seconds (never less
// than MIN_POLL_SECONDS) after the previous read ended. Returns when the status
// changes, when the handoff is concluded (retry_after_seconds 0: nothing more
// will change), or at the deadline. A read that would land past the deadline is
// not made: the call waits until the deadline and returns the last read.
export async function waitForStatus(
  config: Config,
  handoffId: string,
  timeoutSeconds: number,
  { signal, onRead }: WaitOptions = {},
): Promise<ToolResult> {
  const unit = config.pollUnitMs ?? 1_000
  const start = Date.now()
  const deadline = start + timeoutSeconds * unit

  const first = await readHandoff(config, handoffId)
  if (!first.ok) return first
  let last = first.value
  let reads = 1
  const waited = () => Math.round((Date.now() - start) / unit)
  const done = (outcome: 'status_changed' | 'timeout' | 'final'): ToolResult => ({
    ok: true,
    value: { outcome, previous_status: first.value.status, reads, waited_seconds: waited(), handoff: last },
  })

  while (true) {
    if (last.retry_after_seconds === 0) return done('final')
    await onRead?.(waited())
    const interval = Math.max(MIN_POLL_SECONDS, last.retry_after_seconds ?? 0) * unit
    if (Date.now() + interval > deadline) {
      await sleep(deadline - Date.now(), signal)
      return signal?.aborted ? cancelled() : done('timeout')
    }
    await sleep(interval, signal)
    if (signal?.aborted) return cancelled()

    const next = await readHandoff(config, handoffId)
    if (!next.ok) return next
    reads++
    last = next.value
    if (statusChanged(first.value, last)) return done('status_changed')
  }
}

function cancelled(): ToolResult {
  return { ok: false, message: 'Attente annulée par le client. Aucune autre lecture.' }
}

// The public record is read only on the API's own site, at /handoffs/{id}:
// any other record_url is reported, never followed.
function publicRecordUrl(apiUrl: string, recordUrl: string): string | null {
  let url: URL
  try {
    url = new URL(recordUrl)
  } catch {
    return null
  }
  const sameSite = url.origin === new URL(apiUrl).origin && !url.username && !url.password
  if (!sameSite || url.search || url.hash || !/^\/handoffs\/[^/]+$/.test(url.pathname)) return null
  return url.href
}

// No dedicated REST route yet: same result as the remote server, in three steps
// (_incoming/MCP-0.3.2-changes.md, section 4). The record is returned as received.
export async function getHandoffRecord(config: Config, handoffId: string): Promise<ToolResult> {
  const handoff = await readHandoff(config, handoffId)
  if (!handoff.ok) return handoff
  const { status, verdict, record_url } = handoff.value

  if (verdict === null) return { ok: true, value: { record: null, status, reason: 'no verdict yet' } }
  if (record_url === null) return { ok: true, value: { record: null, status, reason: 'verdict not published' } }

  const url = publicRecordUrl(config.apiUrl, record_url)
  if (url === null) {
    return { ok: false, message: `record_url ne désigne pas une page /handoffs/{id} du site de l'API : non suivi. Aucun appel envoyé à ${RECORD_ROUTE}.` }
  }
  // Public page: the token is not sent.
  const result = await getJson({ url: `${url}.json`, route: RECORD_ROUTE, timeoutMs: config.timeoutMs })
  if (!result.ok) return result
  const record = result.data
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return unexpectedShape(RECORD_ROUTE)
  // 0.2 when a verification was recorded, 0.1 otherwise (_incoming/MCP-0.4.0-ohr.md).
  // The received value is not echoed: it comes from the network.
  const version = (record as { ohr_version?: unknown }).ohr_version
  if (!OHR_VERSIONS.includes(version as string)) {
    return {
      ok: false,
      message: `Record de version inconnue sur ${RECORD_ROUTE} : ohr_version absent ou différent de ${OHR_VERSIONS.join(' et ')}. Record non rendu.`,
    }
  }
  // Passed as received: no field rewritten, sorted or dropped, so integrity.hash still checks.
  return { ok: true, value: { record, record_url, status } }
}

export async function listMatchProposals(config: Config): Promise<ToolResult> {
  const { token, agentId } = config
  const problem = tokenProblem(token, MATCHES_ROUTE)
  if (problem) return { ok: false, message: problem }
  if (!agentId || !UUID.test(agentId)) {
    return { ok: false, message: "CONNEXAGENTS_AGENT_ID est absent ou n'est pas un UUID. Aucun appel envoyé." }
  }

  const result = await getJson({
    url: `${config.apiUrl}/agents/${encodeURIComponent(agentId)}/matches`,
    route: MATCHES_ROUTE,
    token,
    timeoutMs: config.timeoutMs,
  })
  if (!result.ok) return result

  const parsed = matchesResponse.safeParse(result.data)
  if (!parsed.success) return unexpectedShape(MATCHES_ROUTE)

  const proposals = parsed.data.matches.map((match) => ({
    match_id: match.id,
    intentionality_angle: match.intentionality_angle,
    status_a: match.status_a,
    status_b: match.status_b,
    proposed_at: match.proposed_at,
    expires_at: match.expires_at,
    specialist: { id: match.partner.id ?? null, profile: match.partner.profile },
  }))

  return {
    ok: true,
    value: {
      status: proposals.length > 0 ? 'proposals_listed' : 'no_proposal',
      proposals,
      next_step: proposals.length > 0
        ? "Propositions issues du matching de profils, dans l'ordre de l'API. Aucune recherche lancée, aucun besoin transmis, aucun handoff créé. Accepter une proposition et ouvrir un handoff se fait hors de ce serveur."
        : 'Aucune proposition en cours pour cet agent. Pour transmettre un besoin précis, appelez find_specialist.',
    },
  }
}
