import {
  AssistantModelNotVerifiedError,
  LocalProviderError,
  LocalProviderUnavailableError
} from './errors'
import type { AgentModel, ModelMessage, ModelToolSpec, ModelTurn } from './model'

export const defaultOllamaEndpoint = 'http://127.0.0.1:11434'
export const assistantModelName = 'qwen4:35b-a3b'

// Local weight formats accepted on this machine: gguf for the classic local
// runner and safetensors for the MLX runner on Apple Silicon. Remote models
// are rejected regardless of format.
const localModelFormats = ['gguf', 'safetensors'] as const

type OllamaTag = {
  name?: string
  remote_host?: string | null
  remote_model?: string | null
}

type OllamaShowResponse = {
  capabilities?: string[]
  details?: { format?: string; runner?: string }
  model_info?: Record<string, unknown>
  remote_host?: string | null
  remote_model?: string | null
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

export type OllamaTransport = (
  method: 'GET' | 'POST',
  path: string,
  body: unknown
) => Promise<unknown>

export type OllamaAssistantModelOptions = {
  endpoint?: string
  model?: string
  think?: boolean
  numCtx?: number
  temperature?: number
  numPredict?: number
  keepAlive?: string
  requestTimeoutMs?: number
  transport?: OllamaTransport
}

export class OllamaAssistantModel implements AgentModel {
  readonly provider = 'local' as const
  readonly modelName: string

  private readonly endpoint: string
  private readonly think: boolean
  private readonly numCtx: number
  private readonly temperature: number
  private readonly numPredict: number
  private readonly keepAlive: string
  private readonly requestTimeoutMs: number
  private readonly transport?: OllamaTransport

  constructor(options: OllamaAssistantModelOptions = {}) {
    this.endpoint = (options.endpoint ?? defaultOllamaEndpoint).replace(/\/+$/, '')
    this.modelName = options.model ?? assistantModelName
    // Defaults follow the proven local inference boundary: no thinking
    // output, deterministic decoding, a context wide enough for tool
    // results, a bounded response and a warm model between turns.
    this.think = options.think ?? false
    this.numCtx = options.numCtx ?? 32768
    this.temperature = options.temperature ?? 0
    this.numPredict = options.numPredict ?? 2048
    this.keepAlive = options.keepAlive ?? '10m'
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120000
    this.transport = options.transport
  }

  async verifyRoute(): Promise<void> {
    let tags: { models?: OllamaTag[] }
    try {
      tags = (await this.requestJson('GET', '/api/tags', undefined)) as { models?: OllamaTag[] }
    } catch (error) {
      throw new LocalProviderUnavailableError('Ollama is not reachable at ' + this.endpoint, error)
    }
    const entry = (tags.models ?? []).find(
      (tag) => tag.name === this.modelName || tag.name === this.modelName + ':latest'
    )
    if (!entry) {
      throw new AssistantModelNotVerifiedError(
        'Ollama does not serve the approved model ' + this.modelName
      )
    }
    if (entry.remote_host || entry.remote_model) {
      throw new AssistantModelNotVerifiedError(
        'The approved model is served remotely and cannot be used for local inference'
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
    if (show.remote_host || show.remote_model) {
      throw new AssistantModelNotVerifiedError(
        'The approved model is served remotely and cannot be used for local inference'
      )
    }
    const format = show.details?.format ?? ''
    if (!localModelFormats.includes(format as (typeof localModelFormats)[number])) {
      throw new AssistantModelNotVerifiedError(
        'The served model is not a local gguf or safetensors model'
      )
    }
    if (!show.model_info || Object.keys(show.model_info).length === 0) {
      throw new AssistantModelNotVerifiedError(
        'The served model does not report local model metadata'
      )
    }
    const capabilities = show.capabilities ?? []
    if (!capabilities.includes('tools')) {
      throw new AssistantModelNotVerifiedError(
        'The served model does not report the tools capability'
      )
    }
  }

  async generate(
    messages: ModelMessage[],
    tools: ModelToolSpec[],
    signal?: AbortSignal
  ): Promise<ModelTurn> {
    const response = (await this.requestJson(
      'POST',
      '/api/chat',
      {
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
        keep_alive: this.keepAlive,
        options: {
          temperature: this.temperature,
          num_ctx: this.numCtx,
          num_predict: this.numPredict
        }
      },
      signal
    )) as OllamaChatResponse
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

  private async requestJson(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (this.transport) {
      return this.transport(method, path, body)
    }
    // The request deadline and an optional caller cancellation both bound the
    // request; either one aborts it.
    const timeout = AbortSignal.timeout(this.requestTimeoutMs)
    const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout
    let response: Response
    try {
      response = await fetch(this.endpoint + path, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: requestSignal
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
