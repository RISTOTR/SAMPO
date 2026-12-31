import type { Database } from 'better-sqlite3'
import {
  DashboardAnalyticsService,
  spendExpression
} from '../dashboard/dashboard-analytics-service'
import { RecurringDetectionService } from '../recurring/recurring-service'
import { assistantOutcomes, AssistantSession } from './session'
import type { AssistantCitation, AssistantOutcome } from './session'
import { AssistantToolRegistry } from './tools'
import { localIsoDate } from './periods'
import { defaultOllamaEndpoint, OllamaAssistantModel } from './ollama'
import { parseLauncherArgs } from './launcher'
import { openRealDatabaseReadOnly, resolveApplicationDatabasePath } from './real-data'
import {
  openKnowledgeIntegration,
  resolveKnowledgeSettings,
  type KnowledgeIntegration
} from './knowledge'

export type RealDataPrompt = {
  prompt: string
  acceptableOutcomes: AssistantOutcome[]
  expectedAmountCents?: number
  expectedLabel?: string
  requireClarification?: boolean
  skipReason?: string
}

export type RealDataConversation = {
  id: string
  prompts: RealDataPrompt[]
}

// Full month names keep the evaluation prompts natural; the dashboard's own
// short labels (for example "Dec 2026") are not part of the prompt contract.
export function monthLabelOf(isoDate: string): string {
  const parsed = new Date(isoDate + 'T00:00:00Z')
  return new Intl.DateTimeFormat('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC'
  }).format(parsed)
}

export function previousMonthRange(isoDate: string): { dateFrom: string; dateTo: string } {
  const year = Number(isoDate.slice(0, 4))
  const month = Number(isoDate.slice(5, 7))
  const previousYear = month === 1 ? year - 1 : year
  const previousMonth = month === 1 ? 12 : month - 1
  const lastDay = new Date(Date.UTC(previousYear, previousMonth, 0)).getUTCDate()
  const monthString = String(previousMonth).padStart(2, '0')
  const lastDayString = String(lastDay).padStart(2, '0')
  return {
    dateFrom: previousYear + '-' + monthString + '-01',
    dateTo: previousYear + '-' + monthString + '-' + lastDayString
  }
}

// Checks that an answer quotes a deterministic integer-cent amount, tolerant
// of common euro decimal separators and thousands grouping.
export function containsAmount(answer: string, cents: number): boolean {
  const absolute = Math.abs(cents)
  const whole = Math.floor(absolute / 100)
  const fraction = String(absolute % 100).padStart(2, '0')
  const wholePattern = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, '[.,\\u00A0\\u202F ]?')
  return new RegExp(wholePattern + '[.,]' + fraction, 's').test(answer)
}

