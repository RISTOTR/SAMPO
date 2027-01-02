import type { Database } from 'better-sqlite3'
import { z } from 'zod'
import type {
  AssistantAnswerDto,
  AssistantKnowledgeStatusDto,
  AssistantModelStatusDto,
  AssistantStatusDto
} from '../../shared/dtos'
import {
  openKnowledgeIntegration,
  resolveKnowledgeSettings,
  type KnowledgeIntegration
} from './knowledge'
import { AssistantBusyError } from './errors'
import { OllamaAssistantModel } from './ollama'
import type { AgentModel } from './model'
import { localIsoDate } from './periods'
import { AssistantSession } from './session'
import { AssistantToolRegistry } from './tools'

export type AssistantServiceOptions = {
  database: Database
  createModel?: () => AgentModel
  knowledgeEnvironment?: { config?: string; repo?: string }
}

const questionSchema = z.string().trim().min(1).max(2000)

// The application-facing conversation surface. It owns one session at a time,
// keeps every privileged operation in the main process and never persists
// conversation content. Financial data and calculations stay deterministic;
// the model only phrases answers over tool results.
export class AssistantService {
  private readonly database: Database
  private readonly createModel: () => AgentModel
  private readonly knowledgeEnvironment: { config?: string; repo?: string }
  private model?: AgentModel
  private session?: AssistantSession
  private registry?: AssistantToolRegistry
  private knowledgeIntegration?: KnowledgeIntegration
  private knowledgeStatus: AssistantKnowledgeStatusDto = { enabled: false }
  private controller?: AbortController
  private busy = false

  constructor(options: AssistantServiceOptions) {
    this.database = options.database
    this.createModel = options.createModel ?? (() => new OllamaAssistantModel())
    this.knowledgeEnvironment = options.knowledgeEnvironment ?? {
      config: process.env['SAMPO_AI_CORE_MCP_CONFIG'],
      repo: process.env['SAMPO_AI_CORE_REPO']
    }
  }

  async status(): Promise<AssistantStatusDto> {
    const model = this.ensureModel()
    return {
      model: await this.checkModel(model),
      knowledge: await this.knowledgeStatusResult(),
      busy: this.busy
    }
  }

  async ask(question: string): Promise<AssistantAnswerDto> {
    const parsed = questionSchema.safeParse(question)
    if (!parsed.success) {
      throw new z.ZodError(parsed.error.issues)
    }
    if (this.busy) {
      throw new AssistantBusyError()
    }
    this.busy = true
    const controller = new AbortController()
    this.controller = controller
    try {
      const session = this.ensureSession()
      await this.ensureKnowledge()
      const answer = await session.ask(parsed.data, { signal: controller.signal })
      return answer satisfies AssistantAnswerDto
    } finally {
      this.busy = false
      this.controller = undefined
    }
  }

  cancel(): void {
    this.controller?.abort()
  }

  reset(): void {
    // Starting a new conversation stops any in-flight question first.
    this.cancel()
    this.session?.reset()
  }

  async dispose(): Promise<void> {
    this.cancel()
    const integration = this.knowledgeIntegration
    this.knowledgeIntegration = undefined
    if (integration) {
      await integration.close().catch(() => undefined)
    }
  }

  private ensureModel(): AgentModel {
    this.model ??= this.createModel()
    return this.model
  }

  private async checkModel(model: AgentModel): Promise<AssistantModelStatusDto> {
    const verify = (model as { verifyRoute?: () => Promise<void> }).verifyRoute
    if (!verify) {
      return { available: true, modelName: model.modelName }
    }
    try {
      await verify.call(model)
      return { available: true, modelName: model.modelName }
    } catch (error) {
      return {
        available: false,
        modelName: model.modelName,
        reason: error instanceof Error ? error.message : String(error)
      }
    }
  }

  private async knowledgeStatusResult(): Promise<AssistantKnowledgeStatusDto> {
    if (this.knowledgeIntegration) {
      return { enabled: true, domains: this.knowledgeStatus.domains ?? [] }
    }
    if (this.knowledgeStatus.code) {
      return this.knowledgeStatus
    }
    const resolution = resolveKnowledgeSettings({
      config: this.knowledgeEnvironment.config,
      repo: this.knowledgeEnvironment.repo
    })
    if (!resolution.ok) {
      this.knowledgeStatus = {
        enabled: false,
        code: resolution.code,
        reason: resolution.message
      }
      return this.knowledgeStatus
    }
    // Report the configured scope without starting the local service; the
    // integration opens with the first question.
    return { enabled: true, domains: resolution.settings.domains }
  }

  private async ensureKnowledge(): Promise<void> {
    if (this.knowledgeIntegration) return
    const resolution = resolveKnowledgeSettings({
      config: this.knowledgeEnvironment.config,
      repo: this.knowledgeEnvironment.repo
    })
    if (!resolution.ok) {
      this.knowledgeStatus = { enabled: false, code: resolution.code, reason: resolution.message }
      return
    }
    const opened = await openKnowledgeIntegration(resolution.settings)
    if (!opened.ok) {
      this.knowledgeStatus = { enabled: false, code: opened.code, reason: opened.message }
      return
    }
    this.knowledgeIntegration = opened.integration
    this.knowledgeStatus = { enabled: true, domains: resolution.settings.domains }
    const registry = this.ensureRegistry()
    for (const definition of opened.integration.definitions) {
      registry.register(definition)
    }
  }

  private ensureSession(): AssistantSession {
    if (this.session) return this.session
    const registry = this.ensureRegistry()
    this.session = new AssistantSession({
      model: this.ensureModel(),
      registry,
      periodContext: { today: localIsoDate(new Date()) }
    })
    return this.session
  }

  private ensureRegistry(): AssistantToolRegistry {
    this.registry ??= new AssistantToolRegistry(this.database)
    return this.registry
  }
}
