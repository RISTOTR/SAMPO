import { describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import {
  assistantAnswerDtoSchema,
  assistantStatusDtoSchema,
  operationErrorDtoSchema
} from '../../shared/dtos'

describe('IPC contract', () => {
  it('exposes only named Sampo channels and no generic channel entry point', () => {
    const channels = Object.values(IPC_CHANNELS)

    expect(channels).toHaveLength(new Set(channels).size)
    expect(channels.every((channel) => channel.startsWith('sampo:'))).toBe(true)
    expect(channels).not.toContain('sampo:query')
    expect(channels).not.toContain('sampo:filesystem')
    expect(channels).not.toContain('sampo:ipc')
    expect(channels).not.toContain('sampo:ai:get-openai-api-key')
    expect(channels).not.toContain('sampo:ai:openai-proxy')
    expect(channels).not.toContain('sampo:openai')
  })

  it('validates stable renderer-safe error DTOs without stack traces', () => {
    const error = operationErrorDtoSchema.parse({
      code: 'validation_error',
      message: 'Rejected IPC sender.'
    })

    expect(error).toEqual({
      code: 'validation_error',
      message: 'Rejected IPC sender.'
    })
    expect(JSON.stringify(error)).not.toContain('stack')
  })

  it('exposes the named Ask Sampo assistant channels and no write or execution channel', () => {
    expect(IPC_CHANNELS.assistantStatus).toBe('sampo:assistant:status')
    expect(IPC_CHANNELS.assistantAsk).toBe('sampo:assistant:ask')
    expect(IPC_CHANNELS.assistantCancel).toBe('sampo:assistant:cancel')
    expect(IPC_CHANNELS.assistantReset).toBe('sampo:assistant:reset')

    const channels = Object.values(IPC_CHANNELS)
    expect(channels).not.toContain('sampo:assistant:write')
    expect(channels).not.toContain('sampo:assistant:execute')
    expect(channels).not.toContain('sampo:assistant:tool')
    expect(channels).not.toContain('sampo:assistant:knowledge-write')
  })

  it('validates assistant answer and status DTOs with optional navigation and gaps', () => {
    const answer = assistantAnswerDtoSchema.parse({
      outcome: 'PARTIAL',
      answer: 'Synthetic Mart is a confirmed merchant.',
      citations: [
        {
          handle: 'T1',
          tool: 'resolve_merchant',
          navigation: {
            kind: 'transactions',
            query: { merchantId: '11111111-1111-4111-8111-111111111111' }
          }
        }
      ],
      gaps: ['the alias rule is unconfirmed'],
      rounds: 2,
      toolCallCount: 1,
      finished: true
    })
    expect(answer.outcome).toBe('PARTIAL')
    expect(answer.citations[0]?.navigation?.kind).toBe('transactions')

    const status = assistantStatusDtoSchema.parse({
      model: { available: false, modelName: 'qwen4:35b-a3b', reason: 'Ollama is not reachable' },
      knowledge: { enabled: false, code: 'KNOWLEDGE_NOT_CONFIGURED' },
      busy: false
    })
    expect(status.model.available).toBe(false)
    expect(status.knowledge.code).toBe('KNOWLEDGE_NOT_CONFIGURED')
  })
})