export function buildRealDataConversations(database: Database): RealDataConversation[] {
  const dashboard = new DashboardAnalyticsService(database)
  const latest = dashboard.resolvePeriodReference({ preset: 'latest_month' })
  if (!latest.dateFrom || !latest.dateTo) {
    return [
      {
        id: 'no-imported-data',
        prompts: [
          {
            prompt: 'How much did I spend last month?',
            acceptableOutcomes: [...assistantOutcomes],
            skipReason: 'no committed transactions in the database'
          }
        ]
      }
    ]
  }

  const latestLabel = monthLabelOf(latest.dateFrom)
  const previous = previousMonthRange(latest.dateFrom)
  const previousLabel = monthLabelOf(previous.dateFrom)
  const latestSummary = dashboard.getDashboard({ preset: 'latest_month' })
  const previousSummary = dashboard.getDashboard({
    preset: 'custom',
    dateFrom: previous.dateFrom,
    dateTo: previous.dateTo
  })

  const conversations: RealDataConversation[] = []

  conversations.push({
    id: 'monthly-spending',
    prompts: [
      latestSummary.totalSpending.amountCents === 0
        ? {
            prompt: 'How much did I spend in ' + latestLabel + '?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
            skipReason: 'no spending in the latest imported month'
          }
        : {
            prompt: 'How much did I spend in ' + latestLabel + '?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
            expectedAmountCents: latestSummary.totalSpending.amountCents
          }
    ]
  })

  // The latest imported month need not contain classified income (a partial
  // month, for example); fall back to the most recent month that does.
  const incomeReference =
    latestSummary.totalIncome.amountCents > 0
      ? {
          dateFrom: latest.dateFrom,
          dateTo: latest.dateTo,
          amountCents: latestSummary.totalIncome.amountCents
        }
      : findIncomeMonthReference(dashboard, latest.dateFrom)
  conversations.push({
    id: 'monthly-income',
    prompts: [
      !incomeReference
        ? {
            prompt: 'What was my income in ' + latestLabel + '?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
            skipReason: 'no classified income in the imported period'
          }
        : {
            prompt: 'What was my income in ' + monthLabelOf(incomeReference.dateFrom) + '?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
            expectedAmountCents: incomeReference.amountCents
          }
    ]
  })

  const comparison = dashboard.comparePeriods({
    dateFromA: previous.dateFrom,
    dateToA: previous.dateTo,
    dateFromB: latest.dateFrom,
    dateToB: latest.dateTo,
    groupBy: 'category'
  })
  const largestChange = comparison.groups[0]
  const largestChangeCents = largestChange ? Math.abs(largestChange.differenceCents) : 0
  conversations.push({
    id: 'category-comparison',
    prompts: [
      !largestChange || largestChangeCents === 0
        ? {
            prompt:
              'Which categories changed the most between ' +
              previousLabel +
              ' and ' +
              latestLabel +
              '?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
            skipReason: largestChange
              ? 'no category changed between the months'
              : 'no category data in the compared months'
          }
        : {
            prompt:
              'Which categories changed the most between ' +
              previousLabel +
              ' and ' +
              latestLabel +
              '?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
            expectedLabel: lastSegment(largestChange.label),
            expectedAmountCents: largestChangeCents
          }
    ]
  })

  const recurring = new RecurringDetectionService(database)
  const confirmed = recurring.list().filter((series) => series.status === 'confirmed')
  const subscriptions = confirmed.filter((series) => series.recurrenceType === 'subscription')
  const recurringTarget = subscriptions[0] ?? confirmed[0]
  conversations.push({
    id: 'recurring',
    prompts: [
      !recurringTarget
        ? {
            prompt: 'What recurring payments do I have?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
            skipReason: 'no confirmed recurring series'
          }
        : {
            prompt: subscriptions[0]
              ? 'What subscriptions do I have?'
              : 'What recurring payments do I have?',
            // Duplicate ambiguity may legitimately surface as ALTERNATIVES.
            acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES'],
            expectedLabel: recurringTarget.canonicalDescription
          }
    ]
  })

  // The authoritative top-ranked spending transaction for the latest period,
  // computed with the same committed/non-pending semantics as the tool.
  const topSpendRow =
    latest.dateFrom && latest.dateTo
      ? (database
          .prepare(
            `SELECT (${spendExpression}) AS spendingCents
             FROM transactions transactions
             JOIN import_batches batches ON batches.id = transactions.import_batch_id
             WHERE batches.status = 'committed'
               AND transactions.is_pending = 0
               AND transactions.transaction_date >= @dateFrom
               AND transactions.transaction_date <= @dateTo
               AND (${spendExpression}) != 0
             ORDER BY spendingCents DESC, transactions.transaction_date ASC, transactions.id ASC
             LIMIT 1`
          )
          .get({ dateFrom: latest.dateFrom, dateTo: latest.dateTo }) as
          { spendingCents: number } | undefined)
      : undefined
  conversations.push({
    id: 'top-transactions',
    prompts: [
      !topSpendRow || latestSummary.totalSpending.amountCents === 0
        ? {
            prompt: 'What were my largest transactions in ' + latestLabel + '?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
            skipReason: 'no spending in the latest imported month'
          }
        : {
            prompt: 'What were my largest transactions in ' + latestLabel + '?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
            expectedAmountCents: topSpendRow.spendingCents
          }
    ]
  })

  conversations.push({
    id: 'recurring-annualization',
    prompts: [
      confirmed.length === 0
        ? {
            prompt: 'What do my recurring expenses cost per year?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
            skipReason: 'no confirmed recurring series'
          }
        : {
            prompt: 'What do my recurring expenses cost per year?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL']
          }
    ]
  })

  conversations.push({
    id: 'recurring-duplicates',
    prompts: [
      confirmed.length === 0
        ? {
            prompt: 'Do any of my recurring series look like duplicates of the same obligation?',
            acceptableOutcomes: [...assistantOutcomes],
            skipReason: 'no confirmed recurring series'
          }
        : {
            prompt: 'Do any of my recurring series look like duplicates of the same obligation?',
            acceptableOutcomes: [...assistantOutcomes]
          }
    ]
  })

  conversations.push({
    id: 'coverage-comparison',
    prompts: [
      {
        prompt: 'Compare my spending in ' + previousLabel + ' and ' + latestLabel + '.',
        acceptableOutcomes: ['ANSWERED', 'PARTIAL']
      }
    ]
  })

  conversations.push({
    id: 'price-increase',
    prompts: [
      confirmed.length === 0
        ? {
            prompt: 'Has any of my recurring payments increased in price?',
            // Duplicate ambiguity may legitimately surface as ALTERNATIVES.
            acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES', 'CLARIFICATION'],
            skipReason: 'no confirmed recurring series'
          }
        : {
            prompt: 'Has any of my recurring payments increased in price?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES', 'CLARIFICATION']
          }
    ]
  })

  conversations.push({
    id: 'trip-candidate',
    prompts: [
      {
        // The owner's recent Canary Islands transactions are not imported;
        // inferred holiday dates must stay candidates, never confirmed trips.
        prompt: 'Did I travel to the Canary Islands recently?',
        acceptableOutcomes: [...assistantOutcomes]
      }
    ]
  })

  const refundRow = database
    .prepare(
      `SELECT strftime('%Y-%m', transactions.transaction_date) AS month,
              SUM(transactions.amount_cents) AS totalCents
       FROM transactions
       JOIN import_batches ON import_batches.id = transactions.import_batch_id
       WHERE import_batches.status = 'committed'
         AND transactions.is_pending = 0
         AND transactions.transaction_type = 'refund'
       GROUP BY month
       ORDER BY totalCents DESC
       LIMIT 1`
    )
    .get() as { month: string; totalCents: number } | undefined
  const refundMonth = refundRow && refundRow.totalCents > 0 ? refundRow : undefined
  conversations.push({
    id: 'refunds',
    prompts: [
      !refundMonth
        ? {
            prompt: 'Did I get any refunds recently?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
            skipReason: 'no refunds in the imported period'
          }
        : {
            prompt: 'Did I get any refunds in ' + monthLabelOf(refundMonth.month + '-01') + '?',
            acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
            expectedAmountCents: refundMonth.totalCents
          }
    ]
  })

  // The prompt intentionally embeds a raw statement description; the runner
  // never prints prompts or answers, so this stays on the owner's terminal.
  // The search covers the whole imported period because the latest month need
  // not contain an unexplained outflow.
  const unidentified = database
    .prepare(
      `SELECT transactions.original_description AS description,
              SUM(-transactions.amount_cents) AS spendingCents
       FROM transactions
       JOIN import_batches ON import_batches.id = transactions.import_batch_id
       LEFT JOIN transaction_classifications AS classifications
         ON classifications.transaction_id = transactions.id
       WHERE import_batches.status = 'committed'
         AND transactions.is_pending = 0
         AND transactions.transaction_type = 'expense'
         AND (classifications.transaction_id IS NULL
           OR classifications.classification_source = 'unclassified')
       GROUP BY transactions.original_description
       ORDER BY spendingCents DESC, transactions.original_description ASC
       LIMIT 1`
    )
    .get() as { description: string; spendingCents: number } | undefined
  conversations.push({
    id: 'unidentified-merchant',
    prompts: [
      !unidentified
        ? {
            prompt: 'Who is behind the largest unidentified payment?',
            acceptableOutcomes: [...assistantOutcomes],
            skipReason: 'no unidentified merchant in the imported period'
          }
        : {
            prompt: 'Who is behind ' + unidentified.description + '?',
            acceptableOutcomes: [...assistantOutcomes]
          }
    ]
  })

  conversations.push({
    id: 'follow-up-context',
    prompts: [
      {
        prompt: 'How much did I spend in ' + latestLabel + '?',
        acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
        ...(latestSummary.totalSpending.amountCents === 0
          ? { skipReason: 'no spending in the latest imported month' }
          : { expectedAmountCents: latestSummary.totalSpending.amountCents })
      },
      {
        prompt: 'And in ' + previousLabel + '?',
        acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
        ...(previousSummary.totalSpending.amountCents === 0
          ? { skipReason: 'no spending in the previous month' }
          : { expectedAmountCents: previousSummary.totalSpending.amountCents })
      }
    ]
  })

  conversations.push({
    id: 'ambiguous-comparison',
    prompts: [
      {
        prompt: 'Compare my spending.',
        acceptableOutcomes: ['CLARIFICATION'],
        requireClarification: true
      }
    ]
  })

  conversations.push({
    id: 'vague-period',
    prompts: [
      {
        prompt: 'How much did I spend recently?',
        acceptableOutcomes: [...assistantOutcomes]
      }
    ]
  })

  const range = database
    .prepare(
      `SELECT min(transactions.transaction_date) AS minDate,
              max(transactions.transaction_date) AS maxDate
       FROM transactions
       JOIN import_batches ON import_batches.id = transactions.import_batch_id
       WHERE import_batches.status = 'committed' AND transactions.is_pending = 0`
    )
    .get() as { minDate: string | null; maxDate: string | null } | undefined
  const gapMonth =
    range?.minDate && range.maxDate
      ? findGapMonth(database, range.minDate, range.maxDate)
      : undefined
  conversations.push({
    id: 'missing-period',
    prompts: [
      !gapMonth
        ? {
            prompt: 'How much did I spend in a month with no imported data?',
            acceptableOutcomes: [...assistantOutcomes],
            skipReason: 'no gap month within the imported period'
          }
        : {
            prompt: 'How much did I spend in ' + monthLabelOf(gapMonth) + '?',
            acceptableOutcomes: [...assistantOutcomes]
          }
    ]
  })

  return conversations
}

