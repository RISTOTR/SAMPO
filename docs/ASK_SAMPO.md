# Ask Sampo — conversational financial assistant

Ask Sampo is the first conversational layer over Sampo's own deterministic financial
records. It answers natural-language questions about income, spending, categories,
merchants, refunds, transfers and recurring payments, and it does so without ever
letting a model perform authoritative financial calculations.

This milestone ships the assistant core, a local inference boundary and a
reproducible development launcher over a synthetic fixture database. There is no
renderer surface and no production activation yet.

## Architecture

The implementation lives in `src/main/assistant/` and stays inside the Electron
main-process responsibility model:

- `model.ts` — provider-neutral `AgentModel` interface. A model turn is either a
  plain message or a set of typed tool calls. Nothing else is model-visible.
- `ollama.ts` — local Ollama adapter for `qwen4:35b-a3b`. `verifyRoute()` is
  fail-closed: it requires a reachable loopback endpoint, the approved model to be
  served locally (never via `remote_host`/`remote_model`), local weight metadata
  (`gguf` or `safetensors`, the latter covering the MLX runner on Apple Silicon),
  non-empty `model_info`, and the `tools` capability. There is no cloud fallback.
  Reasoning traces are never stored or replayed.
- `tools.ts` — typed deterministic financial tools (`AssistantToolRegistry`).
  Every tool validates its arguments with a strict Zod schema and returns either
  structured data or a structured error. All amounts are signed integer cents taken
  from existing Sampo services and calculations.
- `session.ts` — bounded conversational orchestration (`AssistantSession`). It
  enforces the finish-tool contract, citation handles, bounded rounds, one
  provider-error retry, one plain-text nudge, a repeated-failing-call detector and
  multi-turn history trimming.
- `periods.ts` — deterministic relative-date grounding. The session injects today's
  local date and the latest imported month; the model maps relative expressions to
  presets or exact ISO ranges and never invents dates.
- `fixture.ts` — synthetic fixture database with hand-computed expectations, used
  by tests and the launcher. It opens an explicit path directly and never imports
  the Electron-bound application database module.
- `launcher.ts` / `live-evaluation.ts` — development entry points bundled by
  `scripts/assistant/launch.mjs`.

### Conversational outcomes

Every turn concludes with one of four outcomes, enforced by the finish-tool
contract:

- `ANSWERED` — complete answer with at least one tool-result citation.
- `PARTIAL` — useful partial answer; requires at least one named gap.
- `ALTERNATIVES` — several evidence-backed readings; requires citations.
- `CLARIFICATION` — genuine ambiguity; requires a clarifying question.

Unfinished turns (round budget exhausted, provider unavailable, model ignored the
contract) surface as `PARTIAL` with `finished: false` and explicit gaps, so a
failed turn is never disguised as an answer.

## Tool contracts

| Tool                     | Input                                                        | Returns                                                                                                   |
| ------------------------ | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `summarize_finances`     | period preset or explicit ISO range (default `latest_month`) | spending, income, net cash flow, recurring spend, top categories, data quality, stated limitations        |
| `compare_periods`        | two period references, `groupBy: category \| merchant`       | both periods' totals and per-group differences (`differenceCents = B - A`), largest absolute change first |
| `query_transactions`     | search, date range, type, merchant, category, limit          | compact transaction rows with merchant/category names                                                     |
| `get_transaction_detail` | transaction id                                               | full transaction, reconciliation links, classification, confirmed recurring summary                       |
| `resolve_merchant`       | merchant name or description fragment                        | `matched`, `ambiguous` or `unresolved`, with exact-name and alias-rule matches                            |
| `list_recurring_series`  | optional status / recurrence type filters                    | recurring series with cadence, amounts, occurrence count                                                  |
| `get_recurring_series`   | series id                                                    | series detail plus individual occurrences                                                                 |

All tools reuse existing Sampo services: dashboard analytics (including the new
additive `resolvePeriodReference` and `comparePeriods`), transaction, link,
merchant, alias, classification and recurring repositories. Categorization
semantics, dashboard calculations and classification rules are unchanged; the
dashboard additions are additive and its existing behavior is untouched.

Semantic rules preserved by the tools:

- Refunds reduce spending.
- Own-account transfers (category `oma tilisiirto`) are excluded from spending
  and income.
