import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { AssistantFixture } from '../assistant/fixture'
import { assistantFixtureExpectations, createAssistantFixture } from '../assistant/fixture'
import { AssistantToolRegistry, type AssistantToolResult } from '../assistant/tools'
import { AssistantSession } from '../assistant/session'
import { OllamaAssistantModel } from '../assistant/ollama'
import { localIsoDate } from '../assistant/periods'
import { AssistantModelNotVerifiedError } from '../assistant/errors'
import { MerchantAliasRepository } from '../storage/categorisation'
import type { AgentModel, AssistantToolCall, ModelMessage, ModelTurn } from '../assistant/model'

class ScriptedModel implements AgentModel {
  readonly provider = 'local' as const
  readonly modelName = 'scripted-test-model'
  readonly turns: (ModelTurn | Error)[]
  readonly recordedMessages: ModelMessage[][] = []
  private index = 0

  constructor(turns: (ModelTurn | Error)[]) {
    this.turns = turns
  }

  async generate(messages: ModelMessage[]): Promise<ModelTurn> {
    this.recordedMessages.push(messages.map((message) => ({ ...message })))
    const turn = this.turns[this.index]
    this.index += 1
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

function toolCalls(...calls: AssistantToolCall[]): ModelTurn {
  return { kind: 'tool_calls', calls }
}

function textMessage(text: string): ModelTurn {
  return { kind: 'message', text }
}

function finishCall(args: Record<string, unknown>): ModelTurn {
  return {
    kind: 'tool_calls',
    calls: [{ id: 'call-finish', name: 'finish_answer', arguments: args }]
  }
}

function okData(result: AssistantToolResult): Record<string, unknown> {
  expect(result.status).toBe('ok')
  return result.status === 'ok' ? (result.data as Record<string, unknown>) : {}
}

describe('assistant tools', () => {
  let directory: string
  let fixture: AssistantFixture
  let registry: AssistantToolRegistry

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sampo-assistant-'))
    fixture = createAssistantFixture(join(directory, 'fixture.sqlite3'))
    registry = new AssistantToolRegistry(fixture.database)
  })

  afterEach(() => {
    fixture.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('summarizes an explicit period with deterministic integer-cent totals', async () => {
    const result = await registry.execute('summarize_finances', {
      period: { dateFrom: '2026-10-01', dateTo: '2026-10-31' }
    })
    const data = okData(result)
    expect(data.spendingCents).toBe(assistantFixtureExpectations.octoberSpendingCents)
    expect(data.incomeCents).toBe(assistantFixtureExpectations.monthlyIncomeCents)
    expect(data.netCashFlowCents).toBe(
      assistantFixtureExpectations.monthlyIncomeCents -
        assistantFixtureExpectations.octoberSpendingCents
    )
    expect(String(data.limitations).toLowerCase()).toContain('transfer detection is incomplete')
  })

  it('defaults the summary period to the latest imported month', async () => {
    const result = await registry.execute('summarize_finances', {})
    const data = okData(result)
    expect(data.spendingCents).toBe(assistantFixtureExpectations.decemberSpendingCents)
    expect(JSON.stringify(data.period)).toContain('2026-12')
  })

  it('rejects an unordered explicit period', async () => {
    const result = await registry.execute('summarize_finances', {
      period: { dateFrom: '2026-12-31', dateTo: '2026-10-01' }
    })
    expect(result.status).toBe('error')
    expect(result.status === 'error' && result.code).toBe('TOOL_EXECUTION_FAILED')
  })

  it('compares two periods by category with exact group differences', async () => {
    const result = await registry.execute('compare_periods', {
      periodA: { dateFrom: '2026-10-01', dateTo: '2026-10-31' },
      periodB: { dateFrom: '2026-11-01', dateTo: '2026-11-30' },
      groupBy: 'category'
    })
    const data = okData(result)
    const totalsA = data.totalsA as { spendingCents: number }
    const totalsB = data.totalsB as { spendingCents: number }
    expect(totalsA.spendingCents).toBe(assistantFixtureExpectations.octoberSpendingCents)
    expect(totalsB.spendingCents).toBe(assistantFixtureExpectations.novemberSpendingCents)
    const groups = data.groups as { label: string; differenceCents: number }[]
    const groceries = groups.find((group) => group.label.includes('Groceries'))
    expect(groceries).toBeDefined()
    expect(groceries?.differenceCents).toBe(assistantFixtureExpectations.groceryIncreaseCents)
  })

  it('compares two periods by merchant', async () => {
    const result = await registry.execute('compare_periods', {
      periodA: { dateFrom: '2026-10-01', dateTo: '2026-10-31' },
      periodB: { dateFrom: '2026-11-01', dateTo: '2026-11-30' },
      groupBy: 'merchant'
    })
    const data = okData(result)
    const groups = data.groups as { label: string; differenceCents: number }[]
    const mart = groups.find((group) => group.label === 'Synthetic Mart')
    expect(mart).toBeDefined()
    expect(mart?.differenceCents).toBe(assistantFixtureExpectations.groceryIncreaseCents)
  })

  it('queries transactions with classification enrichment', async () => {
    const result = await registry.execute('query_transactions', {
      search: 'SYNTHETIC MART BARCELONA',
      limit: 10
    })
    const data = okData(result)
    expect(data.total).toBe(7)
    const items = data.items as { merchantName?: string; categoryName?: string }[]
    expect(items.length).toBe(7)
    expect(items.filter((item) => item.merchantName === 'Synthetic Mart')).toHaveLength(6)
  })

  it('returns full detail for a refund with its classification', async () => {
    const refundId = fixture.transactionIds['2026-11-12 SYNTHETIC MART BARCELONA']
    const result = await registry.execute('get_transaction_detail', { transactionId: refundId })
    const data = okData(result)
    const transaction = data.transaction as { amountCents: number; transactionType: string }
    expect(transaction.amountCents).toBe(assistantFixtureExpectations.refundCents)
    expect(transaction.transactionType).toBe('refund')
    const classification = data.classification as {
      merchantName?: string
      categoryName?: string
    }
    expect(classification.merchantName).toBe('Synthetic Mart')
    expect(classification.categoryName).toBe('Food / Groceries')
  })

  it('returns reconciliation links for a card settlement', async () => {
    const result = await registry.execute('get_transaction_detail', {
      transactionId: fixture.settlementTransactionId
    })
    const data = okData(result)
    const links = data.links as { kind: string; direction: string; counterparty?: { id: string } }[]
    expect(links).toHaveLength(3)
    expect(links.every((link) => link.kind === 'card_settlement')).toBe(true)
    expect(links.every((link) => link.direction === 'outgoing')).toBe(true)
  })

  it('resolves merchants by exact name, alias and unresolved intermediaries', async () => {
    const exact = await registry.execute('resolve_merchant', { name: 'Synthetic Mart' })
    expect(okData(exact).status).toBe('matched')

    const aliases = new MerchantAliasRepository(fixture.database)
    aliases.create({
      merchantId: fixture.merchantIds.mart,
      matchKind: 'starts_with',
      pattern: 'MART '
    })
    const alias = await registry.execute('resolve_merchant', { name: 'MART -85.50' })
    expect(okData(alias).status).toBe('matched')

    const unresolved = await registry.execute('resolve_merchant', { name: 'NORDPAY CHECKOUT' })
    const unresolvedData = okData(unresolved)
    expect(unresolvedData.status).toBe('unresolved')
    expect(String(unresolvedData.note).length).toBeGreaterThan(0)
  })

  it('lists recurring series and confirms the subscription', async () => {
    const listed = await registry.execute('list_recurring_series', { status: 'confirmed' })
    const listedData = okData(listed)
    const series = listedData.series as {
      seriesId: string
      recurrenceType: string
      typicalAmountCents: number
    }[]
    expect(series).toHaveLength(3)
    const streamly = series.find((candidate) => candidate.seriesId === fixture.streamlySeriesId)
    expect(streamly).toBeDefined()
    expect(streamly?.recurrenceType).toBe('subscription')
    expect(streamly?.typicalAmountCents).toBe(assistantFixtureExpectations.streamlyMonthlyCents)

    const detail = await registry.execute('get_recurring_series', {
      seriesId: fixture.streamlySeriesId
    })
    const detailData = okData(detail)
    const occurrences = detailData.occurrences as { amountCents: number }[]
    expect(occurrences).toHaveLength(3)
    expect(occurrences.every((occurrence) => occurrence.amountCents === -999)).toBe(true)
  })

  it('ranks the largest transactions deterministically over the full committed set', async () => {
    const result = await registry.execute('rank_transactions', {
      period: { dateFrom: '2026-11-01', dateTo: '2026-11-30' },
      limit: 5
    })
    const data = okData(result)
    // November has nine ranked movements: eight expenses plus the refund.
    // The pending purchase and the reconciled card settlement stay excluded.
    expect(data.rankedTotal).toBe(9)
    const items = data.items as {
      rank: number
      transactionDate: string
      originalDescription: string
      amountCents: number
      spendingCents: number
    }[]
    expect(items).toHaveLength(5)
    expect(items[0].spendingCents).toBe(12450)
    expect(items[0].transactionDate).toBe('2026-11-09')
    expect(items.some((item) => item.originalDescription === 'CARD SETTLEMENT')).toBe(false)
    expect(items.some((item) => item.originalDescription.includes('PENDING'))).toBe(false)

    const october = await registry.execute('rank_transactions', {
      period: { dateFrom: '2026-10-01', dateTo: '2026-10-31' }
    })
    const octoberData = okData(october)
    // Own transfers and income are excluded from the ranking.
    expect(octoberData.rankedTotal).toBe(3)
    const octoberItems = octoberData.items as { spendingCents: number }[]
    expect(octoberItems[0].spendingCents).toBe(8550)

    const empty = await registry.execute('rank_transactions', {
      period: { dateFrom: '2024-01-01', dateTo: '2024-12-31' }
    })
    expect(empty.status === 'ok' && empty.empty).toBe(true)
    expect(okData(empty).rankedTotal).toBe(0)
  })

  it('analyzes recurring expenses with annualization and duplicate ambiguity', async () => {
    const result = await registry.execute('analyze_recurring_expenses', {})
    const data = okData(result)
    const series = data.series as {
      seriesId: string
      activity: string
      variableAmounts: boolean
      annualizedEstimateCents: number | null
      actualHistoricalSpendCents: number
      potentialDuplicates: {
        seriesId: string
        basis: string
        amountRangeCents: { minCents: number; maxCents: number }
        amountsOverlap: boolean
      }[]
    }[]
    expect(series).toHaveLength(3)

    const streamly = series.find((candidate) => candidate.seriesId === fixture.streamlySeriesId)
    expect(streamly).toBeDefined()
    expect(['active', 'historical']).toContain(streamly?.activity)
    expect(streamly?.variableAmounts).toBe(false)
    expect(streamly?.annualizedEstimateCents).toBe(
      assistantFixtureExpectations.streamlyAnnualizedCents
    )
    expect(streamly?.actualHistoricalSpendCents).toBe(
      assistantFixtureExpectations.streamlyHistoricalSpendCents
    )

    const merchant = series.find(
      (candidate) => candidate.seriesId === fixture.syntheliaMerchantSeriesId
    )
    expect(merchant).toBeDefined()
    expect(merchant?.annualizedEstimateCents).toBe(
      assistantFixtureExpectations.syntheliaMerchantAnnualizedCents
    )
    expect(merchant?.actualHistoricalSpendCents).toBe(
      assistantFixtureExpectations.syntheliaMerchantHistoricalSpendCents
    )
    expect(merchant?.potentialDuplicates).toHaveLength(1)
    expect(merchant?.potentialDuplicates[0].seriesId).toBe(fixture.syntheliaDescriptionSeriesId)
    expect(merchant?.potentialDuplicates[0].basis).toBe('same_normalized_name')
    // The fixed 12.99 series and the variable 14.99-17.99 series do not
    // overlap, which helps distinguish a price change from two subscriptions.
    expect(merchant?.potentialDuplicates[0].amountsOverlap).toBe(false)
    expect(merchant?.potentialDuplicates[0].amountRangeCents).toEqual({
      minCents: 1499,
      maxCents: 1799
    })

    const description = series.find(
      (candidate) => candidate.seriesId === fixture.syntheliaDescriptionSeriesId
    )
    expect(description).toBeDefined()
    expect(description?.variableAmounts).toBe(true)
    expect(description?.annualizedEstimateCents).toBe(
      assistantFixtureExpectations.syntheliaDescriptionAnnualizedCents
    )
    expect(description?.actualHistoricalSpendCents).toBe(
      assistantFixtureExpectations.syntheliaDescriptionHistoricalSpendCents
    )
    expect(description?.potentialDuplicates).toHaveLength(1)
    expect(description?.potentialDuplicates[0].seriesId).toBe(fixture.syntheliaMerchantSeriesId)

    const single = await registry.execute('analyze_recurring_expenses', {
      seriesId: fixture.streamlySeriesId
    })
    expect(okData(single).series).toHaveLength(1)

    const candidates = await registry.execute('list_recurring_series', { status: 'candidate' })
    const candidateSeries = (okData(candidates).series as { seriesId: string }[])[0]
    expect(candidateSeries).toBeDefined()
    const unconfirmed = await registry.execute('analyze_recurring_expenses', {
      seriesId: candidateSeries.seriesId
    })
    expect(unconfirmed.status === 'error' && unconfirmed.code).toBe('NOT_CONFIRMED')
    const missing = await registry.execute('analyze_recurring_expenses', {
      seriesId: '11111111-1111-4111-8111-000000000098'
    })
    expect(missing.status === 'error' && missing.code).toBe('NOT_FOUND')
  })

  it('reports period coverage for full, past and current months', async () => {
    const october = await registry.execute('summarize_finances', {
      period: { dateFrom: '2026-10-01', dateTo: '2026-10-31' }
    })
    const octoberCoverage = okData(october).coverage as {
      isFullCalendarMonth: boolean
      includesToday: boolean
      dataThroughDate: string | null
      notes: string[]
    }
    expect(octoberCoverage.isFullCalendarMonth).toBe(true)
    expect(octoberCoverage.includesToday).toBe(false)
    expect(octoberCoverage.dataThroughDate).toBe('2026-10-25')

    const today = localIsoDate(new Date())
    const december = await registry.execute('summarize_finances', {
      period: { dateFrom: '2026-12-01', dateTo: '2026-12-31' }
    })
    const decemberCoverage = okData(december).coverage as {
      isFullCalendarMonth: boolean
      includesToday: boolean
      dataThroughDate: string | null
    }
    expect(decemberCoverage.isFullCalendarMonth).toBe(true)
    expect(decemberCoverage.includesToday).toBe(today >= '2026-12-01' && today <= '2026-12-31')
    expect(decemberCoverage.dataThroughDate).toBe('2026-12-25')

    const comparison = await registry.execute('compare_periods', {
      periodA: { dateFrom: '2026-10-01', dateTo: '2026-10-31' },
      periodB: { dateFrom: '2026-11-01', dateTo: '2026-11-30' },
      groupBy: 'category'
    })
    const comparisonData = okData(comparison)
    expect((comparisonData.coverageA as { isFullCalendarMonth: boolean }).isFullCalendarMonth).toBe(
      true
    )
    expect((comparisonData.coverageB as { isFullCalendarMonth: boolean }).isFullCalendarMonth).toBe(
      true
    )
  })

  it('reports unknown tools and invalid arguments as structured errors', async () => {
    const unknown = await registry.execute('no_such_tool', {})
    expect(unknown.status === 'error' && unknown.code).toBe('UNKNOWN_TOOL')

    const invalid = await registry.execute('query_transactions', { limit: 999 })
    expect(invalid.status === 'error' && invalid.code).toBe('INVALID_TOOL_ARGUMENTS')

    const strict = await registry.execute('query_transactions', {
      search: 'MART',
      unexpected: true
    })
    expect(strict.status === 'error' && strict.code).toBe('INVALID_TOOL_ARGUMENTS')
  })

  it('flags empty results so the session can bound unproductive searching', async () => {
    const emptyYear = await registry.execute('summarize_finances', {
      period: { dateFrom: '2024-01-01', dateTo: '2024-12-31' }
    })
    expect(emptyYear.status).toBe('ok')
    expect(emptyYear.status === 'ok' && emptyYear.empty).toBe(true)
    const latest = await registry.execute('summarize_finances', {})
    expect(latest.status === 'ok' && latest.empty).toBe(false)
    const noMatch = await registry.execute('query_transactions', {
      dateFrom: '2024-01-01',
      dateTo: '2024-12-31'
    })
    expect(noMatch.status).toBe('ok')
    expect(noMatch.status === 'ok' && noMatch.empty).toBe(true)
  })

  it('normalizes JSON-encoded and bare-string period references at the boundary', async () => {
    const encoded = await registry.execute('summarize_finances', {
      period: '{"dateFrom": "2026-12-01", "dateTo": "2026-12-31"}'
    })
    expect(encoded.status).toBe('ok')
    expect(okData(encoded).spendingCents).toBe(assistantFixtureExpectations.decemberSpendingCents)

    const barePreset = await registry.execute('summarize_finances', { period: 'previous_month' })
    expect(barePreset.status).toBe('ok')

    const compared = await registry.execute('compare_periods', {
      periodA: '{"dateFrom": "2026-10-01", "dateTo": "2026-10-31"}',
      periodB: '{"dateFrom": "2026-11-01", "dateTo": "2026-11-30"}',
      groupBy: 'category'
    })
    expect(compared.status).toBe('ok')
    const comparison = okData(compared)
    const groups = comparison.groups as { label: string; differenceCents: number }[]
    const groceries = groups.find((group) => group.label.includes('Groceries'))
    expect(groceries?.differenceCents).toBe(assistantFixtureExpectations.groceryIncreaseCents)

    const garbage = await registry.execute('summarize_finances', { period: 'december-ish' })
    expect(garbage.status).toBe('error')
    expect(garbage.status === 'error' && garbage.code).toBe('INVALID_TOOL_ARGUMENTS')
  })
})

describe('assistant session', () => {
  let directory: string
  let fixture: AssistantFixture
  let registry: AssistantToolRegistry

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sampo-assistant-'))
    fixture = createAssistantFixture(join(directory, 'fixture.sqlite3'))
    registry = new AssistantToolRegistry(fixture.database)
  })

  afterEach(() => {
    fixture.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function session(model: AgentModel, overrides = {}): AssistantSession {
    return new AssistantSession({
      model,
      registry,
      periodContext: { today: '2026-12-30', latestImportedMonth: '2026-12' },
      ...overrides
    })
  }

  it('answers with a citation when the model uses the tool and finish contract', async () => {
    const model = new ScriptedModel([
      toolCalls(toolCall('summarize_finances', { period: { preset: 'latest_month' } })),
      finishCall({
        outcome: 'ANSWERED',
        answer: 'You spent 114.09 EUR in December 2026.',
        citations: [{ handle: 'T1' }]
      })
    ])
    const answer = await session(model).ask('How much did I spend in December 2026?')
    expect(answer.outcome).toBe('ANSWERED')
    expect(answer.finished).toBe(true)
    expect(answer.citations).toEqual([{ handle: 'T1', tool: 'summarize_finances' }])
    expect(answer.toolCallCount).toBe(1)
    const toolMessage = model.recordedMessages[1].find((message) => message.role === 'tool')
    expect(toolMessage?.content).toContain('11409')
    expect(toolMessage?.content).toContain('"handle":"T1"')
  })

  it('rejects CLARIFICATION without a clarifying question and accepts a valid one', async () => {
    const model = new ScriptedModel([
      finishCall({ outcome: 'CLARIFICATION', answer: 'Which periods?' }),
      finishCall({
        outcome: 'CLARIFICATION',
        answer: 'I need the periods to compare.',
        clarificationQuestion: 'Which two periods would you like me to compare?'
      })
    ])
    const answer = await session(model).ask('Compare my spending.')
    expect(answer.outcome).toBe('CLARIFICATION')
    expect(answer.clarificationQuestion).toBe('Which two periods would you like me to compare?')
    const feedback = model.recordedMessages[1].find(
      (message) => message.role === 'tool' && message.content.includes('INVALID_FINISH')
    )
    expect(feedback).toBeDefined()
  })

  it('rejects ANSWERED without citations', async () => {
    const model = new ScriptedModel([
      toolCalls(toolCall('summarize_finances', {})),
      finishCall({ outcome: 'ANSWERED', answer: 'You spent a lot.' }),
      finishCall({
        outcome: 'ANSWERED',
        answer: 'You spent 114.09 EUR in December 2026.',
        citations: [{ handle: 'T1' }]
      })
    ])
    const answer = await session(model).ask('How much did I spend?')
    expect(answer.outcome).toBe('ANSWERED')
    expect(answer.finished).toBe(true)
    const feedback = model.recordedMessages[2].find(
      (message) => message.role === 'tool' && message.content.includes('at least one citation')
    )
    expect(feedback).toBeDefined()
  })

  it('rejects PARTIAL without gaps', async () => {
    const model = new ScriptedModel([
      finishCall({ outcome: 'PARTIAL', answer: 'I could not fully answer.' }),
      finishCall({
        outcome: 'PARTIAL',
        answer: 'I could not fully answer.',
        gaps: ['no data for the requested period']
      })
    ])
    const answer = await session(model).ask('Tell me something odd.')
    expect(answer.outcome).toBe('PARTIAL')
    expect(answer.finished).toBe(true)
    expect(answer.gaps).toEqual(['no data for the requested period'])
  })

  it('rejects unknown citation handles', async () => {
    const model = new ScriptedModel([
      finishCall({
        outcome: 'ANSWERED',
        answer: 'You spent 114.09 EUR.',
        citations: [{ handle: 'T9' }]
      }),
      finishCall({
        outcome: 'PARTIAL',
        answer: 'I could not gather evidence.',
        gaps: ['no tool results were produced']
      })
    ])
    const answer = await session(model).ask('How much did I spend?')
    expect(answer.outcome).toBe('PARTIAL')
    const feedback = model.recordedMessages[1].find(
      (message) => message.role === 'tool' && message.content.includes('Unknown citation handles')
    )
    expect(feedback).toBeDefined()
  })

  it('surfaces unknown tools and invalid arguments to the model as errors', async () => {
    const model = new ScriptedModel([
      toolCalls(toolCall('no_such_tool', {}), toolCall('query_transactions', { limit: 999 })),
      finishCall({
        outcome: 'PARTIAL',
        answer: 'I could not query the records.',
        gaps: ['the requested tool call was invalid']
      })
    ])
    const answer = await session(model).ask('Do the thing.')
    expect(answer.outcome).toBe('PARTIAL')
    expect(answer.toolCallCount).toBe(2)
    const toolMessages = model.recordedMessages[1].filter((message) => message.role === 'tool')
    expect(toolMessages.some((message) => message.content.includes('UNKNOWN_TOOL'))).toBe(true)
    expect(toolMessages.some((message) => message.content.includes('INVALID_TOOL_ARGUMENTS'))).toBe(
      true
    )
  })

  it('retries a provider error once without consuming a round', async () => {
    const model = new ScriptedModel([
      new Error('socket hang up'),
      toolCalls(toolCall('summarize_finances', {})),
      finishCall({
        outcome: 'ANSWERED',
        answer: 'You spent 114.09 EUR in December 2026.',
        citations: [{ handle: 'T1' }]
      })
    ])
    const answer = await session(model).ask('How much did I spend?')
    expect(answer.outcome).toBe('ANSWERED')
    expect(answer.rounds).toBe(2)
  })

  it('returns an unfinished partial answer when the provider keeps failing', async () => {
    const model = new ScriptedModel([new Error('down'), new Error('still down')])
    const answer = await session(model).ask('How much did I spend?')
    expect(answer.outcome).toBe('PARTIAL')
    expect(answer.finished).toBe(false)
    expect(answer.error).toContain('down')
    expect(answer.gaps).toContain('the local model did not respond')
  })

  it('stops at the round budget with an unfinished partial answer', async () => {
    const model = new ScriptedModel(
      Array.from({ length: 4 }, () => toolCalls(toolCall('summarize_finances', {})))
    )
    const answer = await session(model, { maxRounds: 2 }).ask('How much did I spend?')
    expect(answer.outcome).toBe('PARTIAL')
    expect(answer.finished).toBe(false)
    expect(answer.rounds).toBe(2)
    expect(answer.gaps).toContain('round budget exhausted')
  })

  it('nudges plain text once and then completes through the contract', async () => {
    const model = new ScriptedModel([
      textMessage('I think you spent a fair amount in December.'),
      toolCalls(toolCall('summarize_finances', {})),
      finishCall({
        outcome: 'ANSWERED',
        answer: 'You spent 114.09 EUR in December 2026.',
        citations: [{ handle: 'T1' }]
      })
    ])
    const answer = await session(model).ask('How much did I spend?')
    expect(answer.outcome).toBe('ANSWERED')
    expect(answer.finished).toBe(true)
    const nudge = model.recordedMessages[1].find(
      (message) => message.role === 'user' && message.content.includes('finish_answer')
    )
    expect(nudge).toBeDefined()
  })

  it('reports a contract gap when the model never uses the finish tool', async () => {
    const model = new ScriptedModel([
      textMessage('I think you spent a fair amount.'),
      textMessage('Really, a fair amount.')
    ])
    const answer = await session(model).ask('How much did I spend?')
    expect(answer.outcome).toBe('PARTIAL')
    expect(answer.finished).toBe(false)
    expect(answer.gaps).toContain('the model did not use the finish tool contract')
  })

  it('keeps follow-up context across turns', async () => {
    const model = new ScriptedModel([
      toolCalls(toolCall('summarize_finances', {})),
      finishCall({
        outcome: 'ANSWERED',
        answer: 'You spent 114.09 EUR in December 2026.',
        citations: [{ handle: 'T1' }]
      }),
      toolCalls(toolCall('summarize_finances', { period: { preset: 'previous_month' } })),
      finishCall({
        outcome: 'ANSWERED',
        answer: 'In November 2026 you spent 471.64 EUR.',
        citations: [{ handle: 'T1' }]
      })
    ])
    const active = session(model)
    await active.ask('How much did I spend in December 2026?')
    const second = await active.ask('And in November 2026?')
    expect(second.outcome).toBe('ANSWERED')
    const secondTurnMessages = model.recordedMessages[2]
    expect(secondTurnMessages.some((message) => message.content.includes('December 2026?'))).toBe(
      true
    )
    expect(secondTurnMessages.some((message) => message.content.includes('114.09'))).toBe(true)
  })

  it('refuses a tool after two consecutive failures in one turn', async () => {
    const model = new ScriptedModel([
      toolCalls(toolCall('get_transaction_detail', { transactionId: 'not-a-uuid' })),
      toolCalls(toolCall('get_transaction_detail', { transactionId: 'not-a-uuid' })),
      toolCalls(toolCall('get_transaction_detail', { transactionId: 'not-a-uuid' })),
      finishCall({
        outcome: 'PARTIAL',
        answer: 'I could not open that transaction.',
        gaps: ['the transaction reference was invalid']
      })
    ])
    const answer = await session(model).ask('Show me that transaction.')
    expect(answer.outcome).toBe('PARTIAL')
    const finalMessages = model.recordedMessages[3]
    const refused = finalMessages.find(
      (message) => message.role === 'tool' && message.content.includes('REPEATED_UNSUCCESSFUL_CALL')
    )
    expect(refused).toBeDefined()
  })

  it('resets the repeated-failure counters after a successful tool call', async () => {
    const model = new ScriptedModel([
      toolCalls(toolCall('get_transaction_detail', { transactionId: 'bad-one' })),
      toolCalls(toolCall('get_transaction_detail', { transactionId: 'bad-two' })),
      toolCalls(toolCall('summarize_finances', {})),
      toolCalls(toolCall('get_transaction_detail', { transactionId: 'bad-three' })),
      finishCall({
        outcome: 'PARTIAL',
        answer: 'I could not open that transaction.',
        gaps: ['the transaction reference was invalid']
      })
    ])
    const answer = await session(model).ask('Show me that transaction.')
    expect(answer.outcome).toBe('PARTIAL')
    const fourthTurn = model.recordedMessages[3]
    expect(
      fourthTurn.some(
        (message) => message.role === 'tool' && message.content.includes('INVALID_TOOL_ARGUMENTS')
      )
    ).toBe(true)
    expect(
      fourthTurn.some((message) => message.content.includes('REPEATED_UNSUCCESSFUL_CALL'))
    ).toBe(false)
  })

  it('ends the turn when the same successful tool call repeats without new information', async () => {
    const model = new ScriptedModel([
      toolCalls(toolCall('summarize_finances', {})),
      toolCalls(toolCall('summarize_finances', {})),
      toolCalls(toolCall('summarize_finances', {})),
      finishCall({
        outcome: 'ANSWERED',
        answer: 'You spent 114.09 EUR in December 2026.',
        citations: [{ handle: 'T1' }]
      })
    ])
    const answer = await session(model).ask('How much did I spend?')
    expect(answer.outcome).toBe('PARTIAL')
    expect(answer.finished).toBe(false)
    expect(answer.gaps).toContain('repeated identical tool calls')
    expect(answer.rounds).toBe(3)
  })

  it('gives corrective feedback when a provider response is retried', async () => {
    const model = new ScriptedModel([
      new Error('socket hang up'),
      toolCalls(toolCall('summarize_finances', {})),
      finishCall({
        outcome: 'ANSWERED',
        answer: 'You spent 114.09 EUR in December 2026.',
        citations: [{ handle: 'T1' }]
      })
    ])
    const answer = await session(model).ask('How much did I spend?')
    expect(answer.outcome).toBe('ANSWERED')
    const retryMessages = model.recordedMessages[1]
    expect(
      retryMessages.some(
        (message) => message.role === 'user' && message.content.includes('could not be used')
      )
    ).toBe(true)
  })

  it('states grounding, follow-up and clarification policy in the system prompt', async () => {
    const model = new ScriptedModel([
      finishCall({
        outcome: 'CLARIFICATION',
        answer: 'I need the periods to compare.',
        clarificationQuestion: 'Which two periods would you like me to compare?'
      })
    ])
    await session(model).ask('Compare my spending.')
    const policy = model.recordedMessages[0][0].content
    expect(policy).toContain('never in the latest period present in the data')
    expect(policy).toContain('keeps the subject and period of the previous turn')
    expect(policy).toContain('targeted clarifying question')
    expect(policy).toContain('even if partial')
    expect(policy).toContain('Never sum, subtract or average transaction amounts yourself')
    expect(policy).toContain('treat a named month as its full ISO range')
  })

  it('nudges to finish after the default tool-call budget', async () => {
    const periods = [
      { preset: 'latest_month' },
      { preset: 'previous_month' },
      { preset: 'last_3_months' },
      { preset: 'last_6_months' },
      { preset: 'this_year' }
    ]
    const model = new ScriptedModel([
      ...periods.map((period) => toolCalls(toolCall('summarize_finances', { period }))),
      finishCall({
        outcome: 'PARTIAL',
        answer: 'Here is what I gathered before finishing.',
        gaps: ['not every period was examined']
      })
    ])
    const answer = await session(model).ask('Summarize my finances.')
    expect(answer.outcome).toBe('PARTIAL')
    const nudge = model.recordedMessages[5].find(
      (message) =>
        message.role === 'user' && message.content.includes('Finish now with finish_answer')
    )
    expect(nudge).toBeDefined()
  })

  it('nudges the model to report gaps after consecutive empty results', async () => {
    const model = new ScriptedModel([
      toolCalls(
        toolCall('summarize_finances', {
          period: { dateFrom: '2024-01-01', dateTo: '2024-06-30' }
        })
      ),
      toolCalls(toolCall('query_transactions', { dateFrom: '2024-01-01', dateTo: '2024-12-31' })),
      finishCall({
        outcome: 'PARTIAL',
        answer: 'There is no data for 2024.',
        gaps: ['no transactions in 2024']
      })
    ])
    const answer = await session(model).ask('How much did I spend on holidays in 2024?')
    expect(answer.outcome).toBe('PARTIAL')
    const finalTurn = model.recordedMessages[2]
    expect(
      finalTurn.some(
        (message) => message.role === 'user' && message.content.includes('returned no data')
      )
    ).toBe(true)
  })
})

describe('local provider verification', () => {
  function transportFor(tags: unknown, show: unknown) {
    return async (_method: string, path: string): Promise<unknown> => {
      if (path === '/api/tags') return tags
      if (path === '/api/show') return show
      throw new Error('unexpected path: ' + path)
    }
  }

  const mlxTags = {
    models: [
      {
        name: 'qwen4:35b-a3b',
        details: { format: 'safetensors', runner: 'mlx' },
        remote_host: null,
        remote_model: null
      }
    ]
  }
  const mlxShow = {
    capabilities: ['completion', 'vision', 'tools', 'thinking'],
    details: { format: 'safetensors', runner: 'mlx', family: 'qwen4_moe' },
    model_info: { 'general.architecture': 'qwen4_moe' },
    remote_host: null,
    remote_model: null
  }

  it('accepts a local safetensors model served by the MLX runner', async () => {
    const model = new OllamaAssistantModel({ transport: transportFor(mlxTags, mlxShow) })
    await expect(model.verifyRoute()).resolves.toBeUndefined()
  })

  it('accepts a local gguf model', async () => {
    const model = new OllamaAssistantModel({
      transport: transportFor(
        { models: [{ name: 'qwen4:35b-a3b', details: { format: 'gguf' } }] },
        {
          capabilities: ['completion', 'tools'],
          details: { format: 'gguf' },
          model_info: { 'general.architecture': 'qwen4' }
        }
      )
    })
    await expect(model.verifyRoute()).resolves.toBeUndefined()
  })

  it('rejects remote model metadata', async () => {
    const remoteTag = new OllamaAssistantModel({
      transport: transportFor(
        { models: [{ name: 'qwen4:35b-a3b', remote_host: 'ollama.com' }] },
        mlxShow
      )
    })
    await expect(remoteTag.verifyRoute()).rejects.toThrow(AssistantModelNotVerifiedError)

    const remoteShow = new OllamaAssistantModel({
      transport: transportFor(
        { models: [{ name: 'qwen4:35b-a3b' }] },
        { ...mlxShow, remote_model: 'qwen4:35b-a3b-cloud' }
      )
    })
    await expect(remoteShow.verifyRoute()).rejects.toThrow(AssistantModelNotVerifiedError)
  })

  it('rejects unsupported formats and missing local metadata', async () => {
    const unsupported = new OllamaAssistantModel({
      transport: transportFor(
        { models: [{ name: 'qwen4:35b-a3b', details: { format: 'onnx' } }] },
        { capabilities: ['tools'], details: { format: 'onnx' }, model_info: { a: 1 } }
      )
    })
    await expect(unsupported.verifyRoute()).rejects.toThrow(AssistantModelNotVerifiedError)

    const missingInfo = new OllamaAssistantModel({
      transport: transportFor(
        { models: [{ name: 'qwen4:35b-a3b', details: { format: 'safetensors' } }] },
        { capabilities: ['tools'], details: { format: 'safetensors' } }
      )
    })
    await expect(missingInfo.verifyRoute()).rejects.toThrow(AssistantModelNotVerifiedError)
  })
})

describe('local inference options', () => {
  it('uses the proven local inference defaults in the chat request', async () => {
    let chatBody: Record<string, unknown> | undefined
    const model = new OllamaAssistantModel({
      transport: async (_method, path, body) => {
        if (path === '/api/chat') {
          chatBody = body as Record<string, unknown>
          return { message: { content: 'ok' } }
        }
        throw new Error('unexpected path: ' + path)
      }
    })
    const turn = await model.generate([{ role: 'user', content: 'hello' }], [])
    expect(turn.kind).toBe('message')
    expect(chatBody).toMatchObject({
      think: false,
      keep_alive: '10m',
      options: { temperature: 0, num_ctx: 32768, num_predict: 2048 }
    })
  })

  it('allows explicitly enabling thinking and overriding inference options', async () => {
    let chatBody: Record<string, unknown> | undefined
    const model = new OllamaAssistantModel({
      think: true,
      numCtx: 16384,
      temperature: 0.2,
      numPredict: 1024,
      keepAlive: '5m',
      transport: async (_method, path, body) => {
        if (path === '/api/chat') {
          chatBody = body as Record<string, unknown>
          return { message: { content: 'ok' } }
        }
        throw new Error('unexpected path: ' + path)
      }
    })
    await model.generate([{ role: 'user', content: 'hello' }], [])
    expect(chatBody).toMatchObject({
      think: true,
      keep_alive: '5m',
      options: { temperature: 0.2, num_ctx: 16384, num_predict: 1024 }
    })
  })
})