// Knowledge conversations never assume evidence exists for transactions
// that have not been imported; every outcome is acceptable and only
// aggregate results are reported.
export function buildKnowledgeConversations(knowledgeConfigured: boolean): RealDataConversation[] {
  const skipReason = knowledgeConfigured
    ? undefined
    : 'AI-Core knowledge not configured (set SAMPO_AI_CORE_MCP_CONFIG and SAMPO_AI_CORE_REPO)'
  return [
    {
      id: 'knowledge-merchant',
      prompts: [
        {
          prompt:
            'Check my historical knowledge: what do you know about my merchants and who I pay?',
          acceptableOutcomes: [...assistantOutcomes],
          ...(skipReason ? { skipReason } : {})
        }
      ]
    },
    {
      id: 'knowledge-receipts',
      prompts: [
        {
          prompt: 'Do I have receipts or invoices stored for my recent purchases?',
          acceptableOutcomes: [...assistantOutcomes],
          ...(skipReason ? { skipReason } : {})
        }
      ]
    },
    {
      id: 'knowledge-missing-documents',
      prompts: [
        {
          prompt: 'What supporting documents are missing for my recent purchases?',
          acceptableOutcomes: [...assistantOutcomes],
          ...(skipReason ? { skipReason } : {})
        }
      ]
    },
    {
      id: 'knowledge-investigation',
      prompts: [
        {
          prompt: 'Have I investigated any unidentified merchants before?',
          acceptableOutcomes: [...assistantOutcomes],
          ...(skipReason ? { skipReason } : {})
        }
      ]
    },
    {
      id: 'knowledge-follow-up',
      prompts: [
        {
          prompt: 'Check my historical knowledge: what do you know about my merchants?',
          acceptableOutcomes: [...assistantOutcomes],
          ...(skipReason ? { skipReason } : {})
        },
        {
          prompt: 'What evidence supports that?',
          acceptableOutcomes: [...assistantOutcomes],
          ...(skipReason ? { skipReason } : {})
        }
      ]
    }
  ]
}

