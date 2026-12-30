import { build } from 'esbuild'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = join(fileURLToPath(import.meta.url), '..', '..', '..')
const evalMode = process.argv.includes('--eval')
const evalRealMode = process.argv.includes('--eval-real')
const forwardedArgs = process.argv
  .slice(2)
  .filter((arg) => arg !== '--eval' && arg !== '--eval-real')
const entryPoint = evalRealMode
  ? join(projectRoot, 'src', 'main', 'assistant', 'real-evaluation.ts')
  : evalMode
    ? join(projectRoot, 'src', 'main', 'assistant', 'live-evaluation.ts')
    : join(projectRoot, 'src', 'main', 'assistant', 'launcher.ts')
const outfile = join(
  projectRoot,
  'out',
  'assistant',
  evalRealMode ? 'real-evaluation.mjs' : evalMode ? 'live-evaluation.mjs' : 'launcher.mjs'
)

try {
  await import('better-sqlite3')
} catch {
  console.error(
    'better-sqlite3 is not loadable with this Node version. Run npm run rebuild:native:node and try again.'
  )
  process.exit(1)
}

await build({
  entryPoints: [entryPoint],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['better-sqlite3'],
  outfile
})

const module = await import(outfile)
const entry = evalRealMode
  ? module.runRealDataEvaluation
  : evalMode
    ? module.runLiveEvaluation
    : module.runAssistantLauncher
process.exitCode = await entry(forwardedArgs)
