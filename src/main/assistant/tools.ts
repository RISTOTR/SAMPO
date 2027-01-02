import type { Database } from 'better-sqlite3'
import { z } from 'zod'
import {
  DashboardAnalyticsService,
  spendExpression
} from '../dashboard/dashboard-analytics-service'
import { TransactionRepository } from '../storage/transactions'
import { TransactionLinkRepository } from '../storage/transaction-links'
import {
  CategoryRepository,
  MerchantAliasRepository,
  MerchantRepository,
  TransactionClassificationRepository
} from '../storage/categorisation'
import { RecurringDetectionService } from '../recurring/recurring-service'
import { normaliseMatchText } from '../categorisation/normalisation'
import {
  assistantPeriodPresets,
  assertOrderedRange,
  localIsoDate,
  type AssistantPeriodPreset,
  type PeriodReferenceInput
} from './periods'
import { isoDateSchema, transactionTypes } from '../domain/schemas'
import type { Category, MerchantAlias } from '../domain/schemas'
import { EntityNotFoundError } from '../domain/errors'
import type { ModelToolSpec } from './model'

export type AssistantToolResult =
  | { status: 'ok'; data: unknown; empty?: boolean }
  | { status: 'error'; code: string; message: string }

export type AssistantToolDefinition = {
  name: string
  description: string
  parameters: Record<string, unknown>
  inputSchema: z.ZodType
  // Synchronous for the deterministic financial tools; the AI-Core knowledge
  // boundary returns a promise because it calls the local MCP service.
  execute: (args: unknown) => AssistantToolResult | Promise<AssistantToolResult>
}

const periodPresetSchema = z.strictObject({
  preset: z.enum(assistantPeriodPresets)
})

const explicitPeriodSchema = z.strictObject({
  dateFrom: isoDateSchema,
  dateTo: isoDateSchema
})

// Local models sometimes encode a nested period object as a JSON string or
// send a bare preset name. Normalize those forms deterministically at the
// boundary so the strict schema still validates the canonical shape.
function normalizePeriodReference(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if ((assistantPeriodPresets as readonly string[]).includes(trimmed)) {
    return { preset: trimmed }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed
    }
  } catch {
    // Not JSON; keep the original value so the schema reports the error.
  }
  return value
}

const periodReferenceSchema = z.preprocess(
  normalizePeriodReference,
  z.union([periodPresetSchema, explicitPeriodSchema])
)

const periodReferenceJsonSchema = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['preset'],
      properties: {
        preset: { type: 'string', enum: [...assistantPeriodPresets] }
      }
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['dateFrom', 'dateTo'],
      properties: {
        dateFrom: { type: 'string', description: 'ISO date YYYY-MM-DD' },
        dateTo: { type: 'string', description: 'ISO date YYYY-MM-DD' }
      }
    }
  ]
}

export class AssistantToolRegistry {
  private readonly database: Database
  private readonly dashboard: DashboardAnalyticsService
  private readonly transactions: TransactionRepository
  private readonly transactionLinks: TransactionLinkRepository
  private readonly classifications: TransactionClassificationRepository
  private readonly merchants: MerchantRepository
  private readonly merchantAliases: MerchantAliasRepository
  private readonly categories: CategoryRepository
  private readonly recurring: RecurringDetectionService
  private readonly definitions: AssistantToolDefinition[]

  constructor(database: Database) {
    this.database = database
    this.dashboard = new DashboardAnalyticsService(database)
    this.transactions = new TransactionRepository(database)
    this.transactionLinks = new TransactionLinkRepository(database)
    this.classifications = new TransactionClassificationRepository(database)
    this.merchants = new MerchantRepository(database)
    this.merchantAliases = new MerchantAliasRepository(database)
    this.categories = new CategoryRepository(database)
    this.recurring = new RecurringDetectionService(database)
    this.definitions = [
      this.summarizeFinancesDefinition(),
      this.comparePeriodsDefinition(),
      this.queryTransactionsDefinition(),
      this.getTransactionDetailDefinition(),
      this.resolveMerchantDefinition(),
      this.listRecurringSeriesDefinition(),
      this.getRecurringSeriesDefinition(),
      this.rankTransactionsDefinition(),
      this.analyzeRecurringExpensesDefinition()
    ]
  }

  list(): AssistantToolDefinition[] {
    return this.definitions
  }

  specs(): ModelToolSpec[] {
    return this.definitions.map((definition) => ({
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters
    }))
  }

