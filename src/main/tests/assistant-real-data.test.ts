import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import type { AssistantFixture } from '../assistant/fixture'
import { createAssistantFixture } from '../assistant/fixture'
import { parseLauncherArgs } from '../assistant/launcher'
import { openRealDatabaseReadOnly, resolveApplicationDatabasePath } from '../assistant/real-data'
import {
  buildRealDataConversations,
  checkRealDataPrompt,
  containsAmount,
  findIncomeMonthReference,
  monthLabelOf,
  previousMonthRange,
  type RealDataConversation,
  type RealDataPrompt
} from '../assistant/real-evaluation'
import { DashboardAnalyticsService } from '../dashboard/dashboard-analytics-service'

describe('launcher arguments', () => {
  it('parses the real-data flag and keeps synthetic mode as the default', () => {
    expect(parseLauncherArgs(['--real-data']).realData).toBe(true)
    expect(parseLauncherArgs([]).realData).toBeUndefined()
    expect(parseLauncherArgs(['--real-data', '--db', '/tmp/x.sqlite3']).dbPath).toBe(
      '/tmp/x.sqlite3'
    )
  })
})

describe('application database path resolution', () => {
  const original = process.env['SAMPO_DATABASE_PATH']

  afterEach(() => {
    if (original === undefined) delete process.env['SAMPO_DATABASE_PATH']
    else process.env['SAMPO_DATABASE_PATH'] = original
  })

  it('honours the development override', () => {
    process.env['SAMPO_DATABASE_PATH'] = '/tmp/custom-sampo.sqlite3'
    expect(resolveApplicationDatabasePath()).toBe('/tmp/custom-sampo.sqlite3')
  })

  it('trims the override', () => {
    process.env['SAMPO_DATABASE_PATH'] = '  /tmp/trimmed-sampo.sqlite3  '
    expect(resolveApplicationDatabasePath()).toBe('/tmp/trimmed-sampo.sqlite3')
  })

  it('resolves the macOS application database or demands an explicit path elsewhere', () => {
    delete process.env['SAMPO_DATABASE_PATH']
    if (process.platform === 'darwin') {
      expect(resolveApplicationDatabasePath()).toBe(
        join(homedir(), 'Library', 'Application Support', 'sampo-desktop', 'sampo.sqlite3')
      )
    } else {
      expect(() => resolveApplicationDatabasePath()).toThrow()
    }
  })
})

describe('read-only real database access', () => {
  let directory: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sampo-real-data-'))
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  it('opens a closed database read-only and refuses writes', () => {
    const fixture = createAssistantFixture(join(directory, 'fixture.sqlite3'))
    fixture.close()
    const handle = openRealDatabaseReadOnly(join(directory, 'fixture.sqlite3'))
    expect(handle.snapshot).toBe(false)
    const row = handle.database.prepare('SELECT COUNT(*) AS count FROM transactions').get() as {
      count: number
    }
    expect(row.count).toBeGreaterThan(0)
    expect(() => handle.database.prepare('UPDATE transactions SET is_pending = 1').run()).toThrow()
    handle.close()
  })

  it('refuses a file that is not a Sampo database', () => {
    const otherPath = join(directory, 'other.sqlite3')
    writeFileSync(otherPath, '')
    expect(() => openRealDatabaseReadOnly(otherPath)).toThrow()
  })

  it('refuses a missing database', () => {
    expect(() => openRealDatabaseReadOnly(join(directory, 'missing.sqlite3'))).toThrow()
  })
})

describe('amount formatting checks', () => {
  it('matches euro amounts across decimal separators and thousands grouping', () => {
    expect(containsAmount('You spent 114.09 EUR.', 11409)).toBe(true)
    expect(containsAmount('You spent 114,09 EUR.', 11409)).toBe(true)
    expect(containsAmount('1.234,56', 123456)).toBe(true)
    expect(containsAmount('1,234.56', 123456)).toBe(true)
    expect(containsAmount('1 234.56', 123456)).toBe(true)
    expect(containsAmount('1\u00a0234,56', 123456)).toBe(true)
  })

  it('matches absolute values and rejects other amounts', () => {
    expect(containsAmount('a refund of 35.00', -3500)).toBe(true)
    expect(containsAmount('999.99', 11409)).toBe(false)
    expect(containsAmount('114.08', 11409)).toBe(false)
  })
})

