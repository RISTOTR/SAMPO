export const assistantPeriodPresets = [
  'this_month',
  'previous_month',
  'last_3_months',
  'last_6_months',
  'this_year',
  'latest_month'
] as const

export type AssistantPeriodPreset = (typeof assistantPeriodPresets)[number]

export type PeriodReferenceInput =
  { preset: AssistantPeriodPreset } | { dateFrom: string; dateTo: string }

export type PeriodContext = {
  today: string
  latestImportedMonth?: string
}

const isoDatePattern = /^\d{4}-\d{2}-\d{2}$/

export function localIsoDate(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return year + '-' + month + '-' + day
}

export function isValidIsoDate(value: string): boolean {
  if (!isoDatePattern.test(value)) return false
  return !Number.isNaN(Date.parse(value + 'T00:00:00.000Z'))
}

export function assertOrderedRange(dateFrom: string, dateTo: string): void {
  if (!isValidIsoDate(dateFrom) || !isValidIsoDate(dateTo)) {
    throw new Error('Period boundaries must be valid ISO dates')
  }
  if (dateFrom > dateTo) {
    throw new Error('Period dateFrom must not be after dateTo')
  }
}

export function buildPeriodContext(context: PeriodContext): string {
  const lines = ['Period context, resolved deterministically:', 'today: ' + context.today]
  lines.push(
    context.latestImportedMonth
      ? 'latest imported month: ' + context.latestImportedMonth
      : 'no imported data yet'
  )
  lines.push(
    'Map relative expressions to presets: this month -> this_month, last month -> previous_month,' +
      ' this year -> this_year, the last 3 months -> last_3_months,' +
      ' the last 6 months -> last_6_months. Prefer presets or exact ISO ranges; never invent dates.'
  )
  return lines.join('\n')
}
