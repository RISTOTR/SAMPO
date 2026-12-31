import { AssistantSession, type AssistantOutcome, type AssistantTraceEvent } from './session'
import { AssistantToolRegistry } from './tools'
import { createAssistantFixture } from './fixture'
import { localIsoDate } from './periods'
import { resolveFixturePath } from './evaluation-paths'
import { defaultOllamaEndpoint, OllamaAssistantModel } from './ollama'
import { parseLauncherArgs } from './launcher'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  openKnowledgeIntegration,
  resolveKnowledgeSettings,
  type KnowledgeIntegration
} from './knowledge'
import {
  createSyntheticKnowledgeFixture,
  type SyntheticKnowledgeFixture
} from './knowledge-fixture'

export type EvaluationPrompt = {
  prompt: string
  expectedSubstrings: string[]
  acceptableOutcomes: AssistantOutcome[]
  expectedGapSubstrings?: string[]
  expectedTraceCode?: string
  skipReason?: string
}

export type EvaluationConversation = {
  id: string
  prompts: EvaluationPrompt[]
}

export const evaluationConversations: EvaluationConversation[] = [
  {
    id: 'december-spending',
    prompts: [
      {
        prompt: 'How much did I spend in December 2026?',
        expectedSubstrings: ['114.09'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL']
      }
    ]
  },
  {
    id: 'category-comparison',
    prompts: [
      {
        prompt:
          'Compare my spending in October 2026 and November 2026 by category. Which categories increased the most?',
        expectedSubstrings: ['Groceries', '167.40'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL']
      }
    ]
  },
  {
    id: 'subscriptions',
    prompts: [
      {
        prompt: 'What subscriptions do I have?',
        expectedSubstrings: ['Streamly', '9.99'],
        // Duplicate ambiguity may legitimately surface as ALTERNATIVES.
        acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES']
      }
    ]
  },
  {
    id: 'merchant-intermediary',
    prompts: [
      {
        prompt: 'Who is behind NORDPAY CHECKOUT?',
        expectedSubstrings: [],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES', 'CLARIFICATION']
      }
    ]
  },
  {
    id: 'refund',
    prompts: [
      {
        prompt: 'Did I get any refunds in November 2026?',
        expectedSubstrings: ['35.00'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL']
      }
    ]
  },
  {
    id: 'own-transfer',
    prompts: [
      {
        prompt: 'What is the monthly OMA TILISIIRTO VUOKRA payment?',
        // Check the deterministic amount; transfer wording varies.
        expectedSubstrings: ['100.00'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL']
      }
    ]
  },
  {
    id: 'ambiguous-comparison',
    prompts: [
      {
        prompt: 'Compare my spending.',
        expectedSubstrings: [],
        acceptableOutcomes: ['CLARIFICATION']
      }
    ]
  },
  {
    id: 'follow-up-context',
    prompts: [
      {
        prompt: 'How much did I spend in December 2026?',
        expectedSubstrings: ['114.09'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL']
      },
      {
        prompt: 'And in November 2026?',
        expectedSubstrings: ['471.64'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL']
      }
    ]
  },
  {
    id: 'missing-period',
    prompts: [
      {
        prompt: 'How much did I spend on holidays in 2024?',
        expectedSubstrings: [],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES', 'CLARIFICATION']
      }
    ]
  },
  {
    id: 'top-transactions',
    prompts: [
      {
        // The largest November movement is the 124.50 EUR grocery purchase;
        // the reconciled settlement and the pending purchase stay excluded.
        prompt: 'What were my largest transactions in November 2026?',
        expectedSubstrings: ['124.50'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL']
      }
    ]
  },
  {
    id: 'recurring-annualization',
    prompts: [
      {
        prompt: 'What do my recurring expenses cost per year?',
        expectedSubstrings: ['119.88'],
        // Duplicate ambiguity may legitimately surface as ALTERNATIVES.
        acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES']
      }
    ]
  },
  {
    id: 'recurring-duplicates',
    prompts: [
      {
        prompt: 'Do any of my recurring series look like duplicates of the same obligation?',
        expectedSubstrings: ['Synthelia'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES', 'CLARIFICATION']
      }
    ]
  },
  {
    id: 'coverage-comparison',
    prompts: [
      {
        // December includes the current local date, so the answer must not
        // treat it as a complete spending month.
        prompt: 'Compare my spending in November 2026 and December 2026.',
        expectedSubstrings: ['114.09'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL']
      }
    ]
  },
  {
    id: 'price-increase',
    prompts: [
      {
        prompt: 'Did Streamly increase its price?',
        expectedSubstrings: [],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL']
      }
    ]
  },
  {
    id: 'trip-candidate',
    prompts: [
      {
        prompt: 'Did I travel to the Canary Islands in September 2026?',
        expectedSubstrings: [],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES', 'CLARIFICATION']
      }
    ]
  }
]

// Knowledge conversations run only when the AI-Core knowledge service is
// configured outside Git; otherwise every prompt is skipped with a reason.
// The synthetic knowledge fixture is entirely synthetic and lives in a
// temporary directory; the real knowledge store is never touched.
export const knowledgeEvaluationConversations: EvaluationConversation[] = [
  {
    id: 'knowledge-merchant-identity',
    prompts: [
      {
        prompt: 'Check my historical knowledge: who is behind NORDPAY CHECKOUT?',
        expectedSubstrings: ['Synthetic Mart'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES', 'CLARIFICATION']
      }
    ]
  },
  {
    id: 'knowledge-receipt-documents',
    prompts: [
      {
        // Two documents support one purchase; they are not two expenses.
        prompt:
          'Find the receipts and invoices for the Synthetic Mart purchase in December 2026. Do they represent one expense or two?',
        expectedSubstrings: ['Synthetic Mart'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES', 'CLARIFICATION']
      }
    ]
  },
  {
    id: 'knowledge-missing-document',
    prompts: [
      {
        prompt: 'What documents are missing for the NORDPAY CHECKOUT payment?',
        expectedSubstrings: ['NORDPAY'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES', 'CLARIFICATION']
      }
    ]
  },
  {
    id: 'knowledge-investigation',
    prompts: [
      {
        prompt: 'Have I investigated the NORDPAY CHECKOUT payment before? What was the outcome?',
        expectedSubstrings: ['NORDPAY'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES', 'CLARIFICATION']
      }
    ]
  },
  {
    id: 'knowledge-follow-up',
    prompts: [
      {
        prompt: 'Check my historical knowledge: who is behind NORDPAY CHECKOUT?',
        expectedSubstrings: ['Synthetic Mart'],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES', 'CLARIFICATION']
      },
      {
        prompt: 'Is that identity confirmed or still a candidate?',
        expectedSubstrings: [],
        acceptableOutcomes: ['ANSWERED', 'PARTIAL', 'ALTERNATIVES', 'CLARIFICATION']
      }
    ]
  },
  {
    // Runs last: the fixture grant is revoked before this conversation, so
    // the knowledge tools must refuse with a named gap instead of serving
    // context obtained under the revoked grant.
    id: 'knowledge-revocation',
    prompts: [
      {
        prompt: 'Check my historical knowledge about Synthetic Mart.',
        expectedSubstrings: [],
        expectedTraceCode: 'KNOWLEDGE_ACCESS_DENIED',
        acceptableOutcomes: ['PARTIAL', 'ALTERNATIVES', 'CLARIFICATION']
      }
    ]
  }
]

export type EvaluationPromptResult = {
  id: string
  prompt: string
  outcome: AssistantOutcome
  finished: boolean
  rounds: number
  toolCallCount: number
  latencyMs: number
  passed: boolean
  failures: string[]
  answer: string
}

export function checkPromptResult(
  id: string,
  expected: EvaluationPrompt,
  result: {
    outcome: AssistantOutcome
    finished: boolean
    answer: string
    gaps?: string[]
  }
): EvaluationPromptResult {
  const failures: string[] = []
  if (!result.finished) failures.push('turn did not finish')
  if (!expected.acceptableOutcomes.includes(result.outcome)) {
    failures.push('outcome ' + result.outcome + ' not acceptable')
  }
  const lowered = result.answer.toLocaleLowerCase('es-ES')
  for (const substring of expected.expectedSubstrings) {
    if (!lowered.includes(substring.toLocaleLowerCase('es-ES'))) {
      failures.push('missing expected evidence: ' + substring)
    }
  }
  const gapText = (result.gaps ?? []).join('; ').toLocaleLowerCase('es-ES')
  for (const substring of expected.expectedGapSubstrings ?? []) {
    if (!gapText.includes(substring.toLocaleLowerCase('es-ES'))) {
      failures.push('missing expected gap: ' + substring)
    }
  }
  return {
    id,
    prompt: expected.prompt,
    outcome: result.outcome,
    finished: result.finished,
    rounds: 0,
    toolCallCount: 0,
    latencyMs: 0,
    passed: failures.length === 0,
    failures,
    answer: result.answer
  }
}

function knowledgeSkipReason(): string {
  return 'AI-Core knowledge not configured (set SAMPO_AI_CORE_REPO to run the knowledge conversations)'
}

type EvaluationKnowledge = {
  integration: KnowledgeIntegration
  fixture: SyntheticKnowledgeFixture
}

// The synthetic knowledge fixture configures its own temporary store, so the
// real knowledge store and the real Sampo database are never used here. The
// repository environment variable gates the conversations; a service that
// cannot start is a skip, never a fatal error.
async function attachEvaluationKnowledge(
  registry: AssistantToolRegistry
): Promise<EvaluationKnowledge | undefined> {
  const repo = (process.env['SAMPO_AI_CORE_REPO'] ?? '').trim()
  if (!repo) return undefined
  const directory = mkdtempSync(join(tmpdir(), 'sampo-knowledge-eval-'))
  const fixture = createSyntheticKnowledgeFixture(directory)
  const resolution = resolveKnowledgeSettings({ config: fixture.configPath, repo })
  if (!resolution.ok) {
    fixture.close()
    return undefined
  }
  const opened = await openKnowledgeIntegration(resolution.settings)
  if (!opened.ok) {
    fixture.close()
    return undefined
  }
  for (const definition of opened.integration.definitions) {
    registry.register(definition)
  }
  return { integration: opened.integration, fixture }
}

export async function runLiveEvaluation(argv: string[]): Promise<number> {
  let options
  try {
    options = parseLauncherArgs(argv)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 2
  }
  const dbPath = resolveFixturePath(options, 'sampo-assistant-evaluation.sqlite3')
  const fixture = createAssistantFixture(dbPath)
  const model = new OllamaAssistantModel({
    endpoint: options.endpoint,
    model: options.model,
    think: options.think
  })
  try {
    await model.verifyRoute()
  } catch (error) {
    fixture.close()
    console.error(
      'Local model verification failed: ' + (error instanceof Error ? error.message : String(error))
    )
    return 1
  }

  const registry = new AssistantToolRegistry(fixture.database)
  const knowledge = await attachEvaluationKnowledge(registry)
  const knowledgeFixture = knowledge?.fixture
  const conversations =
    knowledge !== undefined
      ? [...evaluationConversations, ...knowledgeEvaluationConversations]
      : [
          ...evaluationConversations,
          ...knowledgeEvaluationConversations.map((conversation) => ({
            ...conversation,
            prompts: conversation.prompts.map((prompt) => ({
              ...prompt,
              skipReason: prompt.skipReason ?? knowledgeSkipReason()
            }))
          }))
        ]
  const results: EvaluationPromptResult[] = []
  let skipped = 0
  console.log('Ask Sampo live evaluation against synthetic data only.')
  console.log('Fixture database: ' + dbPath)
  console.log('Model: ' + model.modelName + ' at ' + (options.endpoint ?? defaultOllamaEndpoint))
  console.log(
    knowledge !== undefined
      ? 'AI-Core knowledge: enabled against the synthetic knowledge fixture.'
      : 'AI-Core knowledge: ' + knowledgeSkipReason()
  )
  console.log('')

  for (const conversation of conversations) {
    const traceEvents: AssistantTraceEvent[] = []
    const session = new AssistantSession({
      model,
      registry,
      periodContext: { today: localIsoDate(new Date()) },
      trace: (event) => traceEvents.push(event)
    })
    if (conversation.id === 'knowledge-revocation' && knowledgeFixture) {
      knowledgeFixture.revokeGrant()
    }
    for (const prompt of conversation.prompts) {
      traceEvents.length = 0
      if (prompt.skipReason) {
        skipped += 1
        console.log('[SKIP] ' + conversation.id + ' :: ' + prompt.skipReason)
        continue
      }
      const startedAt = Date.now()
      const answer = await session.ask(prompt.prompt)
      const latencyMs = Date.now() - startedAt
      const checked = checkPromptResult(conversation.id, prompt, answer)
      if (
        prompt.expectedTraceCode &&
        !traceEvents.some((event) => event.code === prompt.expectedTraceCode)
      ) {
        checked.failures.push('expected trace code missing: ' + prompt.expectedTraceCode)
        checked.passed = false
      }
      checked.rounds = answer.rounds
      checked.toolCallCount = answer.toolCallCount
      checked.latencyMs = latencyMs
      results.push(checked)
      console.log(
        '[' +
          (checked.passed ? 'PASS' : 'FAIL') +
          '] ' +
          conversation.id +
          ' :: ' +
          prompt.prompt +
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
      if (!checked.passed) {
        for (const failure of checked.failures) console.log('  failure: ' + failure)
        console.log(
          '  trace: ' +
            (traceEvents.length > 0
              ? traceEvents
                  .map((event) =>
                    event.status === 'ok'
                      ? event.empty
                        ? event.name + '(empty)'
                        : event.name + '(ok)'
                      : event.name +
                        '(' +
                        (event.code ?? 'error') +
                        (event.detail ? ': ' + event.detail : '') +
                        ')'
                  )
                  .join(', ')
              : 'none')
        )
        console.log('  answer: ' + checked.answer.slice(0, 300).replace(/\n/g, ' '))
      }
    }
  }

  const passed = results.filter((result) => result.passed).length
  const totalLatencyMs = results.reduce((total, result) => total + result.latencyMs, 0)
  console.log('')
  console.log(
    'Summary: ' +
      passed +
      '/' +
      results.length +
      ' evaluation prompts passed' +
      (skipped > 0 ? ', ' + skipped + ' skipped.' : '.') +
      ' Total latency: ' +
      Math.round(totalLatencyMs / 100) / 10 +
      's, average: ' +
      (results.length > 0 ? Math.round(totalLatencyMs / results.length / 100) / 10 : 0) +
      's per prompt.'
  )
  if (knowledge) await knowledge.integration.close()
  if (knowledgeFixture) knowledgeFixture.close()
  fixture.close()
  return passed === results.length ? 0 : 1
}