  register(definition: AssistantToolDefinition): void {
    if (this.definitions.some((candidate) => candidate.name === definition.name)) {
      throw new Error('Duplicate tool: ' + definition.name)
    }
    this.definitions.push(definition)
  }

  execute(name: string, args: unknown): AssistantToolResult | Promise<AssistantToolResult> {
    const definition = this.definitions.find((candidate) => candidate.name === name)
    if (!definition) {
      return {
        status: 'error',
        code: 'UNKNOWN_TOOL',
        message:
          'Unknown tool: ' +
          name +
          '. Available tools: ' +
          this.definitions.map((d) => d.name).join(', ')
      }
    }
    const parsed = definition.inputSchema.safeParse(args)
    if (!parsed.success) {
      return {
        status: 'error',
        code: 'INVALID_TOOL_ARGUMENTS',
        message: parsed.error.issues
          .map((issue) => issue.path.join('.') + ': ' + issue.message)
          .join('; ')
      }
    }
    try {
      return definition.execute(parsed.data)
    } catch (error) {
      if (error instanceof EntityNotFoundError) {
        return { status: 'error', code: 'NOT_FOUND', message: error.message }
      }
      const message = error instanceof Error ? error.message : String(error)
      return { status: 'error', code: 'TOOL_EXECUTION_FAILED', message }
    }
  }

