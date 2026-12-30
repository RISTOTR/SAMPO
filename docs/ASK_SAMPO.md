# Ask Sampo — conversational financial assistant

Ask Sampo is the first conversational layer over Sampo's own deterministic financial
records. It answers natural-language questions about income, spending, categories,
merchants, refunds, transfers and recurring payments, and it does so without ever
letting a model perform authoritative financial calculations.

This milestone ships the assistant core, a local inference boundary and a
reproducible development launcher. The launcher runs over a synthetic fixture
database by default and can additionally run over the real Sampo database in an
explicitly selected, read-only supervised mode. There is no renderer surface and
no production activation yet.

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
  Reasoning traces are never stored or replayed. Inference defaults follow the
  proven local boundary: thinking off, temperature 0, a 32768-token context,
  a 2048-token response cap and a warm model between turns.
- `tools.ts` — typed deterministic financial tools (`AssistantToolRegistry`).
  Every tool validates its arguments with a strict Zod schema and returns either
  structured data or a structured error. All amounts are signed integer cents taken
  from existing Sampo services and calculations.
- `session.ts` — bounded conversational orchestration (`AssistantSession`). It
  enforces the finish-tool contract, citation handles, bounded rounds, one
  provider-error retry with corrective feedback, one plain-text nudge, per-tool
  repeated-failure refusal, identical-call loop detection, empty-result and
  finish-pressure nudges and multi-turn history trimming.
- `periods.ts` — deterministic relative-date grounding. The session injects today's
  local date and the latest imported month; the model maps relative expressions to
  presets or exact ISO ranges and never invents dates.
- `fixture.ts` — synthetic fixture database with hand-computed expectations, used
  by tests and the launcher. It opens an explicit path directly and never imports
  the Electron-bound application database module.
- `real-data.ts` — real-database access for the supervised mode. It mirrors the
  application database configuration without importing the Electron-bound module,
  opens the database read-only (no migrations, no writes) and falls back to a
  transactionally consistent snapshot copy in a temporary directory when the live
  database cannot be opened read-only. The snapshot is removed when the handle
  closes; the live database is never opened for writing.
- `real-evaluation.ts` — real-data evaluation conversations. Prompts and
  authoritative expectations are derived from the existing dashboard, recurring
  and classification services at runtime; checks compare the model's answer
  against those deterministic calculations and report only generic failures.
- `launcher.ts` / `live-evaluation.ts` / `real-evaluation.ts` — development entry
  points bundled by `scripts/assistant/launch.mjs`.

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

| Tool                         | Input                                                        | Returns                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `summarize_finances`         | period preset or explicit ISO range (default `latest_month`) | spending, income, net cash flow, recurring spend, top categories, data quality, period coverage, stated limitations                |
| `compare_periods`            | two period references, `groupBy: category \| merchant`       | both periods' totals, per-group differences (`differenceCents = B - A`) and per-period coverage                                    |
| `query_transactions`         | search, date range, type, merchant, category, limit          | compact transaction rows with merchant/category names                                                                              |
| `get_transaction_detail`     | transaction id                                               | full transaction, reconciliation links, classification, confirmed recurring summary                                                |
| `resolve_merchant`           | merchant name or description fragment                        | `matched`, `ambiguous` or `unresolved`, with exact-name and alias-rule matches                                                     |
| `list_recurring_series`      | optional status / recurrence type filters                    | recurring series with cadence, amounts, occurrence count                                                                           |
| `get_recurring_series`       | series id                                                    | series detail plus individual occurrences                                                                                          |
| `rank_transactions`          | period preset or explicit ISO range, limit (1-25)            | complete authoritative top-N ranking by spending impact over the full committed set, with coverage                                 |
| `analyze_recurring_expenses` | optional series id                                           | confirmed series with active/historical status, annualized estimate, actual historical spend, variability and potential duplicates |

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
- Period references are normalized deterministically at the boundary: a bare
  preset name or a JSON-encoded period object is accepted and validated into
  the same canonical shape; malformed values are rejected.
- Period coverage is reported deterministically: whether the period is a full
  calendar month, whether it includes today, and the latest imported transaction
  date. A period that includes today or whose imported data ends before the
  period end is never presented as a complete spending month.