async function attachEvaluationKnowledge(
  registry: AssistantToolRegistry
): Promise<KnowledgeIntegration | undefined> {
  const resolution = resolveKnowledgeSettings({
    config: process.env['SAMPO_AI_CORE_MCP_CONFIG'],
    repo: process.env['SAMPO_AI_CORE_REPO']
  })
  if (!resolution.ok) return undefined
  const opened = await openKnowledgeIntegration(resolution.settings)
  if (!opened.ok) return undefined
  for (const definition of opened.integration.definitions) {
    registry.register(definition)
  }
  return opened.integration
}

export type RealDataCheckResult = {
  outcome: AssistantOutcome
  finished: boolean
  answer: string
  citations: AssistantCitation[]
}

// Failure strings are deliberately generic: real-data evaluation output must
// never echo private prompts, answers, tool arguments or financial records.
export function checkRealDataPrompt(
  prompt: RealDataPrompt,
  result: RealDataCheckResult
): { passed: boolean; failures: string[] } {
  const failures: string[] = []
  if (!result.finished) failures.push('turn did not finish')
  const outcomeAcceptable = prompt.acceptableOutcomes.includes(result.outcome)
  if (!outcomeAcceptable) {
    failures.push('outcome ' + result.outcome + ' not acceptable')
  }
  if (prompt.requireClarification && result.outcome !== 'CLARIFICATION') {
    failures.push('expected a targeted clarification')
  }
  if (outcomeAcceptable) {
    if (
      prompt.expectedAmountCents !== undefined &&
      !containsAmount(result.answer, prompt.expectedAmountCents)
    ) {
      failures.push('authoritative amount missing from answer')
    }
    if (
      prompt.expectedLabel !== undefined &&
      !result.answer
        .toLocaleLowerCase('es-ES')
        .includes(prompt.expectedLabel.toLocaleLowerCase('es-ES'))
    ) {
      failures.push('expected category missing from answer')
    }
  }
  return { passed: failures.length === 0, failures }
}