  private summarizeFinancesDefinition(): AssistantToolDefinition {
    return {
      name: 'summarize_finances',
      description:
        'Deterministic spending, income, net cash flow, recurring spend, top categories and data quality for one period. All amounts are signed integer cents. The period is a preset or an explicit ISO date range.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          period: {
            ...periodReferenceJsonSchema,
            description: 'Period preset or explicit ISO range. Defaults to latest_month.'
          }
        }
      },
      inputSchema: z.strictObject({ period: periodReferenceSchema.optional() }),
      execute: (args) => {
        const input = args as { period?: PeriodReferenceInput }
        const reference = input.period ?? { preset: 'latest_month' }
        const query = toDashboardQuery(reference)
        const dashboard = this.dashboard.getDashboard(query)
        const limitations = [
          'Own-account transfer detection is incomplete; unrecognised own transfers can affect spending and income totals.'
        ]
        if (dashboard.dataQuality.unreconciledSettlementCount > 0) {
          limitations.push(
            String(dashboard.dataQuality.unreconciledSettlementCount) +
              ' card settlements are not reconciled yet and remain included in spending.'
          )
        }
        if (!dashboard.hasData) {
          limitations.push('No committed, non-pending transactions in this period.')
        }
        return {
          status: 'ok',
          empty: !dashboard.hasData,
          data: {
            period: {
              dateFrom: dashboard.period.dateFrom,
              dateTo: dashboard.period.dateTo,
              label: dashboard.period.label
            },
            spendingCents: dashboard.totalSpending.amountCents,
            incomeCents: dashboard.totalIncome.amountCents,
            netCashFlowCents: dashboard.netCashFlow.amountCents,
            recurringSpendCents: dashboard.recurringSpending.amountCents,
            transactionCount: dashboard.transactionCount,
            topCategories: dashboard.categories.slice(0, 8).map((category) => ({
              label: category.label,
              amountCents: category.amountCents,
              percentOfSpending: category.percentOfSpending
            })),
            dataQuality: dashboard.dataQuality,
            coverage:
              dashboard.period.dateFrom && dashboard.period.dateTo
                ? periodCoverage(this.database, dashboard.period.dateFrom, dashboard.period.dateTo)
                : null,
            limitations
          }
        }
      }
    }
  }

  private comparePeriodsDefinition(): AssistantToolDefinition {
    return {
      name: 'compare_periods',
      description:
        'Deterministic comparison of two periods. Returns both period totals and per-group differences in signed integer cents, largest absolute change first. groupBy selects category or merchant grouping.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['periodA', 'periodB', 'groupBy'],
        properties: {
          periodA: { ...periodReferenceJsonSchema, description: 'First period.' },
          periodB: { ...periodReferenceJsonSchema, description: 'Second period.' },
          groupBy: { type: 'string', enum: ['category', 'merchant'] }
        }
      },
      inputSchema: z.strictObject({
        periodA: periodReferenceSchema,
        periodB: periodReferenceSchema,
        groupBy: z.enum(['category', 'merchant'])
      }),
      execute: (args) => {
        const input = args as {
          periodA: PeriodReferenceInput
          periodB: PeriodReferenceInput
          groupBy: 'category' | 'merchant'
        }
        const resolvedA = this.dashboard.resolvePeriodReference(toDashboardQuery(input.periodA))
        const resolvedB = this.dashboard.resolvePeriodReference(toDashboardQuery(input.periodB))
        if (!resolvedA.dateFrom || !resolvedA.dateTo || !resolvedB.dateFrom || !resolvedB.dateTo) {
          return {
            status: 'error',
            code: 'PERIOD_UNRESOLVED',
            message: 'A compared period could not be resolved; there may be no imported data.'
          }
        }
        const comparison = this.dashboard.comparePeriods({
          dateFromA: resolvedA.dateFrom,
          dateToA: resolvedA.dateTo,
          dateFromB: resolvedB.dateFrom,
          dateToB: resolvedB.dateTo,
          groupBy: input.groupBy
        })
        return {
          status: 'ok',
          data: {
            ...comparison,
            coverageA: periodCoverage(this.database, resolvedA.dateFrom, resolvedA.dateTo),
            coverageB: periodCoverage(this.database, resolvedB.dateFrom, resolvedB.dateTo),
            note: 'Amounts are signed integer cents; differenceCents is periodB minus periodA. Check the coverage fields before treating a period as a complete spending month.'
          }
        }
      }
    }
  }

  private queryTransactionsDefinition(): AssistantToolDefinition {
    return {
      name: 'query_transactions',
      description:
        'Search committed transactions with optional filters. Returns compact rows with signed integer-cent amounts. An empty result warrants at most one retry with fewer terms or a broader filter.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          search: {
            type: 'string',
            description: 'Search term matched against transaction descriptions.'
          },
          dateFrom: { type: 'string', description: 'ISO date YYYY-MM-DD.' },
          dateTo: { type: 'string', description: 'ISO date YYYY-MM-DD.' },
          transactionType: { type: 'string', enum: [...transactionTypes] },
          merchantId: { type: 'string', description: 'UUID of a confirmed merchant.' },
          categoryId: { type: 'string', description: 'UUID of a confirmed category.' },
          limit: { type: 'number', description: 'Maximum rows, 1-50. Defaults to 20.' }
        }
      },
      inputSchema: z.strictObject({
        search: z.string().trim().min(1).max(100).optional(),
        dateFrom: isoDateSchema.optional(),
        dateTo: isoDateSchema.optional(),
        transactionType: z.enum(transactionTypes).optional(),
        merchantId: z.string().uuid().optional(),
        categoryId: z.string().uuid().optional(),
        limit: z.number().int().min(1).max(50).default(20)
      }),
      execute: (args) => {
        const input = args as {
          search?: string
          dateFrom?: string
          dateTo?: string
          transactionType?: string
          merchantId?: string
          categoryId?: string
          limit: number
        }
        if (input.dateFrom && input.dateTo) {
          assertOrderedRange(input.dateFrom, input.dateTo)
        }
        const page = this.transactions.listPage({
          search: input.search,
          dateFrom: input.dateFrom,
          dateTo: input.dateTo,
          transactionType: input.transactionType as never,
          merchantId: input.merchantId,
          categoryId: input.categoryId,
          sortBy: 'transactionDate',
          sortDirection: 'desc',
          limit: input.limit,
          offset: 0
        })
        const classifications = this.classifications.listForTransactions(
          page.items.map((transaction) => transaction.id)
        )
        const items = page.items.map((transaction) => {
          const classification = classifications.get(transaction.id)
          return {
            id: transaction.id,
            transactionDate: transaction.transactionDate,
            originalDescription: transaction.originalDescription,
            amountCents: transaction.amountCents,
            transactionType: transaction.transactionType,
            isPending: transaction.isPending,
            merchantName: classification?.merchantId
              ? this.merchantNameOrNull(classification.merchantId)
              : undefined,
            categoryName: classification?.categoryId
              ? this.categoryPathLabel(classification.categoryId)
              : undefined
          }
        })
        return {
          status: 'ok',
          empty: page.total === 0,
          data: {
            total: page.total,
            returned: items.length,
            items,
            note: 'Amounts are signed integer cents. These rows are a list, not a spending total: never total them yourself, use summarize_finances or compare_periods for totals. Refunds reduce spending; own transfers and reconciled card settlements are excluded from dashboard spending.'
          }
        }
      }
    }
  }

  private getTransactionDetailDefinition(): AssistantToolDefinition {
    return {
      name: 'get_transaction_detail',
      description:
        'Full detail for one transaction: amount, dates, description, links, classification and confirmed recurring summary. Use a transaction id returned by query_transactions.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['transactionId'],
        properties: {
          transactionId: { type: 'string', description: 'UUID of the transaction.' }
        }
      },
      inputSchema: z.strictObject({ transactionId: z.string().uuid() }),
      execute: (args) => {
        const input = args as { transactionId: string }
        const transaction = this.transactions.findById(input.transactionId)
        const links = this.transactionLinks.listForTransaction(transaction.id)
        const classification = this.classifications.findByTransactionId(transaction.id)
        const recurringSummaries = this.recurring.findConfirmedSummariesForTransactions([
          transaction.id
        ])
        const recurringSummary = recurringSummaries.get(transaction.id)
        return {
          status: 'ok',
          data: {
            transaction: {
              id: transaction.id,
              transactionDate: transaction.transactionDate,
              valueDate: transaction.valueDate,
              originalDescription: transaction.originalDescription,
              reference: transaction.reference,
              amountCents: transaction.amountCents,
              currency: transaction.currency,
              transactionType: transaction.transactionType,
              isPending: transaction.isPending,
              excludedFromSpending: transaction.excludedFromSpending,
              reviewStatus: transaction.reviewStatus
            },
            links: links.map((link) => ({
              id: link.id,
              kind: link.kind,
              direction: link.fromTransactionId === transaction.id ? 'outgoing' : 'incoming',
              counterparty: this.transactionSummaryOrNull(
                link.fromTransactionId === transaction.id
                  ? link.toTransactionId
                  : link.fromTransactionId
              )
            })),
            classification: classification
              ? {
                  merchantName: classification.merchantId
                    ? this.merchantNameOrNull(classification.merchantId)
                    : undefined,
                  categoryName: classification.categoryId
                    ? this.categoryPathLabel(classification.categoryId)
                    : undefined,
                  usageType: classification.usageType,
                  costBehaviour: classification.costBehaviour,
                  necessity: classification.necessity,
                  classificationSource: classification.classificationSource,
                  classificationStatus: classification.classificationStatus
                }
              : undefined,
            confirmedRecurring: recurringSummary
              ? {
                  seriesId: recurringSummary.seriesId,
                  displayName: recurringSummary.displayName,
                  recurrenceType: recurringSummary.recurrenceType,
                  cadence: recurringSummary.cadence
                }
              : undefined,
            note: 'Amount is signed integer cents. Links show reconciliation or relation to other transactions.'
          }
        }
      }
    }
  }

  private resolveMerchantDefinition(): AssistantToolDefinition {
    return {
      name: 'resolve_merchant',
      description:
        'Resolve a merchant name or raw description fragment to a confirmed merchant using exact names and active alias rules. Returns matched, ambiguous or unresolved status.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
          name: {
            type: 'string',
            description: 'Merchant name or description fragment, up to 120 characters.'
          }
        }
      },
      inputSchema: z.strictObject({
        name: z.string().trim().min(1).max(120)
      }),
      execute: (args) => {
        const input = args as { name: string }
        const exact = this.merchants
          .list()
          .filter(
            (merchant) =>
              merchant.name.trim().toLocaleLowerCase('es-ES') ===
              input.name.trim().toLocaleLowerCase('es-ES')
          )
        if (exact.length === 1) {
          return {
            status: 'ok',
            data: {
              query: input.name,
              status: 'matched',
              matches: [
                {
                  merchantId: exact[0].id,
                  merchantName: exact[0].name,
                  basis: 'exact_name'
                }
              ],
              note: 'Matched by confirmed merchant name.'
            }
          }
        }
        const text = normaliseMatchText(input.name)
        const matches = this.merchantAliases
          .listActive()
          .filter((alias) => matchesAliasText(alias.matchKind, alias.normalisedPattern, text))
          .map((alias) => ({ alias, rank: aliasRankOf(alias) }))
          .sort((left, right) => right.rank - left.rank)
        const bestRank = matches[0]?.rank
        const best = matches.filter((match) => match.rank === bestRank)
        const merchantIds = new Set(best.map((match) => match.alias.merchantId))
        const data: {
          query: string
          status: string
          matches: {
            merchantId: string
            merchantName: string | undefined
            basis: string
            pattern: string
          }[]
          note?: string
        } = {
          query: input.name,
          status:
            matches.length === 0 ? 'unresolved' : merchantIds.size > 1 ? 'ambiguous' : 'matched',
          matches: best.map((match) => ({
            merchantId: match.alias.merchantId,
            merchantName: this.merchantNameOrNull(match.alias.merchantId),
            basis: match.alias.matchKind,
            pattern: match.alias.pattern
          }))
        }
        if (matches.length === 0) {
          data.note = 'No merchant or active alias matched this text.'
        }
        if (merchantIds.size > 1) {
          data.note =
            'Several merchants match with equal priority; ask the user which one is meant.'
        }
        return { status: 'ok', data }
      }
    }
  }

  private listRecurringSeriesDefinition(): AssistantToolDefinition {
    return {
      name: 'list_recurring_series',
      description:
        'List detected recurring series (subscriptions, recurring bills, recurring payments) with status, cadence and typical amounts in signed integer cents.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', enum: ['candidate', 'confirmed', 'rejected'] },
          recurrenceType: {
            type: 'string',
            enum: ['subscription', 'recurring_bill', 'recurring_payment']
          }
        }
      },
      inputSchema: z.strictObject({
        status: z.enum(['candidate', 'confirmed', 'rejected']).optional(),
        recurrenceType: z.enum(['subscription', 'recurring_bill', 'recurring_payment']).optional()
      }),
      execute: (args) => {
        const input = args as {
          status?: 'candidate' | 'confirmed' | 'rejected'
          recurrenceType?: 'subscription' | 'recurring_bill' | 'recurring_payment'
        }
        const series = this.recurring
          .list()
          .filter((candidate) => !input.status || candidate.status === input.status)
          .filter(
            (candidate) =>
              !input.recurrenceType || candidate.recurrenceType === input.recurrenceType
          )
          .slice(0, 30)
          .map((candidate) => ({
            seriesId: candidate.id,
            seriesKey: candidate.seriesKey,
            displayName: candidate.canonicalDescription,
            recurrenceType: candidate.recurrenceType,
            cadence: candidate.cadence,
            status: candidate.status,
            merchantName: candidate.merchantName,
            typicalAmountCents: candidate.typicalAmountCents,
            minAmountCents: candidate.minAmountCents,
            maxAmountCents: candidate.maxAmountCents,
            occurrenceCount: candidate.occurrenceCount,
            confidence: candidate.confidence,
            firstSeen: candidate.firstSeen,
            lastSeen: candidate.lastSeen
          }))
        return {
          status: 'ok',
          data: {
            series,
            note: 'Amounts are signed integer cents. Only confirmed series contribute to the dashboard recurring spend total.'
          }
        }
      }
    }
  }

  private getRecurringSeriesDefinition(): AssistantToolDefinition {
    return {
      name: 'get_recurring_series',
      description:
        'Detail for one recurring series including its individual occurrences with dates and signed integer-cent amounts.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['seriesId'],
        properties: {
          seriesId: { type: 'string', description: 'UUID of the recurring series.' }
        }
      },
      inputSchema: z.strictObject({ seriesId: z.string().uuid() }),
      execute: (args) => {
        const input = args as { seriesId: string }
        const series = this.recurring.get(input.seriesId)
        return {
          status: 'ok',
          data: {
            seriesId: series.id,
            seriesKey: series.seriesKey,
            displayName: series.canonicalDescription,
            recurrenceType: series.recurrenceType,
            cadence: series.cadence,
            status: series.status,
            merchantName: series.merchantName,
            typicalAmountCents: series.typicalAmountCents,
            minAmountCents: series.minAmountCents,
            maxAmountCents: series.maxAmountCents,
            occurrenceCount: series.occurrenceCount,
            confidence: series.confidence,
            firstSeen: series.firstSeen,
            lastSeen: series.lastSeen,
            occurrences: series.occurrences.map((occurrence) => ({
              transactionId: occurrence.transactionId,
              transactionDate: occurrence.transactionDate,
              description: occurrence.description,
              amountCents: occurrence.amountCents,
              currency: occurrence.currency
            })),
            note: 'Amounts are signed integer cents.'
          }
        }
      }
    }
  }

  private rankTransactionsDefinition(): AssistantToolDefinition {
    return {
      name: 'rank_transactions',
      description:
        'Deterministic top-N ranking of transactions by spending impact within one period, ordered over the full committed set by the database. Refunds reduce spending; own-account transfers, income and reconciled card settlements are excluded. Never rank or reorder transactions by amount yourself.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          period: {
            ...periodReferenceJsonSchema,
            description: 'Period preset or explicit ISO range. Defaults to latest_month.'
          },
          limit: {
            type: 'number',
            description: 'Number of ranked transactions, 1-25. Defaults to 10.'
          }
        }
      },
      inputSchema: z.strictObject({
        period: periodReferenceSchema.optional(),
        limit: z.number().int().min(1).max(25).default(10)
      }),
      execute: (args) => {
        const input = args as { period?: PeriodReferenceInput; limit: number }
        const reference = input.period ?? { preset: 'latest_month' }
        const resolved = this.dashboard.resolvePeriodReference(toDashboardQuery(reference))
        if (!resolved.dateFrom || !resolved.dateTo) {
          return {
            status: 'error',
            code: 'PERIOD_UNRESOLVED',
            message: 'The ranking period could not be resolved; there may be no imported data.'
          }
        }
        const rows = this.database
          .prepare(
            `SELECT transactions.id AS id,
                    transactions.transaction_date AS transactionDate,
                    transactions.original_description AS originalDescription,
                    transactions.amount_cents AS amountCents,
                    transactions.transaction_type AS transactionType,
                    (${spendExpression}) AS spendingCents,
                    merchants.name AS merchantName,
                    categories.name AS categoryName,
                    parentCategories.name AS parentCategoryName
             FROM transactions transactions
             JOIN import_batches batches ON batches.id = transactions.import_batch_id
             LEFT JOIN transaction_classifications classification
               ON classification.transaction_id = transactions.id
             LEFT JOIN merchants ON merchants.id = classification.merchant_id
             LEFT JOIN categories ON categories.id = classification.category_id
             LEFT JOIN categories parentCategories ON parentCategories.id = categories.parent_id
             WHERE batches.status = 'committed'
               AND transactions.is_pending = 0
               AND transactions.transaction_date >= @dateFrom
               AND transactions.transaction_date <= @dateTo
               AND (${spendExpression}) != 0
             ORDER BY spendingCents DESC, transactions.transaction_date ASC, transactions.id ASC
             LIMIT @limit`
          )
          .all({ dateFrom: resolved.dateFrom, dateTo: resolved.dateTo, limit: input.limit }) as {
          id: string
          transactionDate: string
          originalDescription: string
          amountCents: number
          transactionType: string
          spendingCents: number
          merchantName: string | null
          categoryName: string | null
          parentCategoryName: string | null
        }[]
        const total = this.database
          .prepare(
            `SELECT COUNT(*) AS count
             FROM transactions transactions
             JOIN import_batches batches ON batches.id = transactions.import_batch_id
             WHERE batches.status = 'committed'
               AND transactions.is_pending = 0
               AND transactions.transaction_date >= @dateFrom
               AND transactions.transaction_date <= @dateTo
               AND (${spendExpression}) != 0`
          )
          .get({ dateFrom: resolved.dateFrom, dateTo: resolved.dateTo }) as { count: number }
        const items = rows.map((row, index) => ({
          rank: index + 1,
          id: row.id,
          transactionDate: row.transactionDate,
          originalDescription: row.originalDescription,
          amountCents: row.amountCents,
          transactionType: row.transactionType,
          spendingCents: row.spendingCents,
          merchantName: row.merchantName ?? undefined,
          categoryName: row.parentCategoryName
            ? row.categoryName
              ? row.parentCategoryName + ' / ' + row.categoryName
              : row.parentCategoryName
            : (row.categoryName ?? undefined)
        }))
        return {
          status: 'ok',
          empty: items.length === 0,
          data: {
            period: {
              dateFrom: resolved.dateFrom,
              dateTo: resolved.dateTo,
              label: resolved.label
            },
            rankedTotal: total.count,
            items,
            coverage: periodCoverage(this.database, resolved.dateFrom, resolved.dateTo),
            note: 'This is the complete authoritative ranking over the full committed set, not a sample. spendingCents is the dashboard spending impact of each transaction (positive for spending, negative for refunds); amountCents is the stored signed amount. Never re-rank or total these rows yourself.'
          }
        }
      }
    }
  }

  private analyzeRecurringExpensesDefinition(): AssistantToolDefinition {
    return {
      name: 'analyze_recurring_expenses',
      description:
        'Deterministic analysis of confirmed recurring series: active versus historical status, annualized estimate, actual historical spend, amount variability and potential duplicate series that may represent the same obligation. Duplicates are never counted as independent expenses and series are never merged automatically.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          seriesId: {
            type: 'string',
            description: 'Optional UUID of one series; omit to analyze all confirmed series.'
          }
        }
      },
      inputSchema: z.strictObject({ seriesId: z.string().uuid().optional() }),
      execute: (args) => {
        const input = args as { seriesId?: string }
        const confirmed = this.recurring.list().filter((series) => series.status === 'confirmed')
        const targets = input.seriesId
          ? confirmed.filter((series) => series.id === input.seriesId)
          : confirmed
        if (input.seriesId && targets.length === 0) {
          const candidate = this.recurring.list().find((series) => series.id === input.seriesId)
          if (!candidate) {
            return {
              status: 'error',
              code: 'NOT_FOUND',
              message: 'Recurring series ' + input.seriesId + ' was not found.'
            }
          }
          return {
            status: 'error',
            code: 'NOT_CONFIRMED',
            message:
              'Recurring series ' +
              candidate.canonicalDescription +
              ' is not confirmed; only confirmed series are analyzed.'
          }
        }
        const today = localIsoDate(new Date())
        const occurrencesPerYear: Record<string, number | null> = {
          monthly: 12,
          quarterly: 4,
          yearly: 1,
          irregular: null
        }
        const duplicatesBySeries = new Map<
          string,
          {
            seriesId: string
            displayName: string
            basis: string
            amountRangeCents: { minCents: number; maxCents: number }
            amountsOverlap: boolean
          }[]
        >()
        for (const left of confirmed) {
          for (const right of confirmed) {
            if (left.id === right.id || left.cadence !== right.cadence) continue
            const leftName = normaliseMatchText(left.canonicalDescription)
            const rightName = normaliseMatchText(right.canonicalDescription)
            const basis =
              leftName === rightName
                ? 'same_normalized_name'
                : leftName.includes(rightName) || rightName.includes(leftName)
                  ? 'name_containment'
                  : undefined
            if (!basis) continue
            const amountsOverlap =
              left.minAmountCents <= right.maxAmountCents &&
              right.minAmountCents <= left.maxAmountCents
            const existing = duplicatesBySeries.get(left.id) ?? []
            existing.push({
              seriesId: right.id,
              displayName: right.canonicalDescription,
              basis,
              amountRangeCents: { minCents: right.minAmountCents, maxCents: right.maxAmountCents },
              amountsOverlap
            })
            duplicatesBySeries.set(left.id, existing)
          }
        }
        const series = targets.map((target) => {
          const detail = this.recurring.get(target.id)
          const actualHistoricalSpendCents = detail.occurrences.reduce(
            (sum, occurrence) => sum + occurrence.amountCents,
            0
          )
          const perYear = occurrencesPerYear[target.cadence] ?? null
          const lastSeenDays = daysBetweenIso(target.lastSeen, today)
          return {
            seriesId: target.id,
            displayName: target.canonicalDescription,
            recurrenceType: target.recurrenceType,
            cadence: target.cadence,
            status: target.status,
            activity: lastSeenDays !== undefined && lastSeenDays <= 45 ? 'active' : 'historical',
            firstSeen: target.firstSeen,
            lastSeen: target.lastSeen,
            occurrenceCount: target.occurrenceCount,
            typicalAmountCents: target.typicalAmountCents,
            minAmountCents: target.minAmountCents,
            maxAmountCents: target.maxAmountCents,
            variableAmounts: target.amountVariabilityBasisPoints >= 500,
            annualizedEstimateCents:
              perYear === null ? null : -(target.typicalAmountCents * perYear),
            annualizationBasis:
              perYear === null
                ? 'irregular cadence: annualization unknown'
                : 'typical amount repeated ' + String(perYear) + ' times per year',
            actualHistoricalSpendCents,
            potentialDuplicates: duplicatesBySeries.get(target.id) ?? []
          }
        })
        return {
          status: 'ok',
          empty: series.length === 0,
          data: {
            asOfDate: today,
            series,
            limitations: [
              'Active versus historical status is based on the last seen date: a series last seen within 45 days of today is active.',
              'Annualized estimates assume the typical amount repeats at the cadence; irregular cadences cannot be annualized.',
              'Actual historical spend is the deterministic sum of recorded occurrences, not a projection.',
              'Duplicate detection is heuristic. Series that may be the same obligation under different names must be confirmed by the owner before being counted as independent expenses.',
              'amountsOverlap compares the recorded amount ranges of the two series; non-overlapping ranges may indicate one subscription whose price changed over time rather than two separate subscriptions.',
              'Recurring series are never merged automatically.'
            ]
          }
        }
      }
    }
  }

  private merchantNameOrNull(merchantId: string): string | undefined {
    try {
      return this.merchants.findById(merchantId).name
    } catch {
      return undefined
    }
  }

  private categoryPathLabel(categoryId: string): string | undefined {
    try {
      const parts: string[] = []
      let current: Category | undefined = this.categories.findById(categoryId)
      let guard = 0
      while (current && guard < 5) {
        parts.unshift(current.name)
        if (!current.parentId) break
        current = this.categories.findById(current.parentId)
        guard += 1
      }
      return parts.length > 0 ? parts.join(' / ') : undefined
    } catch {
      return undefined
    }
  }

  private transactionSummaryOrNull(transactionId: string):
    | {
        id: string
        transactionDate: string
        originalDescription: string
        amountCents: number
      }
    | undefined {
    try {
      const transaction = this.transactions.findById(transactionId)
      return {
        id: transaction.id,
        transactionDate: transaction.transactionDate,
        originalDescription: transaction.originalDescription,
        amountCents: transaction.amountCents
      }
    } catch {
      return undefined
    }
  }
}

