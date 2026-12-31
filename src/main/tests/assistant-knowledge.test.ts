import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { AssistantFixture } from '../assistant/fixture'
import { createAssistantFixture } from '../assistant/fixture'
import { AssistantToolRegistry } from '../assistant/tools'
import { AssistantSession } from '../assistant/session'
import { localIsoDate } from '../assistant/periods'
import {
  openKnowledgeIntegration,
  resolveKnowledgeSettings,
  verifyKnowledgeContract,
  type KnowledgeGateway,
  type KnowledgeSettings
} from '../assistant/knowledge'
import {
  knowledgeProtocolVersion,
  type KnowledgeEnvelope,
  type KnowledgeToolSchema
} from '../assistant/knowledge-client'
import type { AgentModel, AssistantToolCall, ModelMessage, ModelTurn } from '../assistant/model'

// A fake gateway stands in for the real MCP server so the boundary logic is
// exercised hermetically; the live server is only used in authorized runs.
class FakeGateway implements KnowledgeGateway {
  readonly calls: Array<{ name: string; args: Record<string, unknown> }> = []
  closed = false
  responses: Array<{ envelope: KnowledgeEnvelope; isError: boolean } | Error> = []
  tools: KnowledgeToolSchema[] = knowledgeToolSchemas()

  async listTools(): Promise<KnowledgeToolSchema[]> {
    return this.tools
  }

  async callTool(
    name: string,
    args: Record<string, unknown>
  ): Promise<{ envelope: KnowledgeEnvelope; isError: boolean }> {
    this.calls.push({ name, args })
    const response = this.responses.shift()
    if (response instanceof Error) throw response
    if (response === undefined) {
      return { envelope: { ok: true, data: { status: 'ok', results: [] } }, isError: false }
    }
    return response
  }

  async close(): Promise<number> {
    this.closed = true
    return 0
  }
}

function knowledgeToolSchemas(): KnowledgeToolSchema[] {
  return [
    {
      name: 'knowledge_search',
      description: 'Search.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          domains: { type: 'array', items: { type: 'string' } },
          record_types: { type: 'array', items: { type: 'string' } },
          doc_types: { type: 'array', items: { type: 'string' } },
          date_from: { type: 'string' },
          date_to: { type: 'string' },
          amount: { type: ['number', 'string'] },
          currency: { type: 'string' },
          limit: { type: 'integer' }
        },
        required: ['query'],
        additionalProperties: false
      }
    },
    {
      name: 'knowledge_get_fact',
      description: 'Fetch a fact.',
      inputSchema: {
        type: 'object',
        properties: { fact_id: { type: 'string' } },
        required: ['fact_id'],
        additionalProperties: false
      }
    },
    {
      name: 'knowledge_get_evidence',
      description: 'Fetch evidence.',
      inputSchema: {
        type: 'object',
        properties: { source_id: { type: 'string' } },
        required: ['source_id'],
        additionalProperties: false
      }
    },
    {
      name: 'knowledge_lookup_entity',
      description: 'Look up entities.',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' }, limit: { type: 'integer' } },
        required: ['name'],
        additionalProperties: false
      }
    },
    {
      name: 'knowledge_get_investigations',
      description: 'Investigations.',
      inputSchema: {
        type: 'object',
        properties: {
          transaction_ref: { type: 'string' },
          query: { type: 'string' },
          limit: { type: 'integer' }
        },
        additionalProperties: false
      }
    },
    {
      name: 'knowledge_get_missing_documents',
      description: 'Missing documents.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          domains: { type: 'array', items: { type: 'string' } },
          limit: { type: 'integer' }
        },
        additionalProperties: false
      }
    }
  ]
}

class ScriptedModel implements AgentModel {
  readonly provider = 'local' as const
  readonly modelName = 'scripted-test-model'
  readonly turns: ModelTurn[]
  readonly recordedMessages: ModelMessage[][] = []
  private index = 0

  constructor(turns: ModelTurn[]) {
    this.turns = turns
  }

  async generate(messages: ModelMessage[]): Promise<ModelTurn> {
    this.recordedMessages.push(messages.map((message) => ({ ...message })))
    const turn = this.turns[this.index]
    this.index += 1
    if (turn === undefined) throw new Error('ScriptedModel ran out of scripted turns')
    return turn
  }
}