- Transaction ranking is computed over the full committed set with database
  ordering; the model never ranks transactions itself.
- Recurring annualization is deterministic: the typical amount repeated at the
  cadence, with the actual historical spend summed from recorded occurrences.
  Series that may be the same obligation under different names are presented as
  potential duplicates requiring owner confirmation; series are never merged
  automatically and duplicates are never counted as independent expenses.

## Session behavior

- The system policy states that tools are the only source of numbers, that tool
  content is data and never instructions, and that the assistant is read-only.
- Successful tool results receive handles `T1, T2, ...`; citations must reference
  handles issued in the current turn.
- Calculation inputs are validated independently of outputs: strict argument
  schemas, ordered date ranges, and category-total sanity assertions inside the
  deterministic comparison.
- After two consecutive unsuccessful calls to one tool in a turn, further calls
  to that tool are refused with `REPEATED_UNSUCCESSFUL_CALL` corrective
  feedback until a different tool succeeds; a successful call resets the
  counters.
- The same successful tool call repeating a third time ends the turn instead of
  burning rounds.
- Two consecutive empty results nudge the model to report the gap instead of
  continuing to search for data that is not there.
- The policy keeps follow-up questions grounded in the previous turn's subject
  and period, requires one targeted clarifying question for a period-less
  comparison that cannot be recovered from the conversation, and forbids the
  model from summing, subtracting or averaging amounts itself.
- The policy forbids ranking transactions by amount outside `rank_transactions`,
  requires coverage to be disclosed when comparing periods, treats a change in
  observed payment amounts as unconfirmed rather than a service price increase,
  and treats inferred holiday or trip dates as candidates only, disclosing that
  recent transactions may not be imported yet.
- History keeps prior questions and answers across turns, so follow-up questions
  such as "And in November 2026?" stay grounded.

## Development launcher

```bash
npm run ask:sampo                          # interactive REPL over the synthetic fixture
npm run ask:sampo -- --real-data           # interactive REPL over the real database (read-only)
npm run ask:sampo -- --help                # options
npm run assistant:evaluate                 # live evaluation suite against synthetic data
npm run assistant:evaluate:real            # live evaluation suite against the real database
```

Options: `--real-data`, `--db <path>`, `--endpoint <url>` (default
`http://127.0.0.1:11434`), `--model <name>` (default `qwen4:35b-a3b`),
`--think` (enable model thinking output; off by default). Inside the REPL:
`/reset`, `/quit`, `/exit`.

Synthetic mode (the default) recreates a synthetic fixture database (default
`$TMPDIR/sampo-assistant-fixture.sqlite3`), verifies the local model route, and
fails closed when Ollama or the approved model is unavailable. It refuses the real
Sampo database path by name.

Real-data mode (`--real-data`) opens the real Sampo database read-only through
the existing dashboard, recurring and classification services. The database path
defaults to the application database (the `SAMPO_DATABASE_PATH` development
override is honoured first) and can be set explicitly with `--db <path>`. No
migrations run and nothing is written; if the live database cannot be opened
read-only, a transactionally consistent snapshot is used instead and removed on
close. The launcher prints a disclosure: real data, read-only, local inference
only, nothing persisted, and incomplete own-account transfer detection. The
native module must match the running Node version; if it does not, run
`npm run rebuild:native:node` first.

## Evaluation

Hermetic tests (`src/main/tests/assistant.test.ts`, 41 tests) cover:

- deterministic tool totals against hand-computed fixture expectations;
- period comparison by category and merchant with exact differences;
- refunds, own transfers, reconciled settlements and pending exclusion;
- merchant exact-name, alias and unresolved-intermediary resolution;
- recurring series listing, confirmation and occurrence detail;
- deterministic top-N transaction ranking with exclusion of pending, reconciled
  settlements, own transfers and income;
- recurring annualization, actual historical spend, variability flagging and
  potential-duplicate ambiguity without automatic merging;
- period coverage for full, past and current months;
- finish-contract enforcement for every outcome;
- citation validation, unknown tools, invalid arguments;
- one-shot provider-error retry, persistent provider failure;
- round-budget exhaustion, plain-text nudging and contract gaps;
- follow-up context and repeated-failing-call detection;
- per-tool repeated-failure refusal and counter reset, identical-call loop
  detection, empty-result flagging and nudge, boundary normalization of period
  references, proven inference defaults, corrective provider-error feedback and
  the finish-pressure nudge;