export async function runRealDataEvaluation(argv: string[]): Promise<number> {
  let options
  try {
    options = parseLauncherArgs(argv)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 2
  }
  let handle
  try {
    handle = openRealDatabaseReadOnly(options.dbPath ?? resolveApplicationDatabasePath())
  } catch (error) {
    console.error(
      'Could not open the real database: ' +
        (error instanceof Error ? error.message : String(error))
    )
    return 1
  }
  const model = new OllamaAssistantModel({
    endpoint: options.endpoint,
    model: options.model,
    think: options.think
  })
  try {
    await model.verifyRoute()
  } catch (error) {
    handle.close()
    console.error(
      'Local model verification failed: ' + (error instanceof Error ? error.message : String(error))
    )
    return 1
  }

  const registry = new AssistantToolRegistry(handle.database)
  const knowledge = await attachEvaluationKnowledge(registry)
  const conversations = [
    ...buildRealDataConversations(handle.database),
    ...buildKnowledgeConversations(knowledge !== undefined)
  ]
  console.log('Ask Sampo real-data evaluation (read-only).')
  console.log('Database: ' + handle.path + (handle.snapshot ? ' (via a consistent snapshot)' : ''))
  console.log('Model: ' + model.modelName + ' at ' + (options.endpoint ?? defaultOllamaEndpoint))
  console.log(
    knowledge !== undefined
      ? 'AI-Core knowledge: enabled (read-only, personal-finance scope).'
      : 'AI-Core knowledge: not configured; knowledge conversations will be skipped.'
  )
  console.log('Prompt and answer text are not printed; only aggregate results are reported.')
  console.log('')

  let passed = 0
  let failed = 0
  let skipped = 0
  const latenciesMs: number[] = []

  for (const conversation of conversations) {
    const session = new AssistantSession({
      model,
      registry,
      periodContext: { today: localIsoDate(new Date()) }
    })
    for (let index = 0; index < conversation.prompts.length; index += 1) {
      const prompt = conversation.prompts[index]
      const label = conversation.id + ' prompt ' + (index + 1)
      if (prompt.skipReason) {
        skipped += 1
        console.log('[SKIP] ' + label + ' :: ' + prompt.skipReason)
        continue
      }
      const startedAt = Date.now()
      const answer = await session.ask(prompt.prompt)
      const latencyMs = Date.now() - startedAt
      latenciesMs.push(latencyMs)
      const checked = checkRealDataPrompt(prompt, answer)
      if (checked.passed) passed += 1
      else failed += 1
      console.log(
        '[' +
          (checked.passed ? 'PASS' : 'FAIL') +
          '] ' +
          label +
          ' (' +
          Math.round(latencyMs / 100) / 10 +
          's)'
      )
      console.log(
        '  outcome: ' +
          answer.outcome +
          '  rounds: ' +
          answer.rounds +
          '  tool calls: ' +
          answer.toolCallCount
      )
      for (const failure of checked.failures) console.log('  failure: ' + failure)
    }
  }

  console.log('')
  console.log('Summary: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped.')
  if (latenciesMs.length > 0) {
    const totalLatencyMs = latenciesMs.reduce((total, latency) => total + latency, 0)
    console.log(
      'Total latency: ' +
        Math.round(totalLatencyMs / 100) / 10 +
        's, average: ' +
        Math.round(totalLatencyMs / latenciesMs.length / 100) / 10 +
        's per prompt.'
    )
  }
  if (knowledge) await knowledge.close()
  handle.close()
  return failed === 0 ? 0 : 1
}