function toolCall(name: string, args: Record<string, unknown>): AssistantToolCall {
  return { id: 'call-' + name, name, arguments: args }
}

describe('knowledge settings resolution', () => {
  let directory: string
  let repo: string
  let configPath: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sampo-knowledge-'))
    repo = join(directory, 'ai-core')
    mkdirSync(join(repo, 'mcp'), { recursive: true })
    writeFileSync(join(repo, 'mcp', 'server.py'), '# synthetic placeholder\n')
    configPath = join(directory, 'sampo.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        caller: 'sampo',
        store_root: join(directory, 'store'),
        sampo_operations: ['search'],
        sampo_domains: ['personal-finance']
      })
    )
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  it('reports not-configured when no environment is set', () => {
    const resolution = resolveKnowledgeSettings({})
    expect(resolution.ok).toBe(false)
    expect(resolution.ok === false && resolution.code).toBe('KNOWLEDGE_NOT_CONFIGURED')
  })

  it('fails closed on a partial environment', () => {
    const resolution = resolveKnowledgeSettings({ repo })
    expect(resolution.ok === false && resolution.code).toBe('KNOWLEDGE_SERVICE_UNAVAILABLE')
  })

  it('fails closed on a missing configuration file', () => {
    const resolution = resolveKnowledgeSettings({
      config: join(directory, 'absent.json'),
      repo
    })
    expect(resolution.ok === false && resolution.code).toBe('KNOWLEDGE_SERVICE_UNAVAILABLE')
  })

  it('fails closed on malformed or incomplete configuration', () => {
    writeFileSync(configPath, '{not json')
    const malformed = resolveKnowledgeSettings({ config: configPath, repo })
    expect(malformed.ok).toBe(false)
    expect(malformed.ok === false && malformed.code).toBe('KNOWLEDGE_SERVICE_UNAVAILABLE')
    writeFileSync(configPath, JSON.stringify({ store_root: 'x' }))
    expect(resolveKnowledgeSettings({ config: configPath, repo }).ok).toBe(false)
    writeFileSync(
      configPath,
      JSON.stringify({ caller: 'sampo', store_root: 'x', sampo_operations: ['write'] })
    )
    expect(resolveKnowledgeSettings({ config: configPath, repo }).ok).toBe(false)
    writeFileSync(
      configPath,
      JSON.stringify({ caller: 'sampo', store_root: 'x', sampo_domains: [] })
    )
    expect(resolveKnowledgeSettings({ config: configPath, repo }).ok).toBe(false)
    writeFileSync(configPath, JSON.stringify({ caller: 'sampo' }))
    expect(resolveKnowledgeSettings({ config: configPath, repo }).ok).toBe(false)
  })

  it('fails closed when the MCP server is absent from the repository', () => {
    const emptyRepo = join(directory, 'empty-repo')
    mkdirSync(emptyRepo, { recursive: true })
    const resolution = resolveKnowledgeSettings({ config: configPath, repo: emptyRepo })
    expect(resolution.ok === false && resolution.code).toBe('KNOWLEDGE_SERVICE_UNAVAILABLE')
  })

  it('resolves a valid configuration with caller, domains and hash', () => {
    const resolution = resolveKnowledgeSettings({ config: configPath, repo })
    expect(resolution.ok).toBe(true)
    if (!resolution.ok) return
    expect(resolution.settings.caller).toBe('sampo')
    expect(resolution.settings.domains).toEqual(['personal-finance'])
    expect(resolution.settings.operations).toEqual(['search'])
    expect(resolution.settings.configHash).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('knowledge contract verification', () => {
  it('accepts the exact six-tool contract', () => {
    expect(verifyKnowledgeContract(knowledgeToolSchemas()).ok).toBe(true)
  })

  it('rejects an unknown or missing tool', () => {
    const extra = [...knowledgeToolSchemas(), { ...knowledgeToolSchemas()[0], name: 'other' }]
    expect(verifyKnowledgeContract(extra).ok).toBe(false)
    const missing = knowledgeToolSchemas().slice(1)
    expect(verifyKnowledgeContract(missing).ok).toBe(false)
  })

  it('rejects schema drift in required arguments and field types', () => {
    const drifted = knowledgeToolSchemas()
    drifted[0].inputSchema.required = []
    expect(verifyKnowledgeContract(drifted).ok).toBe(false)
    const typed = knowledgeToolSchemas()
    ;(typed[0].inputSchema.properties['limit'] as Record<string, unknown>)['type'] = 'string'
    expect(verifyKnowledgeContract(typed).ok).toBe(false)
    const open = knowledgeToolSchemas()
    ;(open[0].inputSchema as unknown as Record<string, unknown>)['additionalProperties'] = true
    expect(verifyKnowledgeContract(open).ok).toBe(false)
    const array = knowledgeToolSchemas()
    ;(array[0].inputSchema.properties['domains'] as Record<string, unknown>)['items'] = {
      type: 'integer'
    }
    expect(verifyKnowledgeContract(array).ok).toBe(false)
  })
})

describe('knowledge integration', () => {
  let directory: string
  let repo: string
  let configPath: string
  let settings: KnowledgeSettings

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sampo-knowledge-'))
    repo = join(directory, 'ai-core')
    mkdirSync(join(repo, 'mcp'), { recursive: true })
    writeFileSync(join(repo, 'mcp', 'server.py'), '# synthetic placeholder\n')
    configPath = join(directory, 'sampo.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        caller: 'sampo',
        store_root: join(directory, 'store'),
        sampo_operations: ['search'],
        sampo_domains: ['personal-finance']
      })
    )
    const resolution = resolveKnowledgeSettings({ config: configPath, repo })
    if (!resolution.ok) throw new Error('expected resolvable settings')
    settings = resolution.settings
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  it('fails with a contract mismatch and does not expose tools', async () => {
    const gateway = new FakeGateway()
    gateway.tools = knowledgeToolSchemas().slice(1)
    const opened = await openKnowledgeIntegration(settings, gateway)
    expect(opened.ok).toBe(false)
    expect(opened.ok === false && opened.code).toBe('KNOWLEDGE_CONTRACT_MISMATCH')
  })

  it('exposes the six read-only tools after a verified handshake', async () => {
    const gateway = new FakeGateway()
    const opened = await openKnowledgeIntegration(settings, gateway)
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    expect(opened.integration.definitions.map((definition) => definition.name)).toEqual([
      'knowledge_search',
      'knowledge_get_fact',
      'knowledge_get_evidence',
      'knowledge_lookup_entity',
      'knowledge_get_investigations',
      'knowledge_get_missing_documents'
    ])
  })

  it('passes ok envelopes through and flags empty results', async () => {
    const gateway = new FakeGateway()
    const opened = await openKnowledgeIntegration(settings, gateway)
    if (!opened.ok) throw new Error('expected an open integration')
    const search = opened.integration.definitions[0]
    gateway.responses = [
      {
        envelope: {
          ok: true,
          data: {
            status: 'ok',
            results: [{ record_id: 'r1', domains: ['personal-finance'], untrusted: true }]
          }
        },
        isError: false
      },
      { envelope: { ok: true, data: { status: 'ok', results: [] } }, isError: false }
    ]
    const found = await search.execute({ query: 'merchant' })
    expect(found.status).toBe('ok')
    const empty = await search.execute({ query: 'nothing' })
    expect(empty.status === 'ok' && (empty as { empty?: boolean }).empty).toBe(true)
    expect(gateway.calls[0].args['query']).toBe('merchant')
  })

  it('maps denied, missing and failed envelopes to named gaps', async () => {
    const gateway = new FakeGateway()
    const opened = await openKnowledgeIntegration(settings, gateway)
    if (!opened.ok) throw new Error('expected an open integration')
    const search = opened.integration.definitions[0]
    gateway.responses = [
      { envelope: { ok: true, data: { status: 'denied', results: [] } }, isError: false },
      {
        envelope: { ok: true, data: { status: 'missing', notes: 'Index is not built.' } },
        isError: false
      },
      { envelope: { ok: true, data: { status: 'error', code: 'INDEX_MISSING' } }, isError: false },
      {
        envelope: { ok: false, error: { code: 'invalid-arguments', message: 'bad' } },
        isError: true
      },
      { envelope: { ok: true }, isError: false }
    ]
    const denied = await search.execute({ query: 'x' })
    expect(denied.status === 'error' && denied.code).toBe('KNOWLEDGE_ACCESS_DENIED')
    const missing = await search.execute({ query: 'x' })
    expect(missing.status === 'error' && missing.code).toBe('KNOWLEDGE_SERVICE_UNAVAILABLE')
    const errored = await search.execute({ query: 'x' })
    expect(errored.status === 'error' && errored.code).toBe('KNOWLEDGE_SERVICE_UNAVAILABLE')
    const invalid = await search.execute({ query: 'x' })
    expect(invalid.status === 'error' && invalid.code).toBe('KNOWLEDGE_SERVICE_UNAVAILABLE')
    const broken = await search.execute({ query: 'x' })
    expect(broken.status === 'error' && broken.code).toBe('KNOWLEDGE_SERVICE_UNAVAILABLE')
  })

  it('maps a transport failure to a service-unavailable gap', async () => {
    const gateway = new FakeGateway()
    const opened = await openKnowledgeIntegration(settings, gateway)
    if (!opened.ok) throw new Error('expected an open integration')
    gateway.responses = [new Error('server connection closed')]
    const result = await opened.integration.definitions[0].execute({ query: 'x' })
    expect(result.status === 'error' && result.code).toBe('KNOWLEDGE_SERVICE_UNAVAILABLE')
  })

  it('refuses out-of-scope domains without calling the gateway', async () => {
    const gateway = new FakeGateway()
    const opened = await openKnowledgeIntegration(settings, gateway)
    if (!opened.ok) throw new Error('expected an open integration')
    const result = await opened.integration.definitions[0].execute({
      query: 'x',
      domains: ['electricity']
    })
    expect(result.status === 'error' && result.code).toBe('KNOWLEDGE_ACCESS_DENIED')
    expect(gateway.calls.length).toBe(0)
  })

  it('injects the single configured domain when the caller names none', async () => {
    const gateway = new FakeGateway()
    const opened = await openKnowledgeIntegration(settings, gateway)
    if (!opened.ok) throw new Error('expected an open integration')
    await opened.integration.definitions[0].execute({ query: 'x' })
    expect(gateway.calls[0].args['domains']).toEqual(['personal-finance'])
    // Tools without a domains field are never given one.
    await opened.integration.definitions[1].execute({ fact_id: 'f1' })
    expect(gateway.calls[1].args['domains']).toBeUndefined()
  })

  it('stops using a changed configuration until the session is reopened', async () => {
    const gateway = new FakeGateway()
    const opened = await openKnowledgeIntegration(settings, gateway)
    if (!opened.ok) throw new Error('expected an open integration')
    writeFileSync(
      configPath,
      JSON.stringify({
        caller: 'sampo',
        store_root: join(directory, 'store'),
        sampo_operations: ['search'],
        sampo_domains: ['electricity']
      })
    )
    const result = await opened.integration.definitions[0].execute({ query: 'x' })
    expect(result.status === 'error' && result.code).toBe('KNOWLEDGE_ACCESS_DENIED')
    expect(gateway.calls.length).toBe(0)
  })

  it('filters out-of-scope records and keeps multi-domain records intact', async () => {
    const gateway = new FakeGateway()
    const opened = await openKnowledgeIntegration(settings, gateway)
    if (!opened.ok) throw new Error('expected an open integration')
    gateway.responses = [
      {
        envelope: {
          ok: true,
          data: {
            status: 'ok',
            results: [
              { record_id: 'in-scope', domains: ['personal-finance'] },
              { record_id: 'out-of-scope', domains: ['electricity'] },
              { record_id: 'multi', domains: ['electricity', 'personal-finance'] }
            ]
          }
        },
        isError: false
      }
    ]
    const result = await opened.integration.definitions[0].execute({ query: 'x' })
    expect(result.status).toBe('ok')
    const data =
      result.status === 'ok' ? (result.data as { results: Array<Record<string, unknown>> }) : null
    expect(data?.results.map((row) => row['record_id'])).toEqual(['in-scope', 'multi'])
    expect(data?.results[1]['domains']).toEqual(['electricity', 'personal-finance'])
  })
})