describe('period helpers', () => {
  it('formats a full month label', () => {
    expect(monthLabelOf('2026-12-01')).toBe('December 2026')
    expect(monthLabelOf('2026-01-15')).toBe('January 2026')
  })

  it('computes the previous month range with year wrap', () => {
    expect(previousMonthRange('2026-12-01')).toEqual({
      dateFrom: '2026-11-01',
      dateTo: '2026-11-30'
    })
    expect(previousMonthRange('2026-01-15')).toEqual({
      dateFrom: '2025-12-01',
      dateTo: '2025-12-31'
    })
    expect(previousMonthRange('2026-03-10')).toEqual({
      dateFrom: '2026-02-01',
      dateTo: '2026-02-28'
    })
  })
})

describe('real-data conversation construction', () => {
  let directory: string
  let fixture: AssistantFixture

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sampo-real-conv-'))
    fixture = createAssistantFixture(join(directory, 'fixture.sqlite3'))
  })

  afterEach(() => {
    fixture.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function conversation(id: string): RealDataConversation {
    const found = buildRealDataConversations(fixture.database).find(
      (candidate) => candidate.id === id
    )
    if (!found) throw new Error('Missing conversation: ' + id)
    return found
  }

  it('grounds monthly spending and income in the latest imported month', () => {
    const spending = conversation('monthly-spending')
    expect(spending.prompts[0].prompt).toContain('December 2026')
    expect(spending.prompts[0].expectedAmountCents).toBe(11409)
    const income = conversation('monthly-income')
    expect(income.prompts[0].prompt).toContain('December 2026')
    expect(income.prompts[0].expectedAmountCents).toBe(250000)
  })

  it('selects the category with the largest absolute change between the months', () => {
    const comparison = conversation('category-comparison')
    const prompt = comparison.prompts[0]
    expect(prompt.prompt).toContain('November 2026')
    expect(prompt.prompt).toContain('December 2026')
    expect(prompt.expectedLabel).toBe('Groceries')
    expect(prompt.expectedAmountCents).toBe(18870)
    const dashboard = new DashboardAnalyticsService(fixture.database)
    const result = dashboard.comparePeriods({
      dateFromA: '2026-11-01',
      dateToA: '2026-11-30',
      dateFromB: '2026-12-01',
      dateToB: '2026-12-31',
      groupBy: 'category'
    })
    expect(Math.abs(result.groups[0].differenceCents)).toBe(18870)
  })

  it('identifies a confirmed subscription', () => {
    const recurring = conversation('recurring')
    expect(recurring.prompts[0].prompt).toContain('subscriptions')
    expect(recurring.prompts[0].expectedLabel).toBe('Streamly')
  })

  it('asks about the month with the largest refunds', () => {
    const refunds = conversation('refunds')
    expect(refunds.prompts[0].prompt).toContain('November 2026')
    expect(refunds.prompts[0].expectedAmountCents).toBe(3500)
  })

  it('searches the whole imported period for the largest unexplained outflow', () => {
    const unidentified = conversation('unidentified-merchant')
    expect(unidentified.prompts[0].skipReason).toBeUndefined()
    expect(unidentified.prompts[0].prompt).toBe('Who is behind SYNTH CAFE BARCELONA?')
  })

  it('falls back to the most recent month with classified income', () => {
    const dashboard = new DashboardAnalyticsService(fixture.database)
    const latest = findIncomeMonthReference(dashboard, '2026-12-01')
    expect(latest).toEqual({
      dateFrom: '2026-12-01',
      dateTo: '2026-12-31',
      amountCents: 250000
    })
    // The fixture has no income in November, so the search steps back to October.
    const fallback = findIncomeMonthReference(dashboard, '2026-11-01')
    expect(fallback).toEqual({
      dateFrom: '2026-10-01',
      dateTo: '2026-10-31',
      amountCents: 250000
    })
  })

  it('builds a grounded follow-up conversation', () => {
    const followUp = conversation('follow-up-context')
    expect(followUp.prompts[0].prompt).toContain('December 2026')
    expect(followUp.prompts[0].expectedAmountCents).toBe(11409)
    expect(followUp.prompts[1].prompt).toContain('November 2026')
    expect(followUp.prompts[1].expectedAmountCents).toBe(47164)
  })

  it('requires a targeted clarification for a period-less comparison', () => {
    const ambiguous = conversation('ambiguous-comparison')
    expect(ambiguous.prompts[0].requireClarification).toBe(true)
    expect(ambiguous.prompts[0].acceptableOutcomes).toEqual(['CLARIFICATION'])
  })

  it('skips the missing-period conversation when the fixture is contiguous', () => {
    const missing = conversation('missing-period')
    expect(missing.prompts[0].skipReason).toBeDefined()
  })
})