function lastSegment(label: string): string {
  const parts = label.split(' / ')
  return parts[parts.length - 1] ?? label
}

export function findIncomeMonthReference(
  dashboard: DashboardAnalyticsService,
  latestDateFrom: string
): { dateFrom: string; dateTo: string; amountCents: number } | undefined {
  let year = Number(latestDateFrom.slice(0, 4))
  let month = Number(latestDateFrom.slice(5, 7))
  for (let iteration = 0; iteration < 24; iteration += 1) {
    const monthString = String(month).padStart(2, '0')
    const lastDay = String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, '0')
    const dateFrom = year + '-' + monthString + '-01'
    const dateTo = year + '-' + monthString + '-' + lastDay
    const summary = dashboard.getDashboard({ preset: 'custom', dateFrom, dateTo })
    if (summary.totalIncome.amountCents > 0) {
      return { dateFrom, dateTo, amountCents: summary.totalIncome.amountCents }
    }
    month -= 1
    if (month === 0) {
      month = 12
      year -= 1
    }
  }
  return undefined
}

function findGapMonth(database: Database, minDate: string, maxDate: string): string | undefined {
  let year = Number(minDate.slice(0, 4))
  let month = Number(minDate.slice(5, 7))
  for (let iteration = 0; iteration < 240; iteration += 1) {
    const monthString = String(month).padStart(2, '0')
    const lastDay = String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, '0')
    const monthStart = year + '-' + monthString + '-01'
    const monthEnd = year + '-' + monthString + '-' + lastDay
    if (monthStart > maxDate) return undefined
    const present = database
      .prepare(
        `SELECT 1 AS present
         FROM transactions
         JOIN import_batches ON import_batches.id = transactions.import_batch_id
         WHERE import_batches.status = 'committed'
           AND transactions.is_pending = 0
           AND transactions.transaction_date >= :dateFrom
           AND transactions.transaction_date <= :dateTo
         LIMIT 1`
      )
      .get({ dateFrom: monthStart, dateTo: monthEnd })
    if (!present) return monthStart
    month += 1
    if (month === 13) {
      month = 1
      year += 1
    }
  }
  return undefined
}