describe('knowledge tools inside the registry and session', () => {
  let directory: string
  let fixture: AssistantFixture
  let registry: AssistantToolRegistry
  let settings: KnowledgeSettings

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sampo-knowledge-'))
    const repo = join(directory, 'ai-core')
    mkdirSync(join(repo, 'mcp'), { recursive: true })
    writeFileSync(join(repo, 'mcp', 'server.py'), '# synthetic placeholder\n')
    const configPath = join(directory, 'sampo.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        caller: 'sampo',
        store_root: join(directory, 'store'),
        sampo_operations: ['search'],
        sampo_domains: ['personal-finance']
      })
    )
    const resolution = resolveKnowledgeSettings({ config: configPath, repo })
    if (!resolution.ok) throw new Error('expected resolvable settings')
    settings = resolution.settings
    fixture = createAssistantFixture(join(directory, 'fixture.sqlite3'))
    registry = new AssistantToolRegistry(fixture.database)
  })

  afterEach(() => {
    fixture.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('registers knowledge definitions once and exposes their specs', async () => {
    const gateway = new FakeGateway()
    const opened = await openKnowledgeIntegration(settings, gateway)
    if (!opened.ok) throw new Error('expected an open integration')
    for (const definition of opened.integration.definitions) {
      registry.register(definition)
    }
    expect(() => registry.register(opened.integration.definitions[0])).toThrowError()
    const names = registry.specs().map((spec) => spec.name)
    expect(names).toContain('knowledge_search')
    expect(names).toContain('knowledge_lookup_entity')
    expect(names.length).toBe(15)
  })

  it('flows knowledge results and denials through the session contract', async () => {
    const gateway = new FakeGateway()
    const opened = await openKnowledgeIntegration(settings, gateway)
    if (!opened.ok) throw new Error('expected an open integration')
    for (const definition of opened.integration.definitions) {
      registry.register(definition)
    }
    const model = new ScriptedModel([
      { kind: 'tool_calls', calls: [toolCall('knowledge_search', { query: 'synthetic mart' })] },
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'call-finish',
            name: 'finish_answer',
            arguments: {
              outcome: 'ANSWERED',
              answer: 'Synthetic Mart is the merchant behind the checkout.',
              citations: [{ handle: 'T1' }]
            }
          }
        ]
      }
    ])
    gateway.responses = [
      {
        envelope: {
          ok: true,
          data: {
            status: 'ok',
            results: [
              {
                record_id: 'rec-1',
                record_type: 'collection-memory',
                domains: ['personal-finance']
              }
            ]
          }
        },
        isError: false
      }
    ]
    const session = new AssistantSession({
      model,
      registry,
      periodContext: { today: localIsoDate(new Date()) }
    })
    const answer = await session.ask('Who is behind NORDPAY CHECKOUT?')
    expect(answer.outcome).toBe('ANSWERED')
    expect(answer.citations).toEqual([{ handle: 'T1', tool: 'knowledge_search' }])
    const toolMessage = model.recordedMessages[1].find((message) => message.role === 'tool')
    expect(toolMessage?.content).toContain('rec-1')
  })

  it('lets the session finish with a named gap when access is denied', async () => {
    const gateway = new FakeGateway()
    const opened = await openKnowledgeIntegration(settings, gateway)
    if (!opened.ok) throw new Error('expected an open integration')
    for (const definition of opened.integration.definitions) {
      registry.register(definition)
    }
    const model = new ScriptedModel([
      { kind: 'tool_calls', calls: [toolCall('knowledge_search', { query: 'receipt' })] },
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'call-finish',
            name: 'finish_answer',
            arguments: {
              outcome: 'PARTIAL',
              answer: 'I could not retrieve the receipt; the knowledge access is denied.',
              gaps: ['knowledge access denied']
            }
          }
        ]
      }
    ])
    gateway.responses = [
      { envelope: { ok: true, data: { status: 'denied', results: [] } }, isError: false }
    ]
    const session = new AssistantSession({
      model,
      registry,
      periodContext: { today: localIsoDate(new Date()) }
    })
    const answer = await session.ask('Find the receipt for this purchase.')
    expect(answer.outcome).toBe('PARTIAL')
    const toolMessage = model.recordedMessages[1].find((message) => message.role === 'tool')
    expect(toolMessage?.content).toContain('KNOWLEDGE_ACCESS_DENIED')
  })

  it('keeps the protocol constant pinned to the accepted version', () => {
    expect(knowledgeProtocolVersion).toBe('2025-03-26')
  })
})