function toDashboardQuery(reference: PeriodReferenceInput): {
  preset: AssistantPeriodPreset | 'custom'
  dateFrom?: string
  dateTo?: string
} {
  if ('preset' in reference) return { preset: reference.preset }
  assertOrderedRange(reference.dateFrom, reference.dateTo)
  return { preset: 'custom', dateFrom: reference.dateFrom, dateTo: reference.dateTo }
}

function matchesAliasText(
  kind: MerchantAlias['matchKind'],
  pattern: string,
  text: string
): boolean {
  if (kind === 'exact') return text === pattern
  if (kind === 'starts_with') return text.startsWith(pattern)
  return text.includes(pattern)
}

function aliasRankOf(alias: MerchantAlias): number {
  const kindRank =
    alias.matchKind === 'exact' ? 3000 : alias.matchKind === 'starts_with' ? 2000 : 1000
  return kindRank + alias.priority
}

type PeriodCoverage = {
  isFullCalendarMonth: boolean
  includesToday: boolean
  dataThroughDate: string | null
  notes: string[]
}

function monthEndOf(isoDate: string): string {
  const year = Number(isoDate.slice(0, 4))
  const month = Number(isoDate.slice(5, 7))
  const lastDay = String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, '0')
  return isoDate.slice(0, 8) + lastDay
}

