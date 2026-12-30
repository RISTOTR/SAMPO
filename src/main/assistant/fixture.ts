import DatabaseConstructor, { type Database } from 'better-sqlite3'
import { runMigrations } from '../storage/migrations'
import { AccountRepository } from '../storage/accounts'
import { ImportService } from '../services/import-service'
import {
  CategoryRepository,
  MerchantRepository,
  TransactionClassificationRepository
} from '../storage/categorisation'
import { TransactionLinkRepository } from '../storage/transaction-links'
import { RecurringDetectionService } from '../recurring/recurring-service'
import type { NewTransaction } from '../domain/schemas'

const statementFileHash = 'd'.repeat(64)
const visaFileHash = 'e'.repeat(64)

export const GROCERIES_CATEGORY_ID = '11111111-1111-4111-8111-000000000006'
export const ENTERTAINMENT_CATEGORY_ID = '11111111-1111-4111-8111-000000000015'
export const UTILITIES_CATEGORY_ID = '11111111-1111-4111-8111-000000000003'
export const INCOME_CATEGORY_ID = '11111111-1111-4111-8111-000000000021'

// Hand-computed from the synthetic rows below; used to verify deterministic calculations.
export const assistantFixtureExpectations = {
  octoberSpendingCents: 13869,
  novemberSpendingCents: 47164,
  decemberSpendingCents: 11409,
  monthlyIncomeCents: 250000,
  octoberGroceriesCents: 8550,
  novemberGroceriesCents: 25290,
  decemberGroceriesCents: 6420,
  groceryIncreaseCents: 16740,
  streamlyMonthlyCents: 999,
  refundCents: 3500,
  ownTransferCents: 10000,
  // September carries a merchant-based and a description-based series for the
  // same synthetic obligation; neither month total is disturbed by them.
  syntheliaMerchantTypicalCents: 1299,
  syntheliaMerchantAnnualizedCents: -15588,
  syntheliaMerchantHistoricalSpendCents: -2598,
  syntheliaDescriptionTypicalCents: 1649,
  syntheliaDescriptionAnnualizedCents: -19788,
  syntheliaDescriptionHistoricalSpendCents: -3298,
  streamlyAnnualizedCents: -11988,
  streamlyHistoricalSpendCents: -2997
} as const

export type AssistantFixture = {
  database: Database
  accountId: string
  visaAccountId: string
  merchantIds: {
    mart: string
    streamly: string
    nordkraft: string
    employer: string
  }
  ownTransferCategoryId: string
  transactionIds: Record<string, string>
  settlementTransactionId: string
  streamlySeriesId: string
  syntheliaMerchantSeriesId: string
  syntheliaDescriptionSeriesId: string
  close: () => void
}

// The launcher and tests must never open the real user database; this helper
// opens an explicit path directly, without importing the Electron-bound module.
export function openAssistantDatabase(path: string): Database {
  const connection = new DatabaseConstructor(path)
  connection.pragma('foreign_keys = ON')
  connection.pragma('busy_timeout = 5000')
  runMigrations(connection)
  return connection
}

type Row = {
  date: string
  description: string
  amountCents: number
  transactionType: NewTransaction['transactionType']
  isPending?: boolean
}

