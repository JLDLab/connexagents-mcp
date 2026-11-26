// `transport` marks a failure with no HTTP answer: the request may or may not have been applied.
export type ApiResult = { ok: true; data: unknown } | { ok: false; message: string; transport?: true }

export const UNAUTHORIZED_MESSAGE = 'token opérateur manquant ou invalide'

// secret_notice is sent by the API when it removed a secret from a need.
// Its text is relayed as it is, whatever it says, as long as it is non-empty text.
export function noticeText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

interface ApiRequest {
  url: string
  // Route template, with no identifier in it.
  route: string
  token?: string
  timeoutMs: number
  // Total attempts when no HTTP answer comes back (timeout, connection error). Default 1.
  // Only for a request the API recognises when it is sent again (idempotency_key).
  attempts?: number
  retryDelayMs?: number
}

const DEFAULT_RETRY_DELAY_MS = 1_000

const TOKEN_PATTERN = /\b(?:cxa|cxo|knd)_[A-Za-z0-9_-]+/g
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g
const MAX_DETAIL_CHARS = 200

// A write that got no answer may still have been applied: the caller must know.
const UNKNOWN_WRITE_OUTCOME = " L'écriture a pu aboutir : vérifiez avant de relancer."

function secretNoticeOf(body: string): string {
  try {
    const notice = noticeText((JSON.parse(body) as { secret_notice?: unknown } | null)?.secret_notice)
    return notice === null ? '' : ` ${notice}`
  } catch {
    return ''
  }
}

function apiErrorDetail(body: string, token: string | undefined): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return ''
  }
  const error = (parsed as { error?: unknown } | null)?.error
  if (typeof error !== 'string' || !error.trim()) return ''
  const masked = (token ? error.split(token).join('[masqué]') : error)
    .replace(TOKEN_PATTERN, '[masqué]')
    .replace(CONTROL_CHARS, ' ')
    .trim()
  return ` : ${Array.from(masked).slice(0, MAX_DETAIL_CHARS).join('')}`
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Sends again only when no HTTP answer came back, and only as many times as
// `attempts` allows. Any HTTP status, error or not, ends the call. Redirects
// are reported, not followed, so the token cannot be carried to another address.
async function send(request: ApiRequest, method: 'GET' | 'POST', payload?: unknown): Promise<ApiResult> {
  const attempts = Math.max(1, request.attempts ?? 1)
  let result: ApiResult = { ok: false, message: '' }
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await wait(request.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS)
    result = await sendOnce(request, method, payload, attempts)
    if (result.ok || !result.transport) return result
  }
  return result
}

async function sendOnce(
  { url, route, token, timeoutMs }: ApiRequest,
  method: 'GET' | 'POST',
  payload: unknown,
  attempts: number,
): Promise<ApiResult> {
  const unknownOutcome = method === 'POST' ? UNKNOWN_WRITE_OUTCOME : ''
  const tries = attempts > 1 ? ` (${attempts} tentatives)` : ''
  let response: Response
  let body: string
  try {
    response = await fetch(url, {
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: 'application/json',
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    })
    body = await response.text()
  } catch (err) {
    const name = (err as Error).name
    if (name === 'TimeoutError' || name === 'AbortError') {
      return { ok: false, transport: true, message: `Délai de ${timeoutMs / 1000} s dépassé sur ${route}${tries}. Aucune nouvelle tentative.${unknownOutcome}` }
    }
    // Only a system code: the raw message of a fetch error is never relayed.
    const code = (err as { cause?: { code?: unknown } }).cause?.code
    const suffix = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : ''
    return { ok: false, transport: true, message: `Appel impossible sur ${route}${suffix}${tries}. Aucune nouvelle tentative.${unknownOutcome}` }
  }

  if (response.status === 401) {
    return { ok: false, message: `${UNAUTHORIZED_MESSAGE} (HTTP 401 sur ${route}).` }
  }
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, message: `Erreur API : HTTP ${response.status} sur ${route}${apiErrorDetail(body, token)}.${secretNoticeOf(body)}` }
  }
  try {
    return { ok: true, data: JSON.parse(body) }
  } catch {
    return { ok: false, message: `Réponse illisible (HTTP ${response.status} sur ${route}) : JSON attendu.` }
  }
}

export function getJson(request: ApiRequest): Promise<ApiResult> {
  return send(request, 'GET')
}

export function postJson(request: ApiRequest, payload: unknown): Promise<ApiResult> {
  return send(request, 'POST', payload)
}
