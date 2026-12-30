import {
  AssistantModelNotVerifiedError,
  LocalProviderError,
  LocalProviderUnavailableError
} from './errors'
import type { AgentModel, ModelMessage, ModelToolSpec, ModelTurn } from './model'

export const defaultOllamaEndpoint = 'http://127.0.0.1:11434'
export const assistantModelName = 'qwen4:35b-a3b'

type OllamaTag = { name?: string }

type OllamaShowResponse = {
  capabilities?: string[]
  details?: { format?: string }
}

type OllamaChatResponse = {
  message?: {
    content?: string
    tool_calls?: {
      id?: string
      function?: { name?: string; arguments?: unknown }
    }[]
  }
}

export type OllamaAssistantModelOptions = {
  endpoint?: string
  model?: string
  think?: boolean
  numCtx?: number
  requestTimeoutMs?: number
}

export class OllamaAssistantModel implements AgentModel {
  readonly provider = 'local' as const
  readonly modelName: string

  private readonly endpoint: string
  private readonly think: boolean
  private readonly numCtx: number
  private readonly requestTimeoutMs: number

  constructor(options: OllamaAssistantModelOptions = {}) {
    this.endpoint = (options.endpoint ?? defaultOllamaEndpoint).replace(/\/+$/, '')
    this.modelName = options.model ?? assistantModelName
    this.think = options.think ?? true
    this.numCtx = options.numCtx ?? 8192
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120000
  }

  async verifyRoute(): Promise<void> {
    let tags: { models?: OllamaTag[] }
    try {
      tags = (await this.requestJson('GET', '/api/tags', undefined)) as { models?: OllamaTag[] }
    } catch (error) {
      throw new LocalProviderUnavailableError('Ollama is not reachable at ' + this.endpoint, error)
    }
    const served = (tags.models ?? []).some(
      (tag) => tag.name === this.modelName || tag.name === this.modelName + ':latest'
    )
    if (!served) {
      throw new AssistantModelNotVerifiedError(
        'Ollama does not serve the approved model ' + this.modelName
      )
    }
    let show: OllamaShowResponse
    try {
      show = (await this.requestJson('POST', '/api/show', {
        name: this.modelName
      })) as OllamaShowResponse
    } catch (error) {
      throw new LocalProviderUnavailableError('Ollama could not report model details', error)
    }
    const capabilities = show.capabilities ?? []
    if (!capabilities.includes('tools')) {
      throw new AssistantModelNotVerifiedError(
        'The served model does not report the tools capability'
      )
    }
    const format = show.details?.format ?? ''
    if (!format.includes('gguf')) {
      throw new AssistantModelNotVerifiedError('The served model is not a local gguf model')
    }
  }

  async generate(messages: ModelMessage[], tools: ModelToolSpec[]): Promise<ModelTurn> {
    const response = (await this.requestJson('POST', '/api/chat', {
      model: this.modelName,
      messages: messages.map(mapModelMessage),
      tools: tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters
        }
      })),
      stream: false,
      think: this.think,
      options: { num_ctx: this.numCtx }
    })) as OllamaChatResponse
    const message = response.message
    if (!message) {
      throw new LocalProviderError('Ollama returned an empty response')
    }
    const toolCalls = (message.tool_calls ?? []).filter((call) => call.function?.name)
    if (toolCalls.length > 0) {
      return {
        kind: 'tool_calls',
        calls: toolCalls.map((call, index) => ({
          id: call.id ?? 'call-' + index,
          name: call.function?.name ?? '',
          arguments: parseToolArguments(call.function?.arguments)
        }))
      }
    }
    return { kind: 'message', text: String(message.content ?? '') }
  }

  private async requestJson(method: 'GET' | 'POST', path: string, body: unknown): Promise<unknown> {
    let response: Response
    try {
      response = await fetch(this.endpoint + path, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.requestTimeoutMs)
      })
    } catch (error) {
      throw new LocalProviderUnavailableError('Ollama request failed: ' + path, error)
    }
    if (!response.ok) {
      throw new LocalProviderError('Ollama responded with HTTP ' + response.status + ' for ' + path)
    }
    return response.json()
  }
}

function parseToolArguments(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      throw new LocalProviderError('Ollama returned malformed tool call arguments')
    }
  }
  throw new LocalProviderError('Ollama returned malformed tool call arguments')
}

function mapModelMessage(message: ModelMessage): Record<string, unknown> {
  if (message.role === 'assistant' && message.toolCalls && message.toolCalls.length > 0) {
    return {
      role: 'assistant',
      content: message.content,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments }
      }))
    }
  }
  if (message.role === 'tool') {
    return { role: 'tool', content: message.content }
  }
  return { role: message.role, content: message.content }
}
