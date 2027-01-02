import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { z } from 'zod'
import type { AssistantFixture } from '../assistant/fixture'
import { createAssistantFixture } from '../assistant/fixture'
import { AssistantService } from '../assistant/assistant-service'
import { AssistantBusyError } from '../assistant/errors'
import { citationNavigation } from '../assistant/session'
import type { AgentModel, AssistantToolCall, ModelMessage, ModelTurn } from '../assistant/model'

class ScriptedModel implements AgentModel {
  readonly provider = 'local' as const
  readonly modelName = 'scripted-test-model'
  readonly turns: (ModelTurn | Error)[]
  readonly recordedMessages: ModelMessage[][] = []
  verifyCalls = 0
  verifyError?: Error
  gate?: Promise<void>
  private index = 0

  constructor(turns: (ModelTurn | Error)[]) {
    this.turns = turns
  }

  async verifyRoute(): Promise<void> {
    this.verifyCalls += 1
    if (this.verifyError) throw this.verifyError
  }

  async generate(
    messages: ModelMessage[],
    _tools: unknown[],
    signal?: AbortSignal
  ): Promise<ModelTurn> {
    this.recordedMessages.push(messages.map((message) => ({ ...message })))
    const turn = this.turns[this.index]
    this.index += 1
    if (this.gate) await this.gate
    if (signal?.aborted) throw new Error('The request was aborted')
    if (turn === undefined) throw new Error('ScriptedModel ran out of scripted turns')
    if (turn instanceof Error) throw turn
    return turn
  }
}

function toolCall(name: string, args: Record<string, unknown>): AssistantToolCall {
  return {
    id: 'call-' + name + '-' + Math.random().toString(36).slice(2, 8),
    name,
    arguments: args
  }
}