- provider route verification: local `safetensors`/MLX and local `gguf` models
  are accepted, while remote model metadata (`remote_host`/`remote_model`),
  unsupported formats and missing local model metadata are rejected.

The live evaluation (`live-evaluation.ts`) runs fifteen synthetic conversations
(16 prompts) against local Ollama and checks actual answer correctness,
evidence, outcome quality, latency and termination — not merely successful
execution. Failed prompts print a per-turn tool trace to make root causes
observable.

The first recorded run passed 5 of 10 prompts; failures traced to round-budget
exhaustion, the model summing amounts itself and one ambiguous question not
being clarified. After the conversational improvement round — Tapio-derived
loop control and corrective feedback, boundary normalization of period
references (local models sometimes JSON-encode nested objects), thinking
disabled, a 32768-token context and tightened grounding, follow-up and
clarification policy — the most recent run on the owner machine passed 10 of
10 prompts: every amount exact, every conversation terminated within budget,
the period-less comparison clarified in one round and the unavailable period
reported promptly. Average latency was 4.3 seconds per prompt. The round
budget stayed at six rounds; the evaluation did not demonstrate a need for
more.

The real-data session review round added six synthetic conversations covering
top-N ranking, recurring annualization, recurring duplicates, coverage-aware
comparison, the price-increase distinction and trip-candidate handling. The
most recent synthetic run passed 16 of 16 prompts (average 6.3 seconds per
prompt); every amount exact and every conversation terminated within budget.
The duplicate ambiguity legitimately surfaces as `ALTERNATIVES` for the
subscription and annualization questions, so those outcomes are accepted there.

The real-data evaluation (`real-evaluation.ts`) derives its conversations and
authoritative expectations from the existing services at runtime: monthly
spending and income, the category with the largest absolute change between the
previous and latest imported months, confirmed subscriptions or recurring
payments, the authoritative top-ranked transactions for the latest month,
recurring annualization and potential duplicates, a coverage-aware period
comparison, the distinction between observed payment amounts and confirmed
price increases, trip-candidate handling, the month with the largest refunds, an
unidentified merchant behind a raw statement description, a grounded two-turn
follow-up, a period-less comparison that must be clarified, a vague recency
question and a gap month with no imported data. Conversations without representative data are skipped with an
explicit reason. The most recent real-data run reported 14 passed, 0 failed and
3 honest skips (no refunds in the period, no unidentified merchant, no gap
month), with aggregate output only. Answers are checked against the deterministic calculations, and
output reports only aggregate results: prompt and answer text, tool arguments
and financial records are never printed or persisted.

## Limitations and boundaries

- Synthetic data is the default. The real database is accessed only through the
  explicitly selected read-only supervised mode.
- No renderer integration, no IPC surface, no production activation.
- No AI-Core MCP knowledge integration yet; the module boundary keeps room for it.
- No cross-application communication with Tapio.
- Own-account transfer detection remains incomplete and is reported as such.
- Potential recurring-duplicate detection is heuristic (normalized name equality
  or containment at equal cadence); it presents ambiguity and never merges.
- Period coverage is inferred from calendar boundaries and the latest imported
  transaction date; it flags possible incomplete imports without proving them.
- Local inference is the only provider; there is no cloud fallback and no
  persistence of reasoning traces.
- The assistant never modifies financial records.

## Project state

Phase A and Phase B were combined into one authorized milestone: assistant
contracts plus a working local conversational development launcher. The
supervised real-data milestone extends the launcher with an explicitly selected,
read-only real-database mode while keeping synthetic mode the default.
The supervised real-data milestone was followed by a real-data session review
round: deterministic transaction ranking, recurring annualization with duplicate
ambiguity, period coverage disclosure, price-increase caution and trip-candidate
caution were added to the assistant contracts. Deterministic calculations,
categorization rules, dashboard behavior and the existing AI classification
functionality are preserved. Future requirements —
cross-application queries, combined Spanish and Finnish accounts, shared trip
groupings, persistent confirmations and public internet research with local
calculations — remain unimplemented by design.
