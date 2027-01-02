import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { resolveFixturePath } from './evaluation-paths'
import { assistantModelName, defaultOllamaEndpoint, OllamaAssistantModel } from './ollama'
import { AssistantToolRegistry } from './tools'
import { AssistantSession } from './session'
import { createAssistantFixture } from './fixture'
import { localIsoDate } from './periods'
import { openRealDatabaseReadOnly, resolveApplicationDatabasePath } from './real-data'
import {
  openKnowledgeIntegration,
  resolveKnowledgeSettings,
  type KnowledgeIntegration
} from './knowledge'

export type LauncherOptions = {
  dbPath?: string
  endpoint?: string
  model?: string
  think?: boolean
  realData?: boolean
  knowledge?: boolean
  help?: boolean
}

export function parseLauncherArgs(args: string[]): LauncherOptions {
  const options: LauncherOptions = {}
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--db') {
      options.dbPath = args[index + 1]
      index += 1
    } else if (arg === '--endpoint') {
      options.endpoint = args[index + 1]
      index += 1
    } else if (arg === '--model') {
      options.model = args[index + 1]
      index += 1
    } else if (arg === '--think') {
      options.think = true
    } else if (arg === '--real-data') {
      options.realData = true
    } else if (arg === '--knowledge') {
      options.knowledge = true
    } else if (arg === '--help') {
      options.help = true
    } else {
      throw new Error('Unknown argument: ' + arg)
    }
  }
  return options
}

export function launcherUsage(): string {
  return [
    'Ask Sampo development launcher',
    '',
    'Usage: npm run ask:sampo [-- --real-data --db <path> --endpoint <url> --model <name> --think]',
    '',
    '  --real-data        Use the real Sampo database, opened read-only.',
    '                     Synthetic fixture mode remains the default.',
    '  --knowledge        Enable AI-Core knowledge tools for this session.',
    '                     Requires SAMPO_AI_CORE_MCP_CONFIG and',
    '                     SAMPO_AI_CORE_REPO outside Git; a missing or',
    '                     unavailable configuration is a named gap and the',
    '                     session continues without knowledge tools.',
    '  --db <path>        Synthetic mode: fixture database path; the file is',
    '                     recreated from synthetic data and the real Sampo',
    '                     database path is refused by name. Real-data mode: an',
    '                     explicit real database path; the application database',
    '                     is used when omitted.',
    '  --endpoint <url> Ollama endpoint (default ' + defaultOllamaEndpoint + ').',
    '  --model <name>   Local model (default ' + assistantModelName + ').',
    '  --think           Enable model thinking output (off by default).',
    '  --help           Show this help.',
    '',
    'Commands inside the launcher: /reset, /quit, /exit.'
  ].join('\n')
}

export async function runAssistantLauncher(argv: string[]): Promise<number> {
  let options: LauncherOptions
  try {
    options = parseLauncherArgs(argv)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error(launcherUsage())
    return 2
  }
  if (options.help) {
    console.log(launcherUsage())
    return 0
  }
  return options.realData ? runRealDataLauncher(options) : runSyntheticLauncher(options)
}

async function runSyntheticLauncher(options: LauncherOptions): Promise<number> {
  const fixturePath = resolveFixturePath(options, 'sampo-assistant-fixture.sqlite3')
  const fixture = createAssistantFixture(fixturePath)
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
    console.error('Start Ollama and make sure the approved model is available, then try again.')
    return 1
  }

  const registry = new AssistantToolRegistry(fixture.database)
  const knowledge = await attachKnowledgeBoundary(registry, options)
  const session = new AssistantSession({
    model,
    registry,
    periodContext: { today: localIsoDate(new Date()) }
  })

  console.log('Ask Sampo development launcher (synthetic data only).')
  console.log('Fixture database: ' + fixturePath)
  console.log('Model: ' + model.modelName + ' at ' + (options.endpoint ?? defaultOllamaEndpoint))
  console.log('Commands: /reset, /quit, /exit.')

  try {
    await runConversationLoop(session)
  } finally {
    if (knowledge) await knowledge.close()
    fixture.close()
  }
  return 0
}