describe('real-data prompt checks', () => {
  const basePrompt: RealDataPrompt = {
    prompt: 'How much did I spend in December 2026?',
    acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
    expectedAmountCents: 11409
  }

  it('passes a correct, evidenced answer', () => {
    const result = checkRealDataPrompt(basePrompt, {
      outcome: 'ANSWERED',
      finished: true,
      answer: 'You spent 114.09 EUR in December 2026.',
      citations: [{ handle: 'T1', tool: 'summarize_finances' }]
    })
    expect(result).toEqual({ passed: true, failures: [] })
  })

  it('flags an unfinished turn', () => {
    const result = checkRealDataPrompt(basePrompt, {
      outcome: 'PARTIAL',
      finished: false,
      answer: 'partial 114.09',
      citations: []
    })
    expect(result.passed).toBe(false)
    expect(result.failures).toContain('turn did not finish')
  })

  it('flags an unacceptable outcome without running content checks', () => {
    const result = checkRealDataPrompt(basePrompt, {
      outcome: 'CLARIFICATION',
      finished: true,
      answer: 'Which period?',
      citations: []
    })
    expect(result.passed).toBe(false)
    expect(result.failures).toEqual(['outcome CLARIFICATION not acceptable'])
  })

  it('flags a missing authoritative amount', () => {
    const result = checkRealDataPrompt(basePrompt, {
      outcome: 'ANSWERED',
      finished: true,
      answer: 'About 100 EUR.',
      citations: [{ handle: 'T1', tool: 'summarize_finances' }]
    })
    expect(result.passed).toBe(false)
    expect(result.failures).toContain('authoritative amount missing from answer')
  })

  it('flags a missing expected category label', () => {
    const prompt: RealDataPrompt = {
      prompt: 'Which categories changed the most?',
      acceptableOutcomes: ['ANSWERED', 'PARTIAL'],
      expectedLabel: 'Groceries',
      expectedAmountCents: 18870
    }
    const result = checkRealDataPrompt(prompt, {
      outcome: 'ANSWERED',
      finished: true,
      answer: 'Utilities changed the most by 188.70.',
      citations: [{ handle: 'T1', tool: 'compare_periods' }]
    })
    expect(result.failures).toContain('expected category missing from answer')
    expect(result.failures).not.toContain('authoritative amount missing from answer')
  })

  it('requires a targeted clarification when requested', () => {
    const prompt: RealDataPrompt = {
      prompt: 'Compare my spending.',
      acceptableOutcomes: ['CLARIFICATION'],
      requireClarification: true
    }
    const result = checkRealDataPrompt(prompt, {
      outcome: 'ANSWERED',
      finished: true,
      answer: 'You spent 114.09.',
      citations: [{ handle: 'T1', tool: 'summarize_finances' }]
    })
    expect(result.passed).toBe(false)
    expect(result.failures).toContain('outcome ANSWERED not acceptable')
    expect(result.failures).toContain('expected a targeted clarification')
  })
})