const accountRows: Row[] = [
  {
    date: '2026-09-01',
    description: 'SYNTHELIA STREAMING',
    amountCents: -1499,
    transactionType: 'expense'
  },
  {
    date: '2026-09-03',
    description: 'SYNTHELIA STREAMING MONTHLY',
    amountCents: -1299,
    transactionType: 'expense'
  },
  {
    date: '2026-09-28',
    description: 'SYNTHELIA STREAMING',
    amountCents: -1799,
    transactionType: 'expense'
  },
  {
    date: '2026-09-28',
    description: 'SYNTHELIA STREAMING MONTHLY',
    amountCents: -1299,
    transactionType: 'expense'
  },
  {
    date: '2026-10-03',
    description: 'SYNTHETIC MART BARCELONA',
    amountCents: -8550,
    transactionType: 'expense'
  },
  {
    date: '2026-10-05',
    description: 'STREAMLY.COM',
    amountCents: -999,
    transactionType: 'expense'
  },
  {
    date: '2026-10-08',
    description: 'NORDKRAFT ELECTRICITY',
    amountCents: -4320,
    transactionType: 'expense'
  },
  {
    date: '2026-10-10',
    description: 'OMA TILISIIRTO VUOKRA',
    amountCents: -10000,
    transactionType: 'transfer'
  },
  {
    date: '2026-10-25',
    description: 'SYNTHETIC EMPLOYER SALARY',
    amountCents: 250000,
    transactionType: 'income'
  },
  {
    date: '2026-11-02',
    description: 'SYNTHETIC MART BARCELONA',
    amountCents: -9230,
    transactionType: 'expense'
  },
  {
    date: '2026-11-05',
    description: 'STREAMLY.COM',
    amountCents: -999,
    transactionType: 'expense'
  },
  {
    date: '2026-11-08',
    description: 'NORDKRAFT ELECTRICITY',
    amountCents: -5875,
    transactionType: 'expense'
  },
  {
    date: '2026-11-09',
    description: 'SYNTHETIC MART BARCELONA',
    amountCents: -12450,
    transactionType: 'expense'
  },
  {
    date: '2026-11-10',
    description: 'OMA TILISIIRTO VUOKRA',
    amountCents: -10000,
    transactionType: 'transfer'
  },
  {
    date: '2026-11-12',
    description: 'SYNTHETIC MART BARCELONA',
    amountCents: 3500,
    transactionType: 'refund'
  },
  {
    date: '2026-11-15',
    description: 'SYNTH CAFE BARCELONA',
    amountCents: -4500,
    transactionType: 'expense'
  },
  {
    date: '2026-11-18',
    description: 'SYNTH CAFE BARCELONA',
    amountCents: -5500,
    transactionType: 'expense'
  },
  {
    date: '2026-11-20',
    description: 'NORDPAY CHECKOUT',
    amountCents: -5000,
    transactionType: 'expense'
  },
  {
    date: '2026-11-22',
    description: 'SYNTHETIC MART BARCELONA',
    amountCents: -7110,
    transactionType: 'expense'
  },
  {
    date: '2026-11-25',
    description: 'PENDING UNKNOWN PURCHASE',
    amountCents: -2000,
    transactionType: 'expense',
    isPending: true
  },
  {
    date: '2026-11-28',
    description: 'CARD SETTLEMENT',
    amountCents: -15000,
    transactionType: 'card_settlement'
  },
  {
    date: '2026-12-03',
    description: 'SYNTHETIC MART BARCELONA',
    amountCents: -6420,
    transactionType: 'expense'
  },
  {
    date: '2026-12-05',
    description: 'STREAMLY.COM',
    amountCents: -999,
    transactionType: 'expense'
  },
  {
    date: '2026-12-08',
    description: 'NORDKRAFT ELECTRICITY',
    amountCents: -3990,
    transactionType: 'expense'
  },
  {
    date: '2026-12-10',
    description: 'OMA TILISIIRTO VUOKRA',
    amountCents: -10000,
    transactionType: 'transfer'
  },
  {
    date: '2026-12-25',
    description: 'SYNTHETIC EMPLOYER SALARY',
    amountCents: 250000,
    transactionType: 'income'
  }
]

// Card movements are typed as transfers so the synthetic totals stay exact;
// the settlement exclusion is still exercised through the reconciliation links.
const visaRows: Row[] = [
  {
    date: '2026-11-14',
    description: 'SYNTHETIC MART BARCELONA',
    amountCents: -5000,
    transactionType: 'transfer'
  },
  {
    date: '2026-11-16',
    description: 'SYNTH CAFE BARCELONA',
    amountCents: -6000,
    transactionType: 'transfer'
  },
  {
    date: '2026-11-19',
    description: 'NORDPAY CHECKOUT',
    amountCents: -4000,
    transactionType: 'transfer'
  }
]

function toNewTransaction(row: Row, accountId: string, index: number): NewTransaction {
  return {
    accountId,
    sourceRowIndex: index,
    transactionDate: row.date,
    originalDescription: row.description,
    amountCents: row.amountCents,
    currency: 'EUR',
    transactionType: row.transactionType,
    isPending: row.isPending ?? false,
    excludedFromSpending: false
  }
}

function labelForRow(row: Row): string {
  return row.date + ' ' + row.description
}