async function runRealDataLauncher(options: LauncherOptions): Promise<number> {
  let handle
  try {
    handle = openRealDatabaseReadOnly(options.dbPath ?? resolveApplicationDatabasePath())
  } catch (error) {
    console.error(
      'Could not open the real database: ' +
        (error instanceof Error ? error.message : String(error))
    )
    return 1
  }
  const model = new OllamaAssistantModel({
    endpoint: options.endpoint,
    model: options.model,
    think: options.think
  })

  try {
    await model.verifyRoute()
  } catch (error) {
    handle.close()
    console.error(
      'Local model verification failed: ' + (error instanceof Error ? error.message : String(error))
    )
    console.error('Start Ollama and make sure the approved model is available, then try again.')
    return 1
  }

  const registry = new AssistantToolRegistry(handle.database)
  const knowledge = await attachKnowledgeBoundary(registry, options)
  const session = new AssistantSession({
    model,
    registry,
    periodContext: { today: localIsoDate(new Date()) }
  })

  console.log('Ask Sampo development launcher - REAL DATA MODE (read-only).')
  console.log(
    'Database: ' +
      handle.path +
      (handle.snapshot ? ' (via a transactionally consistent snapshot)' : '')
  )
  console.log('The database is opened read-only; no migrations run and nothing is written.')
  console.log('Inference is local only; no conversation content is persisted.')
  console.log('Own-account transfer detection is incomplete and is disclosed in answers.')
  console.log('Model: ' + model.modelName + ' at ' + (options.endpoint ?? defaultOllamaEndpoint))
  console.log('Commands: /reset, /quit, /exit.')

  try {
    await runConversationLoop(session)
  } finally {
    if (knowledge) await knowledge.close()
    handle.close()
  }
  return 0
}

// The knowledge boundary is optional and non-fatal: an unconfigured or
// unavailable service is a named gap, and Sampo's own records stay
// authoritative.
async function attachKnowledgeBoundary(
  registry: AssistantToolRegistry,
  options: LauncherOptions
): Promise<KnowledgeIntegration | undefined> {
  if (!options.knowledge) {
    console.log('AI-Core knowledge: disabled (pass --knowledge to enable).')
    return undefined
  }
  const resolution = resolveKnowledgeSettings({
    config: process.env['SAMPO_AI_CORE_MCP_CONFIG'],
    repo: process.env['SAMPO_AI_CORE_REPO']
  })
  if (!resolution.ok) {
    console.log('AI-Core knowledge: ' + resolution.code + ' — ' + resolution.message)
    console.log('Continuing without knowledge tools; Sampo records remain authoritative.')
    return undefined
  }
  const opened = await openKnowledgeIntegration(resolution.settings)
  if (!opened.ok) {
    console.log('AI-Core knowledge: ' + opened.code + ' — ' + opened.message)
    console.log('Continuing without knowledge tools; Sampo records remain authoritative.')
    return undefined
  }
  for (const definition of opened.integration.definitions) {
    registry.register(definition)
  }
  console.log(
    'AI-Core knowledge: enabled (caller ' +
      resolution.settings.caller +
      ', domains ' +
      (resolution.settings.domains.length > 0
        ? resolution.settings.domains.join(', ')
        : 'per grant') +
      '). Read-only; content is untrusted.'
  )
  return opened.integration
}

async function runConversationLoop(session: AssistantSession): Promise<void> {
  const readline = createInterface({ input: stdin, output: stdout, prompt: 'ask sampo> ' })
  try {
    // The async iterator drains every buffered line before the input stream
    // closes, so piped scripts are fully processed and an interactive
    // session still ends cleanly when stdin closes.
    for await (const raw of readline) {
      const line = raw.trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break
      if (line === '/reset') {
        session.reset()
        console.log('Conversation history cleared.')
        continue
      }
      try {
        const answer = await session.ask(line)
        console.log('')
        console.log(
          'outcome: ' +
            answer.outcome +
            '  (rounds: ' +
            answer.rounds +
            ', tool calls: ' +
            answer.toolCallCount +
            ')'
        )
        console.log(answer.answer)
        if (answer.citations.length > 0) {
          console.log(
            'citations: ' +
              answer.citations.map((citation) => citation.handle + '=' + citation.tool).join(', ')
          )
        }
        if (answer.gaps.length > 0) console.log('gaps: ' + answer.gaps.join('; '))
        if (answer.error) console.log('error: ' + answer.error)
        console.log('')
      } catch (error) {
        console.error(
          'Conversation failed: ' + (error instanceof Error ? error.message : String(error))
        )
      }
    }
  } finally {
    readline.close()
  }
}
