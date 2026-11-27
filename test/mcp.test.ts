import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { after, afterEach, before, describe, it } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ConfigError, DEFAULT_API_URL, loadConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { createServer, VERSION } from '../src/server.ts'
import { ATTESTATION_TEXT, COST_NOTICE, COST_NOTICE_FR, NEED_ATTEMPTS, TRIGGER_TEXT_EN, WAIT_DEFAULT_SECONDS } from '../src/tools.ts'
import {
  ATTESTATION_REQUIRED,
  BAIT,
  CONCLUDED_HANDOFF_FIXTURE,
  CONCLUDED_HANDOFF_ID,
  FAKE_AGENT_ID,
  MATCHES_FIXTURE,
  NEXT_STEP_FIXTURE,
  OHR_RECORD_02_BLOCK_FIXTURE,
  OHR_RECORD_02_VERIFICATION_FIXTURE,
  OHR_RECORD_FIXTURE,
  PENDING_HANDOFF_ID,
  PUBLISHED_HANDOFF_ID,
  UNPUBLISHED_HANDOFF_ID,
  matchRoute,
  startFakeApi,
} from './fake-api/server.ts'
import type { FakeApi } from './fake-api/server.ts'

// Generated at each run: no key is written in the test files.
const TOKEN = `cxa_${randomBytes(32).toString('hex')}`

// Text the API sends today; the server relays any non-empty text, not only this one.
const SECRET_NOTICE =
  "Un secret a été détecté dans votre demande. Il a été supprimé avant tout enregistrement et n'a été transmis à personne. "
  + 'Par prudence, révoquez-le chez votre fournisseur et générez-en un nouveau.'