export function createAssistantFixture(path: string): AssistantFixture {
  const database = openAssistantDatabase(path)
  const accounts = new AccountRepository(database)
  const account = accounts.create({
    name: 'Synthetic current account',
    kind: 'current',
    institution: 'Synthetic Bank'
  })
  const visaAccount = accounts.create({
    name: 'Synthetic Visa card',
    kind: 'credit_card',
    institution: 'Synthetic Bank'
  })
  const categories = new CategoryRepository(database)
  const ownTransferCategory = categories.create({ name: 'Oma tilisiirto' })
  const merchants = new MerchantRepository(database)
  const mart = merchants.create({ name: 'Synthetic Mart' })
  const streamly = merchants.create({ name: 'Streamly' })
  const nordkraft = merchants.create({ name: 'Nordkraft Electricity' })
  const employer = merchants.create({ name: 'Synthetic Employer' })
  const synthelia = merchants.create({ name: 'Synthelia Streaming' })

  const imports = new ImportService(database)
  const statement = imports.commitPreparedImport({
    accountId: account.id,
    sourceKind: 'unknown',
    sourceFileName: 'synthetic-statement.xls',
    fileSha256: statementFileHash,
    statementTransactionCount: accountRows.length,
    statementPeriodStart: '2026-09-01',
    statementPeriodEnd: '2026-12-31',
    transactions: accountRows.map((row, index) => toNewTransaction(row, account.id, index))
  })
  const visa = imports.commitPreparedImport({
    accountId: visaAccount.id,
    sourceKind: 'unknown',
    sourceFileName: 'synthetic-visa.xls',
    fileSha256: visaFileHash,
    statementTransactionCount: visaRows.length,
    statementPeriodStart: '2026-11-01',
    statementPeriodEnd: '2026-11-30',
    transactions: visaRows.map((row, index) => toNewTransaction(row, visaAccount.id, index))
  })

  const transactionIds: Record<string, string> = {}
  statement.transactions.forEach((transaction, index) => {
    transactionIds[labelForRow(accountRows[index])] = transaction.id
  })
  visa.transactions.forEach((transaction, index) => {
    transactionIds['visa ' + labelForRow(visaRows[index])] = transaction.id
  })

  const settlementTransactionId = transactionIds['2026-11-28 CARD SETTLEMENT']
  const links = new TransactionLinkRepository(database)
  for (const row of visaRows) {
    links.create({
      fromTransactionId: settlementTransactionId,
      toTransactionId: transactionIds['visa ' + labelForRow(row)],
      kind: 'card_settlement'
    })
  }

  const classifications = new TransactionClassificationRepository(database)
  const classify = (
    transactionId: string,
    merchantId: string | undefined,
    categoryId: string,
    costBehaviour: 'fixed' | 'variable',
    necessity: 'essential' | 'discretionary' | 'unspecified'
  ): void => {
    classifications.save({
      transactionId,
      merchantId,
      merchantSource: merchantId ? 'manual' : undefined,
      categoryId,
      categorySource: 'manual',
      usageType: 'personal',
      costBehaviour,
      necessity,
      classificationSource: 'manual',
      classificationStatus: 'confirmed'
    })
  }
  for (const row of accountRows) {
    const transactionId = transactionIds[labelForRow(row)]
    if (row.description === 'SYNTHETIC MART BARCELONA') {
      classify(transactionId, mart.id, GROCERIES_CATEGORY_ID, 'variable', 'essential')
    } else if (row.description === 'STREAMLY.COM') {
      classify(transactionId, streamly.id, ENTERTAINMENT_CATEGORY_ID, 'fixed', 'discretionary')
    } else if (row.description === 'NORDKRAFT ELECTRICITY') {
      classify(transactionId, nordkraft.id, UTILITIES_CATEGORY_ID, 'fixed', 'essential')
    } else if (row.description === 'SYNTHETIC EMPLOYER SALARY') {
      classify(transactionId, employer.id, INCOME_CATEGORY_ID, 'fixed', 'essential')
    } else if (row.description === 'OMA TILISIIRTO VUOKRA') {
      classify(transactionId, undefined, ownTransferCategory.id, 'fixed', 'unspecified')
    } else if (row.description === 'SYNTHELIA STREAMING MONTHLY') {
      classify(transactionId, synthelia.id, ENTERTAINMENT_CATEGORY_ID, 'fixed', 'discretionary')
    }
  }

  const recurring = new RecurringDetectionService(database)
  recurring.scan()
  const streamlySeries = recurring.list().find((series) => series.merchantId === streamly.id)
  if (!streamlySeries) {
    throw new Error('Synthetic fixture failed to detect a Streamly recurring series.')
  }
  recurring.confirm(streamlySeries.id, 'subscription')

  // The same synthetic obligation is detected twice: once through the confirmed
  // merchant and once through the raw description. Both are confirmed so the
  // duplicate ambiguity is observable, and neither series is merged.
  const syntheliaMerchantSeries = recurring
    .list()
    .find((series) => series.merchantId === synthelia.id)
  const syntheliaDescriptionSeries = recurring.list().find((series) => {
    if (series.matchingBasis !== 'description') return false
    return recurring
      .get(series.id)
      .occurrences.every((occurrence) => occurrence.description === 'SYNTHELIA STREAMING')
  })
  if (!syntheliaMerchantSeries || !syntheliaDescriptionSeries) {
    throw new Error('Synthetic fixture failed to detect the Synthelia recurring series pair.')
  }
  recurring.confirm(syntheliaMerchantSeries.id, 'subscription')
  recurring.confirm(syntheliaDescriptionSeries.id, 'subscription')

  return {
    database,
    accountId: account.id,
    visaAccountId: visaAccount.id,
    merchantIds: {
      mart: mart.id,
      streamly: streamly.id,
      nordkraft: nordkraft.id,
      employer: employer.id
    },
    ownTransferCategoryId: ownTransferCategory.id,
    transactionIds,
    settlementTransactionId,
    streamlySeriesId: streamlySeries.id,
    syntheliaMerchantSeriesId: syntheliaMerchantSeries.id,
    syntheliaDescriptionSeriesId: syntheliaDescriptionSeries.id,
    close: () => database.close()
  }
}