function finishCall(args: Record<string, unknown>): ModelTurn {
  return {
    kind: 'tool_calls',
    calls: [{ id: 'call-finish', name: 'finish_answer', arguments: args }]
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

describe('citation navigation', () => {
  it('derives navigation deterministically from cited tool data only', () => {
    expect(
      citationNavigation('get_transaction_detail', {
        transaction: { id: 'x', transactionDate: '2026-10-05' }
      })
    ).toEqual({ kind: 'transactions', query: { dateFrom: '2026-10-05', dateTo: '2026-10-05' } })
    expect(
      citationNavigation('get_transaction_detail', { transaction: { transactionDate: 'bad' } })
    ).toBeUndefined()
    expect(
      citationNavigation('resolve_merchant', {
        status: 'matched',
        matches: [{ merchantId: 'm1' }]
      })
    ).toEqual({ kind: 'transactions', query: { merchantId: 'm1' } })
    expect(
      citationNavigation('resolve_merchant', {
        status: 'ambiguous',
        matches: [{ merchantId: 'm1' }, { merchantId: 'm2' }]
      })
    ).toBeUndefined()
    expect(
      citationNavigation('resolve_merchant', { status: 'unresolved', matches: [] })
    ).toBeUndefined()
    expect(citationNavigation('get_recurring_series', { seriesId: 's1' })).toEqual({
      kind: 'recurring'
    })
    expect(citationNavigation('list_recurring_series', {})).toEqual({ kind: 'recurring' })
    expect(citationNavigation('analyze_recurring_expenses', {})).toEqual({ kind: 'recurring' })
    expect(citationNavigation('summarize_finances', { spendingCents: 100 })).toBeUndefined()
    expect(citationNavigation('get_transaction_detail', null)).toBeUndefined()
  })
})

describe('assistant service', () => {
  let directory: string
  let fixture: AssistantFixture
  let savedConfig: string | undefined
  let savedRepo: string | undefined

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sampo-assistant-service-'))
    fixture = createAssistantFixture(join(directory, 'fixture.sqlite3'))
    savedConfig = process.env['SAMPO_AI_CORE_MCP_CONFIG']
    savedRepo = process.env['SAMPO_AI_CORE_REPO']
    delete process.env['SAMPO_AI_CORE_MCP_CONFIG']
    delete process.env['SAMPO_AI_CORE_REPO']
  })

  afterEach(async () => {
    if (savedConfig === undefined) delete process.env['SAMPO_AI_CORE_MCP_CONFIG']
    else process.env['SAMPO_AI_CORE_MCP_CONFIG'] = savedConfig
    if (savedRepo === undefined) delete process.env['SAMPO_AI_CORE_REPO']
    else process.env['SAMPO_AI_CORE_REPO'] = savedRepo
    fixture.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('reports local model availability and the unconfigured knowledge gap', async () => {
    const model = new ScriptedModel([
      finishCall({ outcome: 'ANSWERED', answer: 'ok.', citations: [{ handle: 'T1' }] })
    ])
    const service = new AssistantService({ database: fixture.database, createModel: () => model })

    const status = await service.status()

    expect(status.model.available).toBe(true)
    expect(status.model.modelName).toBe('scripted-test-model')
    expect(status.knowledge.enabled).toBe(false)
    expect(status.knowledge.code).toBe('KNOWLEDGE_NOT_CONFIGURED')
    expect(status.busy).toBe(false)
    expect(model.verifyCalls).toBe(1)
    await service.dispose()
  })

  it('reports an unreachable local model with a named reason', async () => {
    const model = new ScriptedModel([])
    model.verifyError = new Error('Ollama is not reachable at http://127.0.0.1:11434')
    const service = new AssistantService({ database: fixture.database, createModel: () => model })

    const status = await service.status()

    expect(status.model.available).toBe(false)
    expect(status.model.reason).toContain('Ollama is not reachable')
    await service.dispose()
  })

  it('answers a grounded conversation with citations and never exposes content in status', async () => {
    const model = new ScriptedModel([
      { kind: 'tool_calls', calls: [toolCall('resolve_merchant', { name: 'Synthetic Mart' })] },
      finishCall({
        outcome: 'ANSWERED',
        answer: 'Synthetic Mart is a confirmed merchant.',
        citations: [{ handle: 'T1' }]
      })
    ])
    const service = new AssistantService({ database: fixture.database, createModel: () => model })

    const answer = await service.ask('Who is Synthetic Mart?')

    expect(answer.outcome).toBe('ANSWERED')
    expect(answer.finished).toBe(true)
    expect(answer.citations).toHaveLength(1)
    expect(answer.citations[0]?.tool).toBe('resolve_merchant')
    expect(answer.citations[0]?.navigation?.kind).toBe('transactions')
    const status = await service.status()
    expect(JSON.stringify(status)).not.toContain('Synthetic Mart')
    expect(JSON.stringify(status)).not.toContain('Who is')
    await service.dispose()
  })

  it('keeps follow-up context and clears it on reset', async () => {
    const model = new ScriptedModel([
      finishCall({
        outcome: 'PARTIAL',
        answer: 'First answer.',
        citations: [],
        gaps: ['none yet']
      }),
      finishCall({
        outcome: 'PARTIAL',
        answer: 'Second answer.',
        citations: [],
        gaps: ['none yet']
      }),
      finishCall({ outcome: 'PARTIAL', answer: 'Third answer.', citations: [], gaps: ['none yet'] })
    ])
    const service = new AssistantService({ database: fixture.database, createModel: () => model })

    await service.ask('First question about November spending')
    await service.ask('Second question')
    const secondCallMessages = model.recordedMessages[model.recordedMessages.length - 1]
    expect(
      secondCallMessages.some(
        (message) => message.content === 'First question about November spending'
      )
    ).toBe(true)

    service.reset()
    await service.ask('Third question')
    const thirdCallMessages = model.recordedMessages[model.recordedMessages.length - 1]
    expect(
      thirdCallMessages.some(
        (message) => message.content === 'First question about November spending'
      )
    ).toBe(false)
    expect(thirdCallMessages.some((message) => message.content === 'Second question')).toBe(false)
    await service.dispose()
  })

  it('rejects concurrent questions, reports busy status and cancels the pending turn', async () => {
    const model = new ScriptedModel([
      finishCall({ outcome: 'PARTIAL', answer: 'late answer', citations: [], gaps: ['g'] })
    ])
    const gate = deferred()
    model.gate = gate.promise
    const service = new AssistantService({ database: fixture.database, createModel: () => model })

    const pending = service.ask('A question that will be cancelled')
    await Promise.resolve()
    expect(service.status().catch(() => undefined)).resolves.toBeDefined()
    const busyStatus = await service.status()
    expect(busyStatus.busy).toBe(true)

    await expect(service.ask('A second question')).rejects.toBeInstanceOf(AssistantBusyError)

    service.cancel()
    gate.resolve()
    const answer = await pending

    expect(answer.cancelled).toBe(true)
    expect(answer.outcome).toBe('PARTIAL')
    expect(answer.gaps).toContain('the request was cancelled')
    expect(answer.finished).toBe(false)
    const afterStatus = await service.status()
    expect(afterStatus.busy).toBe(false)
    await service.dispose()
  })

  it('stops an in-flight question when the conversation is reset', async () => {
    const model = new ScriptedModel([
      finishCall({ outcome: 'PARTIAL', answer: 'late answer', citations: [], gaps: ['g'] }),
      finishCall({ outcome: 'PARTIAL', answer: 'Fresh answer.', citations: [], gaps: ['g'] })
    ])
    const gate = deferred()
    model.gate = gate.promise
    const service = new AssistantService({ database: fixture.database, createModel: () => model })

    const pending = service.ask('A question that will be superseded')
    // Wait until the model turn actually starts so the scripted index is
    // deterministic; the reset then cancels the in-flight question.
    await vi.waitFor(() => {
      expect(model.recordedMessages.length).toBe(1)
    })
    service.reset()
    gate.resolve()
    const superseded = await pending

    expect(superseded.cancelled).toBe(true)
    const afterReset = await service.status()
    expect(afterReset.busy).toBe(false)

    const fresh = await service.ask('A new question after the reset')
    expect(fresh.answer).toBe('Fresh answer.')
    expect(fresh.finished).toBe(true)
    await service.dispose()
  })

  it('reports a persistent provider outage as a partial answer naming the error', async () => {
    const model = new ScriptedModel([
      new Error('Ollama is not reachable'),
      new Error('Ollama is not reachable')
    ])
    const service = new AssistantService({ database: fixture.database, createModel: () => model })

    const answer = await service.ask('How much did I spend last month?')

    expect(answer.outcome).toBe('PARTIAL')
    expect(answer.finished).toBe(false)
    expect(answer.error).toContain('Ollama is not reachable')
    await service.dispose()
  })

  it('validates the question at the boundary', async () => {
    const model = new ScriptedModel([])
    const service = new AssistantService({ database: fixture.database, createModel: () => model })

    await expect(service.ask('')).rejects.toBeInstanceOf(z.ZodError)
    await expect(service.ask('   ')).rejects.toBeInstanceOf(z.ZodError)
    await expect(service.ask('q'.repeat(2001))).rejects.toBeInstanceOf(z.ZodError)
    await service.dispose()
  })

  it('leaves financial records unchanged while answering', async () => {
    const countBefore = (
      fixture.database.prepare('SELECT COUNT(*) AS count FROM transactions').get() as {
        count: number
      }
    ).count
    const model = new ScriptedModel([
      {
        kind: 'tool_calls',
        calls: [toolCall('summarize_finances', { period: { preset: 'latest_month' } })]
      },
      finishCall({
        outcome: 'ANSWERED',
        answer: 'Spending summarized.',
        citations: [{ handle: 'T1' }]
      })
    ])
    const service = new AssistantService({ database: fixture.database, createModel: () => model })

    const answer = await service.ask('How much did I spend in the latest month?')

    expect(answer.outcome).toBe('ANSWERED')
    const countAfter = (
      fixture.database.prepare('SELECT COUNT(*) AS count FROM transactions').get() as {
        count: number
      }
    ).count
    expect(countAfter).toBe(countBefore)
    await service.dispose()
  })
})
