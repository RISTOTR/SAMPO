import { AssistantSession, type AssistantOutcome } from './session'
import { AssistantToolRegistry } from './tools'
import { createAssistantFixture } from './fixture'
import { localIsoDate } from './periods'
import { resolveFixturePath } from './evaluation-paths'
import { defaultOllamaEndpoint, OllamaAssistantModel } from './ollama'
import { parseLauncherArgs } from './launcher'

export type EvaluationPrompt = {
  prompt: string
  expectedSubstrings: string[]
  acceptableOutcomes: AssistantOutcome[]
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
        acceptableOutcomes: ['ANSWERED', 'PARTIAL']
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
        expectedSubstrings: ['transfer'],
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
  }
]

export type EvaluationPromptResult = {
  id: string
  prompt: string
  outcome: AssistantOutcome
  finished: boolean
  rounds: number
  toolCallCount: number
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
  return {
    id,
    prompt: expected.prompt,
    outcome: result.outcome,
    finished: result.finished,
    rounds: 0,
    toolCallCount: 0,
    passed: failures.length === 0,
    failures,
    answer: result.answer
  }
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
  const results: EvaluationPromptResult[] = []
  console.log('Ask Sampo live evaluation against synthetic data only.')
  console.log('Fixture database: ' + dbPath)
  console.log('Model: ' + model.modelName + ' at ' + (options.endpoint ?? defaultOllamaEndpoint))
  console.log('')

  for (const conversation of evaluationConversations) {
    const session = new AssistantSession({
      model,
      registry,
      periodContext: { today: localIsoDate(new Date()) }
    })
    for (const prompt of conversation.prompts) {
      const answer = await session.ask(prompt.prompt)
      const checked = checkPromptResult(conversation.id, prompt, answer)
      checked.rounds = answer.rounds
      checked.toolCallCount = answer.toolCallCount
      results.push(checked)
      console.log(
        '[' + (checked.passed ? 'PASS' : 'FAIL') + '] ' + conversation.id + ' :: ' + prompt.prompt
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
      }
    }
  }

  const passed = results.filter((result) => result.passed).length
  console.log('')
  console.log('Summary: ' + passed + '/' + results.length + ' evaluation prompts passed.')
  fixture.close()
  return passed === results.length ? 0 : 1
}