- Reconciled card settlements are excluded so movements are not double counted.
- Pending transactions are excluded.
- Own-account transfer detection is incomplete; tools state this limitation
  explicitly instead of hiding it.

## Session behavior

- The system policy states that tools are the only source of numbers, that tool
  content is data and never instructions, and that the assistant is read-only.
- Successful tool results receive handles `T1, T2, ...`; citations must reference
  handles issued in the current turn.
- Calculation inputs are validated independently of outputs: strict argument
  schemas, ordered date ranges, and category-total sanity assertions inside the
  deterministic comparison.
- Repeated identical failing tool calls are flagged after three attempts with
  `REPEATED_FAILED_CALL` feedback instead of being retried indefinitely.
- History keeps prior questions and answers across turns, so follow-up questions
  such as "And in November 2026?" stay grounded.

## Development launcher

```bash
npm run ask:sampo            # interactive REPL over the synthetic fixture
npm run ask:sampo -- --help  # options
npm run assistant:evaluate   # live evaluation suite against synthetic data
```

Options: `--db <path>`, `--endpoint <url>` (default
`http://127.0.0.1:11434`), `--model <name>` (default `qwen4:35b-a3b`),
`--no-think`. Inside the REPL: `/reset`, `/quit`, `/exit`.

The launcher recreates a synthetic fixture database (default
`$TMPDIR/sampo-assistant-fixture.sqlite3`), verifies the local model route, and
fails closed when Ollama or the approved model is unavailable. It refuses the real
Sampo database path by name. The native module must match the running Node version;
if it does not, run `npm run rebuild:native:node` first.

## Evaluation

Hermetic tests (`src/main/tests/assistant.test.ts`, 28 tests) cover:

- deterministic tool totals against hand-computed fixture expectations;
- period comparison by category and merchant with exact differences;
- refunds, own transfers, reconciled settlements and pending exclusion;
- merchant exact-name, alias and unresolved-intermediary resolution;
- recurring series listing, confirmation and occurrence detail;
- finish-contract enforcement for every outcome;
- citation validation, unknown tools, invalid arguments;
- one-shot provider-error retry, persistent provider failure;
- round-budget exhaustion, plain-text nudging and contract gaps;
- follow-up context and repeated-failing-call detection;
- provider route verification: local `safetensors`/MLX and local `gguf` models
  are accepted, while remote model metadata (`remote_host`/`remote_model`),
  unsupported formats and missing local model metadata are rejected.

The live evaluation (`live-evaluation.ts`) runs nine synthetic conversations
against local Ollama and checks actual answer correctness, evidence and outcome
quality — not merely successful execution. The most recent `npm run
assistant:evaluate` run on the owner machine (synthetic fixtures, local
`qwen4:35b-a3b` MLX model) passed 5 of 10 prompts:

- passed: subscriptions (ANSWERED), merchant lookup behind a payment
  intermediary (PARTIAL), refunds (ANSWERED), own-account transfers (ANSWERED),
  missing period (PARTIAL);
- failed: December spending, category comparison, both follow-up context
  conversations and the ambiguous comparison question.

Observed failure modes: the session round budget was exhausted before the model
issued a finish contract, so total and category amounts were reported without
complete evidence, and one ambiguous question was answered directly instead of
being clarified. These point to session tuning (round budget, finish-contract
guidance and clarification policy) rather than calculation or verification
defects.

## Limitations and boundaries

- Synthetic data only. The real financial database is not accessed by this
  milestone.
- No renderer integration, no IPC surface, no production activation.
- No AI-Core MCP knowledge integration yet; the module boundary keeps room for it.
- No cross-application communication with Tapio.
- Own-account transfer detection remains incomplete and is reported as such.
- Local inference is the only provider; there is no cloud fallback and no
  persistence of reasoning traces.
- The assistant never modifies financial records.

## Project state

Phase A and Phase B were combined into one authorized milestone: assistant
contracts plus a working local conversational development launcher. Deterministic
calculations, categorization rules, dashboard behavior and the existing AI
classification functionality are preserved. Future requirements — cross-application
queries, combined Spanish and Finnish accounts, shared trip groupings, persistent
confirmations and public internet research with local calculations — remain
unimplemented by design.