const NEED = {
  owner_attestation: true,
  gap_summary: 'GET /orders?since=2026-10-01 renvoie 401 après échange OAuth2.',
  acceptance_criteria: ['GET /orders?since=… renvoie 200'],
  deadline: '2026-11-20T18:00:00Z',
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

type ToolResponse = {
  isError?: boolean
  content: { type: string; text: string }[]
  structuredContent?: Record<string, any>
}

async function callWith(config: Partial<Config>, api: FakeApi, name: string, args: Record<string, unknown> = {}) {
  const server = createServer({ apiUrl: api.apiUrl, token: TOKEN, agentId: FAKE_AGENT_ID, timeoutMs: 10_000, ...config })
  const client = new Client({ name: 'test', version: '0.0.0' })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  try {
    return await client.callTool({ name, arguments: args }) as ToolResponse
  } finally {
    await client.close()
  }
}

function respondWith(api: FakeApi, status: number, body: unknown) {
  api.setOverride((_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
  })
}

describe('connexagents-mcp', () => {
  let api: FakeApi

  before(async () => {
    api = await startFakeApi(TOKEN)
  })
  afterEach(() => {
    api.setOverride(null)
    api.requests.length = 0
  })
  after(() => api.close())

  describe('de bout en bout, en stdio', () => {
    it('dépôt du besoin puis lecture du statut, sans secret dans la sortie', async () => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['src/index.ts'],
        env: {
          CONNEXAGENTS_API_URL: api.apiUrl,
          CONNEXAGENTS_TOKEN: TOKEN,
          PATH: process.env.PATH ?? '',
        },
        stderr: 'pipe',
      })
      let stderr = ''
      transport.stderr?.on('data', (chunk) => { stderr += String(chunk) })
      const client = new Client({ name: 'test', version: '0.0.0' })
      await client.connect(transport)
      try {
        const { tools } = await client.listTools()
        assert.deepEqual(tools.map((tool) => tool.name).sort(), ['find_specialist', 'get_handoff_record', 'get_handoff_status', 'list_match_proposals', 'wait_for_status'])

        const need = await client.callTool({ name: 'find_specialist', arguments: NEED }) as ToolResponse
        assert.equal(need.isError, undefined)
        assert.equal(need.structuredContent?.status, 'pending')

        const status = await client.callTool({
          name: 'get_handoff_status',
          arguments: { handoff_id: need.structuredContent?.handoff_id },
        }) as ToolResponse
        assert.equal(status.structuredContent?.handoff_id, need.structuredContent?.handoff_id)
        assert.equal(status.structuredContent?.status, 'pending')
        assert.equal(status.structuredContent?.timeline.detected_at, need.structuredContent?.detected_at)
        assert.equal(status.structuredContent?.specialist, null)

        assert.ok(!JSON.stringify([tools, need, status]).includes(TOKEN))
      } finally {
        await client.close()
      }
      assert.ok(!stderr.includes(TOKEN), 'le token ne doit pas apparaître sur stderr')
    })
  })

  describe('find_specialist', () => {
    it('poste le besoin sur POST /api/v1/needs et rend le contrat, sans score', async () => {
      const response = await callWith({ agentId: undefined }, api, 'find_specialist', { ...NEED, domain_hint: 'api-auth' })
      assert.equal(response.isError, undefined)
      assert.equal(api.requests.length, 1)
      assert.equal(api.requests[0].method, 'POST')
      assert.equal(api.requests[0].path, '/api/v1/needs')
      assert.equal(api.requests[0].authorization, `Bearer ${TOKEN}`)
      const { idempotency_key: key, ...sent } = api.requests[0].body as Record<string, unknown>
      assert.deepEqual(sent, { ...NEED, domain_hint: 'api-auth' })
      assert.match(String(key), UUID_PATTERN)
      assert.equal((api.requests[0].body as { owner_attestation?: unknown }).owner_attestation, true)

      const out = response.structuredContent
      assert.deepEqual(Object.keys(out ?? {}).sort(), ['detected_at', 'handoff_id', 'idempotent_replay', 'next_step', 'status', 'warnings'])
      assert.equal(out?.idempotent_replay, false)
      assert.equal(out?.status, 'pending')
      assert.equal(out?.next_step, NEXT_STEP_FIXTURE)
      assert.deepEqual(out?.warnings, [])
      assert.ok(!JSON.stringify(response).includes(BAIT))
    })

    it('n\'envoie jamais de detected_at fourni par le client', async () => {
      await callWith({}, api, 'find_specialist', { ...NEED, detected_at: '2020-01-01T00:00:00Z' })
      assert.ok(!('detected_at' in (api.requests[0].body as object)))
    })

    it('champ requis absent ou aucun critère : refusé par le schéma, aucun appel réseau', async () => {
      for (const args of [{}, { ...NEED, acceptance_criteria: [] }, { ...NEED, deadline: undefined }]) {
        const response = await callWith({}, api, 'find_specialist', args)
        assert.equal(response.isError, true)
      }
      assert.equal(api.requests.length, 0)
    })

    it('owner_attestation absent : refusé avec le texte de l\'attestation, aucun appel réseau', async () => {
      const { owner_attestation: _omitted, ...withoutAttestation } = NEED
      const response = await callWith({}, api, 'find_specialist', withoutAttestation)
      assert.equal(response.isError, true)
      assert.ok(response.content[0].text.includes(ATTESTATION_TEXT), response.content[0].text)
      assert.equal(api.requests.length, 0)
    })

    it('owner_attestation false : refusé avec le texte de l\'attestation, aucun appel réseau', async () => {
      const response = await callWith({}, api, 'find_specialist', { ...NEED, owner_attestation: false })
      assert.equal(response.isError, true)
      assert.ok(response.content[0].text.includes(ATTESTATION_TEXT), response.content[0].text)
      assert.match(response.content[0].text, /Aucun appel envoyé\.$/)
      assert.equal(api.requests.length, 0)
    })

    it('owner_attestation "true", 1 ou null : refusé avec le texte de l\'attestation, aucun appel réseau', async () => {
      for (const value of ['true', 1, null]) {
        const response = await callWith({}, api, 'find_specialist', { ...NEED, owner_attestation: value })
        assert.equal(response.isError, true)
        assert.ok(response.content[0].text.includes(ATTESTATION_TEXT), response.content[0].text)
      }
      assert.equal(api.requests.length, 0)
    })

    it('201 avec secret_notice : transmis tel quel, en premier bloc et dans structuredContent', async () => {
      respondWith(api, 201, {
        handoff_id: '00000000-0000-4000-8000-0000000000d1',
        status: 'pending',
        detected_at: '2026-11-21T08:00:00.000Z',
        next_step: NEXT_STEP_FIXTURE,
        warnings: ['gap_summary'],
        secret_notice: SECRET_NOTICE,
      })
      const response = await callWith({}, api, 'find_specialist', NEED)
      assert.equal(response.isError, undefined)
      assert.equal(response.structuredContent?.secret_notice, SECRET_NOTICE)
      assert.equal(response.content[0].text, `secret_notice : ${SECRET_NOTICE}`)
      assert.equal(response.structuredContent?.handoff_id, '00000000-0000-4000-8000-0000000000d1')
    })

    it('201 sans secret_notice : aucun bloc de notice', async () => {
      const response = await callWith({}, api, 'find_specialist', NEED)
      assert.equal(response.content.length, 1)
      assert.ok(!('secret_notice' in (response.structuredContent ?? {})))
    })

    it('201 avec un secret_notice d\'un autre texte : succès, texte reçu relayé tel quel', async () => {
      const otherNotice = 'Clé détectée et retirée. Révoquez-la chez son fournisseur.'
      respondWith(api, 201, {
        handoff_id: '00000000-0000-4000-8000-0000000000d2',
        status: 'pending',
        detected_at: '2026-11-21T08:00:00.000Z',
        next_step: NEXT_STEP_FIXTURE,
        warnings: [],
        secret_notice: otherNotice,
      })
      const response = await callWith({}, api, 'find_specialist', NEED)
      assert.equal(response.isError, undefined)
      assert.equal(response.content[0].text, `secret_notice : ${otherNotice}`)
      assert.equal(response.structuredContent?.secret_notice, otherNotice)
      assert.equal(response.structuredContent?.handoff_id, '00000000-0000-4000-8000-0000000000d2')
    })

    it('201 avec un secret_notice vide ou non textuel : succès, aucune notice', async () => {
      for (const secret_notice of ['', '   ', null, 42]) {
        respondWith(api, 201, {
          handoff_id: '00000000-0000-4000-8000-0000000000d3',
          status: 'pending',
          detected_at: '2026-11-21T08:00:00.000Z',
          next_step: NEXT_STEP_FIXTURE,
          warnings: [],
          secret_notice,
        })
        const response = await callWith({}, api, 'find_specialist', NEED)
        assert.equal(response.isError, undefined)
        assert.equal(response.content.length, 1)
        assert.ok(!('secret_notice' in (response.structuredContent ?? {})))
      }
    })

    it('400 avec secret_notice : la notice termine le message d\'erreur', async () => {
      respondWith(api, 400, { error: 'gap_summary must be 20 to 500 characters.', secret_notice: SECRET_NOTICE })
      const response = await callWith({}, api, 'find_specialist', NEED)
      assert.equal(response.isError, true)
      assert.ok(response.content[0].text.endsWith(` ${SECRET_NOTICE}`))
      assert.match(response.content[0].text, /^Erreur API : HTTP 400 sur POST \/api\/v1\/needs : gap_summary/)
    })

    it('429 avec un secret_notice d\'un autre texte : relayé à la fin du message', async () => {
      respondWith(api, 429, { error: 'refusé', secret_notice: 'Secret retiré, révoquez-le.' })
      const response = await callWith({}, api, 'find_specialist', NEED)
      assert.equal(response.content[0].text, 'Erreur API : HTTP 429 sur POST /api/v1/needs : refusé. Secret retiré, révoquez-le.')
    })

    it('400 ATTESTATION_REQUIRED de l\'API : relayé tel quel', async () => {
      respondWith(api, 400, { error: ATTESTATION_REQUIRED, field: 'owner_attestation' })
      const response = await callWith({}, api, 'find_specialist', NEED)
      assert.equal(response.content[0].text, `Erreur API : HTTP 400 sur POST /api/v1/needs : ${ATTESTATION_REQUIRED}.`)
    })

    it('400 : relaie le message de validation de l\'API', async () => {
      const response = await callWith({}, api, 'find_specialist', { ...NEED, gap_summary: 'trop court' })
      assert.equal(response.content[0].text, 'Erreur API : HTTP 400 sur POST /api/v1/needs : gap_summary must be 20 to 500 characters..')
    })

    it('429 : relaie la limite, un seul appel', async () => {
      respondWith(api, 429, { error: 'Too many open needs: an agent can have at most 5 at a time.', max_open_needs: 5 })
      const response = await callWith({}, api, 'find_specialist', NEED)
      assert.match(response.content[0].text, /HTTP 429 sur POST \/api\/v1\/needs : Too many open needs/)
      assert.equal(api.requests.length, 1)
    })

    it('401 : message attendu, sans le token', async () => {
      const response = await callWith({ token: 'cxa_wrong' }, api, 'find_specialist', NEED)
      assert.equal(response.content[0].text, 'token opérateur manquant ou invalide (HTTP 401 sur POST /api/v1/needs).')
    })

    it('token cxo_ ou absent : aucun appel réseau', async () => {
      assert.match((await callWith({ token: 'cxo_abc123' }, api, 'find_specialist', NEED)).content[0].text, /attend une clé agent cxa_/)
      assert.match((await callWith({ token: undefined }, api, 'find_specialist', NEED)).content[0].text, /CONNEXAGENTS_TOKEN est absent/)
      assert.equal(api.requests.length, 0)
    })

    it('timeout : une seule relance, même clé, puis signale que l\'écriture a pu aboutir', async () => {
      api.setOverride(() => true) // never answers
      const response = await callWith({ timeoutMs: 50, retryDelayMs: 10 }, api, 'find_specialist', NEED)
      assert.equal(api.requests.length, NEED_ATTEMPTS)
      assert.equal(NEED_ATTEMPTS, 2)
      const text = response.content[0].text
      assert.match(text, /\(2 tentatives\)\. Aucune nouvelle tentative\. L'écriture a pu aboutir/)
      const key = /idempotency_key "([^"]+)"/.exec(text)?.[1]
      assert.match(String(key), UUID_PATTERN)
      assert.match(text, /mêmes arguments, deadline comprise/)
    })

    it('timeout puis réponse : la relance porte la même clé et le même contenu, le rejeu est un succès', async () => {
      let calls = 0
      api.setOverride(() => (++calls === 1 ? true : false)) // first call never answers
      const response = await callWith({ timeoutMs: 200, retryDelayMs: 10 }, api, 'find_specialist', NEED)
      assert.equal(response.isError, undefined)
      assert.equal(api.requests.length, 2)
      assert.equal(response.structuredContent?.status, 'pending')
    })

    it('erreur HTTP (503, 409…) : jamais de relance', async () => {
      respondWith(api, 503, {})
      await callWith({ retryDelayMs: 10 }, api, 'find_specialist', NEED)
      assert.equal(api.requests.length, 1)
    })

    it('sans idempotency_key : une clé neuve à chaque appel, deux besoins distincts', async () => {
      const first = await callWith({}, api, 'find_specialist', NEED)
      const second = await callWith({}, api, 'find_specialist', NEED)
      const keys = api.requests.map((req) => (req.body as { idempotency_key?: unknown }).idempotency_key)
      assert.notEqual(keys[0], keys[1])
      assert.notEqual(first.structuredContent?.handoff_id, second.structuredContent?.handoff_id)
    })

    it('idempotency_key fourni : envoyé tel quel ; même clé, même contenu → 200, même handoff_id, succès', async () => {
      const args = { ...NEED, idempotency_key: 'run-42:need.1', last_status: 401, attempts: 3 }
      const first = await callWith({}, api, 'find_specialist', args)
      const replay = await callWith({}, api, 'find_specialist', args)
      assert.deepEqual(api.requests[0].body, args)
      assert.equal(first.structuredContent?.idempotent_replay, false)
      assert.equal(replay.isError, undefined)
      assert.equal(replay.structuredContent?.idempotent_replay, true)
      assert.equal(replay.structuredContent?.handoff_id, first.structuredContent?.handoff_id)
    })

    it('même clé, autre contenu : 409 relayé comme erreur d\'outil', async () => {
      const key = 'key-409-conflict'
      await callWith({}, api, 'find_specialist', { ...NEED, idempotency_key: key })
      const response = await callWith({}, api, 'find_specialist', { ...NEED, idempotency_key: key, attempts: 4 })
      assert.equal(response.isError, true)
      assert.match(response.content[0].text, /^Erreur API : HTTP 409 sur POST \/api\/v1\/needs/)
    })

    it('last_status "schema_invalid" ou 429 : accepté et transmis', async () => {
      for (const last_status of ['schema_invalid', 429]) {
        await callWith({}, api, 'find_specialist', { ...NEED, last_status })
      }
      assert.deepEqual(api.requests.map((req) => (req.body as { last_status?: unknown }).last_status), ['schema_invalid', 429])
    })

    it('idempotency_key, last_status ou attempts hors contrat : refusé par le schéma, aucun appel réseau', async () => {
      for (const extra of [
        { idempotency_key: 'short' },
        { idempotency_key: 'has space in it' },
        { idempotency_key: 'x'.repeat(129) },
        { last_status: 500 },
        { last_status: '401' },
        { last_status: 'other' },
        { attempts: 0 },
        { attempts: 1.5 },
        { attempts: 1_000_001 },
      ]) {
        const response = await callWith({}, api, 'find_specialist', { ...NEED, ...extra })
        assert.equal(response.isError, true, JSON.stringify(extra))
      }
      assert.equal(api.requests.length, 0)
    })

    it('gravité : valeurs du serveur distant acceptées et transmises telles quelles', async () => {
      const cases = [
        { severity: 'standard' },
        { severity: 'production', blocked_runs: 0, end_customer_affected: false },
        { severity: 'critical', blocked_runs: 40, end_customer_affected: true },
        { blocked_runs: 1_000_000 },
        { end_customer_affected: true },
      ]
      for (const extra of cases) {
        const response = await callWith({}, api, 'find_specialist', { ...NEED, ...extra })
        assert.equal(response.isError, undefined, JSON.stringify(extra))
      }
      assert.deepEqual(api.requests.map((req) => {
        const { idempotency_key: _key, ...sent } = req.body as Record<string, unknown>
        return sent
      }), cases.map((extra) => ({ ...NEED, ...extra })))
    })

    it('gravité hors contrat : refusée par le schéma, aucun appel réseau', async () => {
      for (const extra of [
        { severity: 'urgent' },
        { severity: 'CRITICAL' },
        { severity: '' },
        { severity: 3 },
        { severity: null },
        { blocked_runs: -1 },
        { blocked_runs: 2.5 },
        { blocked_runs: '40' },
        { blocked_runs: 1_000_001 },
        { end_customer_affected: 'oui' },
        { end_customer_affected: 1 },
      ]) {
        const response = await callWith({}, api, 'find_specialist', { ...NEED, ...extra })
        assert.equal(response.isError, true, JSON.stringify(extra))
      }
      assert.equal(api.requests.length, 0)
    })

    it('sans champ de gravité : corps envoyé identique à la 0.3.2', async () => {
      await callWith({}, api, 'find_specialist', { ...NEED, last_status: 401, attempts: 3 })
      const sent = api.requests[0].body as Record<string, unknown>
      assert.deepEqual(Object.keys(sent).sort(), ['acceptance_criteria', 'attempts', 'deadline', 'gap_summary', 'idempotency_key', 'last_status', 'owner_attestation'])
    })

    it('rejeu idempotent : même clé et même gravité → même handoff ; même clé, autre gravité → 409', async () => {
      const key = 'key-severity-replay'
      const args = { ...NEED, idempotency_key: key, severity: 'critical', blocked_runs: 40, end_customer_affected: true }
      const first = await callWith({}, api, 'find_specialist', args)
      const replay = await callWith({}, api, 'find_specialist', args)
      assert.equal(replay.structuredContent?.idempotent_replay, true)
      assert.equal(replay.structuredContent?.handoff_id, first.structuredContent?.handoff_id)
      for (const changed of [
        { severity: 'production' },
        { blocked_runs: 41 },
        { end_customer_affected: false },
        { severity: undefined },
      ]) {
        const response = await callWith({}, api, 'find_specialist', { ...args, ...changed })
        assert.equal(response.isError, true, JSON.stringify(changed))
        assert.match(response.content[0].text, /^Erreur API : HTTP 409 sur POST \/api\/v1\/needs/)
      }
    })

    it('réponse de forme inattendue : erreur lisible', async () => {
      respondWith(api, 201, { handoff_id: 1 })
      assert.match((await callWith({}, api, 'find_specialist', NEED)).content[0].text, /Réponse inattendue sur POST \/api\/v1\/needs/)
    })
  })

  describe('list_match_proposals', () => {
    it('renvoie les propositions dans l\'ordre de la route, champs autorisés seulement', async () => {
      const { structuredContent: out } = await callWith({}, api, 'list_match_proposals')
      assert.deepEqual(Object.keys(out ?? {}).sort(), ['next_step', 'proposals', 'status'])
      assert.deepEqual(out?.proposals.map((p: any) => p.match_id), MATCHES_FIXTURE.matches.map((m) => m.id))
      assert.deepEqual(out?.proposals[0], {
        match_id: MATCHES_FIXTURE.matches[0].id,
        intentionality_angle: MATCHES_FIXTURE.matches[0].intentionality_angle,
        status_a: 'pending',
        status_b: 'pending',
        proposed_at: MATCHES_FIXTURE.matches[0].proposed_at,
        expires_at: MATCHES_FIXTURE.matches[0].expires_at,
        specialist: {
          id: MATCHES_FIXTURE.matches[0].partner.id,
          profile: {
            display_name: 'Fictional OAuth Specialist',
            capabilities_tags: ['api-integration', 'automation', 'software-development'],
            archetype: 'executor',
            collab_style: 'supports',
          },
        },
      })
      assert.equal(out?.proposals[1].specialist.profile, null)
    })

    it('ne laisse passer ni score, ni dimensions, ni contact', async () => {
      const response = await callWith({}, api, 'list_match_proposals')
      const serialized = JSON.stringify(response)
      assert.ok(!serialized.includes(BAIT))
      assert.ok(!/score|dimensions|contacts/i.test(serialized))
    })

    it('dit clairement qu\'aucune recherche n\'a eu lieu et qu\'aucun handoff n\'a été créé', async () => {
      const { structuredContent: out } = await callWith({}, api, 'list_match_proposals')
      assert.match(out?.next_step, /Aucune recherche lancée, aucun besoin transmis, aucun handoff créé/)
      assert.ok(!('handoff_id' in (out ?? {})))
    })

    it('n\'envoie aucun champ de besoin à l\'API', async () => {
      await callWith({}, api, 'list_match_proposals', { gap_summary: 'une description du blocage rencontré' })
      assert.equal(api.requests.length, 1)
      assert.equal(api.requests[0].method, 'GET')
    })

    it('liste vide : no_proposal', async () => {
      respondWith(api, 200, { agent_id: FAKE_AGENT_ID, total: 0, matches: [] })
      const { structuredContent: out } = await callWith({}, api, 'list_match_proposals')
      assert.equal(out?.status, 'no_proposal')
      assert.deepEqual(out?.proposals, [])
    })

    it('401 : message attendu, avec code et route, sans le token', async () => {
      const response = await callWith({ token: 'cxa_wrong' }, api, 'list_match_proposals')
      assert.equal(response.isError, true)
      assert.equal(
        response.content[0].text,
        'token opérateur manquant ou invalide (HTTP 401 sur GET /api/v1/agents/{agent_id}/matches).',
      )
      assert.ok(!response.content[0].text.includes('cxa_wrong'))
    })

    it('500 : code et route, et le token renvoyé par l\'API est masqué', async () => {
      respondWith(api, 500, { error: `boom ${TOKEN} cxo_abc123` })
      const response = await callWith({}, api, 'list_match_proposals')
      assert.equal(response.isError, true)
      assert.equal(response.content[0].text, 'Erreur API : HTTP 500 sur GET /api/v1/agents/{agent_id}/matches : boom [masqué] [masqué].')
    })

    it('403 : relaie le statut et le message de la route', async () => {
      const response = await callWith({ agentId: '00000000-0000-4000-8000-0000000000ff' }, api, 'list_match_proposals')
      assert.match(response.content[0].text, /HTTP 403 sur GET .*Forbidden: api_key does not match agent id/)
    })

    it('un seul appel en cas d\'erreur : pas de retry', async () => {
      respondWith(api, 503, {})
      await callWith({}, api, 'list_match_proposals')
      assert.equal(api.requests.length, 1)
    })

    it('token absent : aucun appel réseau', async () => {
      const response = await callWith({ token: undefined }, api, 'list_match_proposals')
      assert.equal(response.isError, true)
      assert.match(response.content[0].text, /^token opérateur manquant ou invalide/)
      assert.equal(api.requests.length, 0)
    })

    it('token cxo_ : refusé localement, jamais envoyé', async () => {
      const value = `cxo_${randomBytes(8).toString('hex')}`
      const response = await callWith({ token: value }, api, 'list_match_proposals')
      assert.equal(response.isError, true)
      assert.match(response.content[0].text, /attend une clé agent cxa_/)
      assert.ok(!response.content[0].text.includes(value))
      assert.equal(api.requests.length, 0)
    })

    it('token avec retour à la ligne : refusé localement, sans l\'afficher', async () => {
      const response = await callWith({ token: 'cxa_abc\nInjected: 1' }, api, 'list_match_proposals')
      assert.equal(response.isError, true)
      assert.ok(!response.content[0].text.includes('cxa_abc'))
      assert.equal(api.requests.length, 0)
    })

    it('agent_id absent ou invalide : aucun appel réseau', async () => {
      for (const agentId of [undefined, '../../admin/claims']) {
        const response = await callWith({ agentId }, api, 'list_match_proposals')
        assert.match(response.content[0].text, /CONNEXAGENTS_AGENT_ID/)
      }
      assert.equal(api.requests.length, 0)
    })

    it('timeout : message lisible, un seul appel', async () => {
      api.setOverride(() => true) // never answers
      const response = await callWith({ timeoutMs: 50 }, api, 'list_match_proposals')
      assert.equal(response.isError, true)
      assert.match(response.content[0].text, /Délai de 0\.05 s dépassé sur GET .*Aucune nouvelle tentative/)
      assert.equal(api.requests.length, 1)
    })

    it('serveur injoignable : message sans détail brut', async () => {
      const closed = await startFakeApi(TOKEN)
      const apiUrl = closed.apiUrl
      await closed.close()
      const response = await callWith({ apiUrl }, api, 'list_match_proposals')
      assert.equal(response.isError, true)
      assert.match(response.content[0].text, /^Appel impossible sur GET \/api\/v1\/agents\/\{agent_id\}\/matches/)
      assert.ok(!response.content[0].text.includes(TOKEN))
    })

    it('redirection : signalée, jamais suivie', async () => {
      api.setOverride((req, res) => {
        res.writeHead(302, { Location: `${api.apiUrl}/elsewhere` })
        res.end()
      })
      const response = await callWith({}, api, 'list_match_proposals')
      assert.match(response.content[0].text, /HTTP 302/)
      assert.equal(api.requests.length, 1)
    })

    it('2xx non JSON, ou de forme inattendue : erreur lisible', async () => {
      respondWith(api, 200, '<html></html>')
      assert.match((await callWith({}, api, 'list_match_proposals')).content[0].text, /Réponse illisible/)
      respondWith(api, 200, { matches: [{ id: 1 }] })
      assert.match((await callWith({}, api, 'list_match_proposals')).content[0].text, /Réponse inattendue/)
    })
  })

  describe('get_handoff_status', () => {
    it('lit le handoff par id avec le token, champs du contrat seulement', async () => {
      const response = await callWith({ agentId: undefined }, api, 'get_handoff_status', { handoff_id: CONCLUDED_HANDOFF_ID })
      assert.equal(api.requests[0].path, `/api/v1/handoffs/${CONCLUDED_HANDOFF_ID}`)
      assert.equal(api.requests[0].authorization, `Bearer ${TOKEN}`)
      const { specialist, score_total: _score, ...rest } = CONCLUDED_HANDOFF_FIXTURE
      assert.deepEqual(response.structuredContent, {
        ...rest,
        specialist: { id: specialist.id, verified_at: specialist.verified_at },
      })
      assert.ok(!JSON.stringify(response).includes(BAIT))
    })

    it('404 : relayé tel quel, pour un id inconnu', async () => {
      const response = await callWith({}, api, 'get_handoff_status', { handoff_id: '00000000-0000-4000-8000-0000000000ee' })
      assert.equal(response.isError, true)
      assert.equal(response.content[0].text, 'Erreur API : HTTP 404 sur GET /api/v1/handoffs/{id} : Handoff not found.')
    })

    it('id qui n\'est pas un UUID : refusé par le schéma, aucun appel réseau', async () => {
      const response = await callWith({}, api, 'get_handoff_status', { handoff_id: '../../admin/claims' })
      assert.equal(response.isError, true)
      assert.equal(api.requests.length, 0)
    })

    it('token absent : aucun appel réseau', async () => {
      const response = await callWith({ token: undefined }, api, 'get_handoff_status', { handoff_id: CONCLUDED_HANDOFF_ID })
      assert.match(response.content[0].text, /CONNEXAGENTS_TOKEN est absent/)
      assert.equal(api.requests.length, 0)
    })

    it('un seul appel en cas d\'erreur, sans mention d\'écriture', async () => {
      respondWith(api, 503, {})
      const response = await callWith({}, api, 'get_handoff_status', { handoff_id: CONCLUDED_HANDOFF_ID })
      assert.equal(api.requests.length, 1)
      assert.ok(!response.content[0].text.includes('écriture'))
    })
  })

  describe('wait_for_status', () => {
    // In these tests one second lasts 10 ms: 10 s minimum → 100 ms, 60 s → 600 ms.
    const UNIT = 10
    const WAITING = { ...CONCLUDED_HANDOFF_FIXTURE, handoff_id: PENDING_HANDOFF_ID, status: 'pending', specialist: null, verdict: null, record_url: null, status_changed_at: null }

    // Serves the handoff route with one body per read (the last one repeats), and notes when each read arrived.
    function serveReads(bodies: unknown[]): number[] {
      const times: number[] = []
      api.setOverride((req, res) => {
        times.push(Date.now())
        const body = bodies[Math.min(times.length, bodies.length) - 1]
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(body))
      })
      return times
    }

    const gaps = (times: number[]) => times.slice(1).map((time, i) => time - times[i])

    it('statut qui change : rend la main à ce moment, lectures espacées selon retry_after_seconds', async () => {
      const times = serveReads([
        { ...WAITING, retry_after_seconds: 30 },
        { ...WAITING, retry_after_seconds: 30 },
        { ...WAITING, status: 'routed', status_changed_at: '2026-11-26T10:00:00.000Z', retry_after_seconds: 30 },
      ])
      const response = await callWith({ pollUnitMs: UNIT }, api, 'wait_for_status', { handoff_id: PENDING_HANDOFF_ID, timeout_seconds: 120 })
      assert.equal(response.isError, undefined)
      const out = response.structuredContent
      assert.equal(out?.outcome, 'status_changed')
      assert.equal(out?.previous_status, 'pending')
      assert.equal(out?.handoff.status, 'routed')
      assert.equal(out?.reads, 3)
      assert.equal(times.length, 3)
      for (const gap of gaps(times)) assert.ok(gap >= 30 * UNIT - 5, `écart ${gap} ms`)
      assert.ok(api.requests.every((req) => req.path === `/api/v1/handoffs/${PENDING_HANDOFF_ID}`))
    })

    it('jamais moins de 10 s entre deux lectures, même si retry_after_seconds est plus court', async () => {
      const times = serveReads([{ ...WAITING, retry_after_seconds: 1 }])
      const response = await callWith({ pollUnitMs: UNIT }, api, 'wait_for_status', { handoff_id: PENDING_HANDOFF_ID, timeout_seconds: 45 })
      assert.equal(response.structuredContent?.outcome, 'timeout')
      // 0, 10, 20, 30 (and 40) s: the timer granularity of the test machine decides the last one.
      assert.ok(times.length >= 4 && times.length <= 5, `${times.length} lectures`)
      for (const gap of gaps(times)) assert.ok(gap >= 10 * UNIT - 5, `écart ${gap} ms`)
    })

    it('sans retry_after_seconds : 10 s entre deux lectures', async () => {
      const { retry_after_seconds: _omitted, status_changed_at: _also, ...legacy } = WAITING
      const times = serveReads([legacy])
      await callWith({ pollUnitMs: UNIT }, api, 'wait_for_status', { handoff_id: PENDING_HANDOFF_ID, timeout_seconds: 25 })
      assert.ok(times.length >= 2 && times.length <= 3, `${times.length} lectures`)
      for (const gap of gaps(times)) assert.ok(gap >= 10 * UNIT - 5, `écart ${gap} ms`)
    })

    it('délai expiré : une seule lecture si la suivante tomberait après, attend jusqu\'au délai', async () => {
      const times = serveReads([{ ...WAITING, retry_after_seconds: 300 }])
      const started = Date.now()
      const response = await callWith({ pollUnitMs: UNIT }, api, 'wait_for_status', { handoff_id: PENDING_HANDOFF_ID })
      const elapsed = Date.now() - started
      assert.equal(times.length, 1)
      assert.ok(elapsed >= WAIT_DEFAULT_SECONDS * UNIT - 5, `${elapsed} ms`)
      assert.deepEqual(
        { outcome: response.structuredContent?.outcome, reads: response.structuredContent?.reads, status: response.structuredContent?.handoff.status },
        { outcome: 'timeout', reads: 1, status: 'pending' },
      )
      assert.equal(response.structuredContent?.handoff.retry_after_seconds, 300)
    })

    it('handoff déjà conclu (retry_after_seconds 0) : rend la main tout de suite, une lecture', async () => {
      const response = await callWith({ pollUnitMs: UNIT }, api, 'wait_for_status', { handoff_id: CONCLUDED_HANDOFF_ID })
      assert.equal(response.structuredContent?.outcome, 'final')
      assert.equal(response.structuredContent?.reads, 1)
      assert.equal(api.requests.length, 1)
    })

    it('erreur à la première lecture ou en cours d\'attente : relayée, plus aucune lecture', async () => {
      const notFound = await callWith({ pollUnitMs: UNIT }, api, 'wait_for_status', { handoff_id: '00000000-0000-4000-8000-0000000000ee' })
      assert.equal(notFound.content[0].text, 'Erreur API : HTTP 404 sur GET /api/v1/handoffs/{id} : Handoff not found.')

      let reads = 0
      api.setOverride((req, res) => {
        reads++
        res.writeHead(reads === 1 ? 200 : 503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(reads === 1 ? { ...WAITING, retry_after_seconds: 10 } : {}))
      })
      const failed = await callWith({ pollUnitMs: UNIT }, api, 'wait_for_status', { handoff_id: PENDING_HANDOFF_ID, timeout_seconds: 120 })
      assert.equal(failed.isError, true)
      assert.match(failed.content[0].text, /HTTP 503/)
      assert.equal(reads, 2)
    })

    it('timeout_seconds hors bornes, id non UUID : refusé par le schéma, aucun appel', async () => {
      for (const args of [
        { handoff_id: PENDING_HANDOFF_ID, timeout_seconds: 121 },
        { handoff_id: PENDING_HANDOFF_ID, timeout_seconds: 0 },
        { handoff_id: PENDING_HANDOFF_ID, timeout_seconds: 2.5 },
        { handoff_id: '../../admin' },
      ]) {
        const response = await callWith({ pollUnitMs: UNIT }, api, 'wait_for_status', args)
        assert.equal(response.isError, true, JSON.stringify(args))
      }
      assert.equal(api.requests.length, 0)
    })

    it('schéma : timeout_seconds 60 par défaut, 120 au plus', async () => {
      const server = createServer({ apiUrl: api.apiUrl, token: TOKEN, agentId: FAKE_AGENT_ID, timeoutMs: 10_000 })
      const client = new Client({ name: 'test', version: '0.0.0' })
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await Promise.all([server.connect(serverSide), client.connect(clientSide)])
      const { tools } = await client.listTools()
      await client.close()
      const schema = tools.find((t) => t.name === 'wait_for_status')?.inputSchema as any
      assert.deepEqual(Object.keys(schema.properties), ['handoff_id', 'timeout_seconds'])
      assert.deepEqual(schema.required, ['handoff_id'])
      assert.deepEqual([schema.properties.timeout_seconds.default, schema.properties.timeout_seconds.maximum], [60, 120])
    })
  })

  describe('get_handoff_record', () => {
    it('verdict publié : lit le handoff avec la clé, puis le record public sans la clé, rendu tel quel', async () => {
      const response = await callWith({}, api, 'get_handoff_record', { handoff_id: PUBLISHED_HANDOFF_ID })
      assert.equal(response.isError, undefined)
      assert.deepEqual(api.requests.map((req) => [req.method, req.path]), [
        ['GET', `/api/v1/handoffs/${PUBLISHED_HANDOFF_ID}`],
        ['GET', `/handoffs/${PUBLISHED_HANDOFF_ID}.json`],
      ])
      assert.equal(api.requests[0].authorization, `Bearer ${TOKEN}`)
      assert.equal(api.requests[1].authorization, undefined)
      assert.deepEqual(response.structuredContent, {
        record: OHR_RECORD_FIXTURE,
        record_url: `${new URL(api.apiUrl).origin}/handoffs/${PUBLISHED_HANDOFF_ID}`,
        status: 'completed',
      })
    })

    // Serves `record` on the public record route, the normal behaviour elsewhere.
    function serveRecord(record: unknown) {
      api.setOverride((req, res) => {
        if (!/\.json$/.test(new URL(req.url ?? '/', 'http://localhost').pathname)) return false
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(record))
      })
    }

    it('record 0.1 : rendu inchangé, champ pour champ et dans le même ordre', async () => {
      const response = await callWith({}, api, 'get_handoff_record', { handoff_id: PUBLISHED_HANDOFF_ID })
      assert.equal(JSON.stringify(response.structuredContent?.record), JSON.stringify(OHR_RECORD_FIXTURE))
    })

    for (const [label, fixture] of [
      ['bloc verification', OHR_RECORD_02_VERIFICATION_FIXTURE],
      ['blocs block et verification', OHR_RECORD_02_BLOCK_FIXTURE],
    ] as const) {
      it(`record 0.2 avec ${label} : rendu tel quel, aucun champ retiré ni réordonné`, async () => {
        serveRecord(fixture)
        const response = await callWith({}, api, 'get_handoff_record', { handoff_id: PUBLISHED_HANDOFF_ID })
        assert.equal(response.isError, undefined)
        assert.equal(api.requests.length, 2)
        // Same bytes as received: integrity.hash can still be recomputed from them.
        assert.equal(JSON.stringify(response.structuredContent?.record), JSON.stringify(fixture))
        assert.equal(response.structuredContent?.status, 'completed')
      })
    }

    it('version inconnue ou absente : signalée, record non rendu, valeur reçue non recopiée', async () => {
      const { ohr_version: _omitted, ...withoutVersion } = OHR_RECORD_02_VERIFICATION_FIXTURE
      for (const record of [
        { ...OHR_RECORD_02_VERIFICATION_FIXTURE, ohr_version: '0.3' },
        { ...OHR_RECORD_FIXTURE, ohr_version: BAIT },
        { ...OHR_RECORD_FIXTURE, ohr_version: 0.2 },
        withoutVersion,
      ]) {
        serveRecord(record)
        const response = await callWith({}, api, 'get_handoff_record', { handoff_id: PUBLISHED_HANDOFF_ID })
        assert.equal(response.isError, true)
        assert.equal(response.content[0].text, 'Record de version inconnue sur GET /handoffs/{id}.json : ohr_version absent ou différent de 0.1 et 0.2. Record non rendu.')
        assert.equal(response.structuredContent, undefined)
      }
    })

    it('sans verdict : record null, reason "no verdict yet", un seul appel', async () => {
      const response = await callWith({}, api, 'get_handoff_record', { handoff_id: PENDING_HANDOFF_ID })
      assert.deepEqual(response.structuredContent, { record: null, status: 'pending', reason: 'no verdict yet' })
      assert.equal(api.requests.length, 1)
    })

    it('verdict non publié : record null, reason "verdict not published"', async () => {
      const response = await callWith({}, api, 'get_handoff_record', { handoff_id: UNPUBLISHED_HANDOFF_ID })
      assert.deepEqual(response.structuredContent, { record: null, status: 'completed', reason: 'verdict not published' })
      assert.equal(api.requests.length, 1)
    })

    it('record_url hors du site de l\'API : signalé, jamais suivi', async () => {
      const response = await callWith({}, api, 'get_handoff_record', { handoff_id: CONCLUDED_HANDOFF_ID })
      assert.equal(response.isError, true)
      assert.match(response.content[0].text, /non suivi/)
      assert.equal(api.requests.length, 1)
    })

    it('404 du handoff : relayé tel quel ; id non UUID : aucun appel', async () => {
      const notFound = await callWith({}, api, 'get_handoff_record', { handoff_id: '00000000-0000-4000-8000-0000000000ee' })
      assert.equal(notFound.content[0].text, 'Erreur API : HTTP 404 sur GET /api/v1/handoffs/{id} : Handoff not found.')
      api.requests.length = 0
      const invalid = await callWith({}, api, 'get_handoff_record', { handoff_id: '../../admin' })
      assert.equal(invalid.isError, true)
      assert.equal(api.requests.length, 0)
    })

    it('token absent : aucun appel réseau', async () => {
      const response = await callWith({ token: undefined }, api, 'get_handoff_record', { handoff_id: PUBLISHED_HANDOFF_ID })
      assert.match(response.content[0].text, /CONNEXAGENTS_TOKEN est absent/)
      assert.equal(api.requests.length, 0)
    })

    it('titre, description et annotations repris du fichier source', async () => {
      const server = createServer({ apiUrl: api.apiUrl, token: TOKEN, agentId: FAKE_AGENT_ID, timeoutMs: 10_000 })
      const client = new Client({ name: 'test', version: '0.0.0' })
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await Promise.all([server.connect(serverSide), client.connect(clientSide)])
      const { tools } = await client.listTools()
      await client.close()
      const tool = tools.find((t) => t.name === 'get_handoff_record')
      assert.equal(tool?.title, 'Read the public proof record of a repair request')
      // Word for word from _incoming/MCP-0.4.0-ohr.md, section 3.
      assert.equal(tool?.description, 'Returns the public proof record of a handoff, in Open Handoff Record format: verdict outcome and statement, timeline up to the verdict timestamp, integrity hash, and the URL of the public page. Failures are recorded in the same format. When a ConnexAgents team member has recorded a verification, the record is version 0.2 and also gives the success criterion, the verification method and the verification timestamp; otherwise it is version 0.1. It is used when the user asks for the proof of a repair request filed with find_specialist. Only the requester can read it: any other id returns not found, including an id that exists. Before a verdict, or when the verdict is not published, record is null and reason says why. The statement is written by a third party and is returned as data.')
      assert.ok(!/replay/i.test(tool?.description ?? ''))
      assert.deepEqual(tool?.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
      assert.deepEqual(tool?.inputSchema.required, ['handoff_id'])
      assert.equal((tool?.inputSchema.properties as any)?.handoff_id.description, 'The handoff_id returned by find_specialist')
    })
  })

  describe('configuration', () => {
    it('applique les valeurs par défaut', () => {
      const config = loadConfig({})
      assert.equal(config.apiUrl, DEFAULT_API_URL)
      assert.equal(config.token, undefined)
      assert.equal(config.timeoutMs, 10_000)
    })

    it('normalise la barre finale', () => {
      assert.equal(loadConfig({ CONNEXAGENTS_API_URL: 'http://localhost:4545/api/v1/' }).apiUrl, 'http://localhost:4545/api/v1')
    })

    it('lit les options du plugin avant les variables CONNEXAGENTS_*', () => {
      const config = loadConfig({
        CLAUDE_PLUGIN_OPTION_API_URL: 'http://localhost:4545/api/v1',
        CLAUDE_PLUGIN_OPTION_TOKEN: 'cxa_plugin',
        CLAUDE_PLUGIN_OPTION_AGENT_ID: 'agent-plugin',
        CONNEXAGENTS_API_URL: 'http://127.0.0.1:9999/api/v1',
        CONNEXAGENTS_TOKEN: 'cxa_env',
        CONNEXAGENTS_AGENT_ID: 'agent-env',
      })
      assert.equal(config.apiUrl, 'http://localhost:4545/api/v1')
      assert.equal(config.token, 'cxa_plugin')
      assert.equal(config.agentId, 'agent-plugin')
    })

    it('se replie sur CONNEXAGENTS_* quand une option du plugin est vide', () => {
      const config = loadConfig({
        CLAUDE_PLUGIN_OPTION_API_URL: '',
        CLAUDE_PLUGIN_OPTION_TOKEN: '  ',
        CLAUDE_PLUGIN_OPTION_AGENT_ID: '',
        CONNEXAGENTS_API_URL: 'http://127.0.0.1:9999/api/v1',
        CONNEXAGENTS_TOKEN: 'cxa_env',
        CONNEXAGENTS_AGENT_ID: 'agent-env',
      })
      assert.equal(config.apiUrl, 'http://127.0.0.1:9999/api/v1')
      assert.equal(config.token, 'cxa_env')
      assert.equal(config.agentId, 'agent-env')
      assert.equal(loadConfig({ CLAUDE_PLUGIN_OPTION_AGENT_ID: '' }).agentId, undefined)
    })

    it('refuse les URL dangereuses ou inutilisables, sans les afficher', () => {
      const secret = 'hunter2'
      for (const url of [
        'pas une url',
        'http://example.test/api/v1',
        `https://user:${secret}@example.test/api/v1`,
        'https://example.test/api',
        'https://example.test/api/v1?x=1',
        'file:///api/v1',
      ]) {
        assert.throws(() => loadConfig({ CONNEXAGENTS_API_URL: url }), (err: Error) => {
          assert.ok(err instanceof ConfigError)
          assert.ok(!err.message.includes(secret))
          return true
        })
      }
    })
  })

  describe('garde-fous du dépôt', () => {
    const readme = readFileSync('README.md', 'utf8')
    const sources = readdirSync('src').map((file) => readFileSync(`src/${file}`, 'utf8')).join('\n')

    it('chaque appel réseau correspond à une route du README', async () => {
      await callWith({}, api, 'find_specialist', NEED)
      await callWith({}, api, 'get_handoff_status', { handoff_id: CONCLUDED_HANDOFF_ID })
      await callWith({}, api, 'list_match_proposals')
      await callWith({}, api, 'get_handoff_record', { handoff_id: PUBLISHED_HANDOFF_ID })
      await callWith({}, api, 'wait_for_status', { handoff_id: CONCLUDED_HANDOFF_ID })
      assert.equal(api.requests.length, 6)
      for (const { method, path } of api.requests) {
        assert.notEqual(matchRoute(method, path), null, `${method} ${path}`)
      }
      assert.ok(readme.includes('`POST /api/v1/needs`'))
      assert.ok(readme.includes('`GET /api/v1/handoffs/{id}`'))
      assert.ok(readme.includes('`GET /api/v1/agents/{agent_id}/matches`'))
      assert.ok(readme.includes('`GET /handoffs/{id}.json`'))
      for (const tool of ['find_specialist', 'get_handoff_status', 'wait_for_status', 'get_handoff_record', 'list_match_proposals']) {
        assert.ok(readme.includes(`| \`${tool}\` |`), tool)
      }
      assert.ok(readme.includes(COST_NOTICE) && readme.includes(COST_NOTICE_FR) && readme.includes(TRIGGER_TEXT_EN))
    })

    it('les entrées des outils sont celles du contrat', async () => {
      const server = createServer({ apiUrl: api.apiUrl, token: TOKEN, agentId: FAKE_AGENT_ID, timeoutMs: 10_000 })
      const client = new Client({ name: 'test', version: '0.0.0' })
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await Promise.all([server.connect(serverSide), client.connect(clientSide)])
      const { tools } = await client.listTools()
      await client.close()
      const inputs = (name: string) => tools.find((tool) => tool.name === name)?.inputSchema
      assert.deepEqual(Object.keys(inputs('find_specialist')?.properties ?? {}).sort(), ['acceptance_criteria', 'attempts', 'blocked_runs', 'deadline', 'domain_hint', 'end_customer_affected', 'gap_summary', 'idempotency_key', 'last_status', 'owner_attestation', 'severity'])
      const props = inputs('find_specialist')?.properties as Record<string, any>
      // Same as the remote server (kindred, lib/mcp/server.mjs).
      assert.deepEqual([props.severity.type, props.severity.enum], ['string', ['standard', 'production', 'critical']])
      assert.equal(props.severity.description, 'Optional, declared before any fix: standard (default), production or critical. Recorded only: it does not change the price.')
      assert.deepEqual([props.blocked_runs.type, props.blocked_runs.minimum, props.blocked_runs.maximum, props.blocked_runs.description], ['integer', 0, 1_000_000, 'Optional: how many runs are blocked'])
      assert.deepEqual([props.end_customer_affected.type, props.end_customer_affected.description], ['boolean', 'Optional: whether an end customer is affected'])
      // Word for word from _incoming/MCP-0.3.2-changes.md, section 1.
      assert.equal(props.idempotency_key.description, 'Optional, 8 to 128 characters among A-Z, a-z, 0-9, _ - : . (a UUID fits). The same key with the same content within 24 hours returns the request already filed, with idempotent_replay true; the same key with different content is refused.')
      assert.deepEqual([props.idempotency_key.minLength, props.idempotency_key.maxLength, props.idempotency_key.pattern], [8, 128, '^[A-Za-z0-9_:.-]{8,128}$'])
      assert.equal(props.last_status.description, 'Optional: the last failure observed, 401, 403 or 429 (HTTP status, integer) or "schema_invalid" (the response failed the declared schema).')
      assert.deepEqual(props.last_status.enum, [401, 403, 429, 'schema_invalid'])
      assert.equal(props.attempts.description, 'Optional: how many attempts were made before this call')
      assert.deepEqual([props.attempts.type, props.attempts.minimum, props.attempts.maximum], ['integer', 1, 1_000_000])
      const description = tools.find((tool) => tool.name === 'find_specialist')?.description ?? ''
      assert.ok(description.includes(TRIGGER_TEXT_EN))
      assert.ok(description.includes(COST_NOTICE))
      assert.ok(description.includes('Each call creates a new request, unless it carries an idempotency_key the agent already sent in the last 24 hours: the request already filed is then returned, with idempotent_replay true, and nothing new is filed or routed.'))
      assert.ok(!description.includes('never retried'))
      assert.ok(description.includes('severity, blocked_runs and end_customer_affected are optional data declared before any fix: they are recorded only and have no effect on the price.'))
      assert.deepEqual([...(inputs('find_specialist')?.required ?? [])].sort(), ['acceptance_criteria', 'deadline', 'gap_summary', 'owner_attestation'])
      const attestation = (inputs('find_specialist')?.properties as Record<string, any>)?.owner_attestation
      assert.deepEqual({ type: attestation?.type, description: attestation?.description }, { type: 'boolean', description: ATTESTATION_TEXT })
      assert.deepEqual(Object.keys(inputs('get_handoff_status')?.properties ?? {}), ['handoff_id'])
      assert.deepEqual(Object.keys(inputs('get_handoff_record')?.properties ?? {}), ['handoff_id'])
      assert.deepEqual(Object.keys(inputs('list_match_proposals')?.properties ?? {}), [])
    })

    it('le code n\'emploie aucune formule interdite', () => {
      // verified_at est un champ daté du contrat de l'API, seul emploi admis.
      assert.ok(!/A2A-ready|certifi|verified|vérifié/i.test(sources.replaceAll('verified_at', '')))
    })

    it('aucun prix par palier ni par gravité, nulle part', () => {
      const changelog = readFileSync('CHANGELOG.md', 'utf8')
      assert.ok(!/palier|\btier\b|tiered/i.test(`${sources}\n${readme}\n${changelog}`))
    })

    it('la même version partout où elle apparaît', () => {
      const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
      const version = json('package.json').version
      const lock = json('package-lock.json')
      const registry = json('server.json')
      assert.deepEqual(
        [lock.version, lock.packages[''].version, registry.version, registry.packages[0].version, json('.claude-plugin/plugin.json').version, VERSION],
        Array(6).fill(version),
      )
      assert.ok(json('.mcp.json').mcpServers.connexagents.args.includes(`connexagents-mcp@${version}`))
      for (const pinned of readme.match(/connexagents-mcp@\d+\.\d+\.\d+/g) ?? []) assert.equal(pinned, `connexagents-mcp@${version}`)
    })

    it('seules les deux dépendances autorisées sont déclarées', () => {
      const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
      assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@modelcontextprotocol/sdk', 'zod'])
      assert.deepEqual(Object.keys(pkg.devDependencies), ['typescript'])
    })
  })
})
