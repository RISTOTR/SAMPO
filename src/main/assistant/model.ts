export type AssistantToolCall = {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export type ModelMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  toolCallId?: string
  toolName?: string
  toolCalls?: AssistantToolCall[]
}

export type ModelToolSpec = {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export type ModelTurn =
  { kind: 'tool_calls'; calls: AssistantToolCall[] } | { kind: 'message'; text: string }

export type AgentModel = {
  readonly provider: 'local'
  readonly modelName: string
  generate(
    messages: ModelMessage[],
    tools: ModelToolSpec[],
    signal?: AbortSignal
  ): Promise<ModelTurn>
}