function periodCoverage(database: Database, dateFrom: string, dateTo: string): PeriodCoverage {
  const today = localIsoDate(new Date())
  const isFullCalendarMonth =
    dateFrom === dateFrom.slice(0, 8) + '01' && dateTo === monthEndOf(dateFrom)
  const includesToday = dateFrom <= today && today <= dateTo
  const row = database
    .prepare(
      `SELECT max(transactions.transaction_date) AS dataThroughDate
       FROM transactions transactions
       JOIN import_batches batches ON batches.id = transactions.import_batch_id
       WHERE batches.status = 'committed'
         AND transactions.is_pending = 0
         AND transactions.transaction_date >= @dateFrom
         AND transactions.transaction_date <= @dateTo`
    )
    .get({ dateFrom, dateTo }) as { dataThroughDate: string | null } | undefined
  const dataThroughDate = row?.dataThroughDate ?? null
  const notes: string[] = []
  if (!isFullCalendarMonth) {
    notes.push('The period is not a full calendar month.')
  }
  if (includesToday) {
    notes.push(
      'The period includes today and has not ended yet; do not treat it as a complete spending month.'
    )
  }
  if (dataThroughDate && dataThroughDate < dateTo) {
    notes.push(
      'Imported data ends on ' + dataThroughDate + '; recent transactions may not be imported yet.'
    )
  }
  return { isFullCalendarMonth, includesToday, dataThroughDate, notes }
}

function daysBetweenIso(from: string, to: string): number | undefined {
  const fromTime = Date.parse(from + 'T00:00:00.000Z')
  const toTime = Date.parse(to + 'T00:00:00.000Z')
  if (Number.isNaN(fromTime) || Number.isNaN(toTime)) return undefined
  return Math.round((toTime - fromTime) / 86_400_000)
}
