# Ask Sampo — conversational financial assistant

Ask Sampo is the first conversational layer over Sampo's own deterministic financial
records. It answers natural-language questions about income, spending, categories,
merchants, refunds, transfers and recurring payments, and it does so without ever
letting a model perform authoritative financial calculations.

This milestone ships the assistant core, a local inference boundary and a
reproducible development launcher. The launcher runs over a synthetic fixture
database by default and can additionally run over the real Sampo database in an
explicitly selected, read-only supervised mode. The most recent milestone adds
the graphical Ask Sampo interface: an "Ask Sampo" view in the existing
application navigation, backed by the same assistant core, deterministic
tools, local Ollama adapter and knowledge boundary through narrow, typed IPC
contracts.

The latest milestone adds an optional, revocable AI-Core knowledge integration:
when explicitly enabled, the assistant can combine authoritative Sampo records
with AI-Core's historical knowledge (merchant identities, receipts, previous
investigations, payment-intermediary relationships and missing documents)
through AI-Core's existing MCP knowledge service. Knowledge explains Sampo
records; it never changes them.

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
- `knowledge.ts` — the AI-Core knowledge boundary. It resolves trusted
  application configuration from environment variables outside Git, verifies
  the MCP tool contracts before exposing anything, and maps every outcome to a
  named gap code (`KNOWLEDGE_NOT_CONFIGURED`, `KNOWLEDGE_SERVICE_UNAVAILABLE`,
  `KNOWLEDGE_ACCESS_DENIED`, `KNOWLEDGE_CONTRACT_MISMATCH`). Access is
  read-only, scoped to the configured personal-finance domains, revalidated
  per request, and invalidated by a configuration-hash change. Results are
  filtered to the configured domains; the boundary never touches AI-Core's
  database or knowledge files directly.
- `knowledge-client.ts` — a vendored copy of AI-Core's TypeScript MCP client
  (`mcp/clients/knowledge_client.ts`), kept in-tree so Sampo stays
  self-contained; it speaks the same stdio MCP protocol to
  `<repo>/mcp/server.py`.
- `knowledge-fixture.ts` — a synthetic knowledge store (evidence sources,
  relationships, facts, discovery targets, investigations, missing documents,
  and its own revocable permission grant) used by hermetic and live synthetic
  knowledge evaluations without touching the real knowledge store.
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

### Knowledge tool contracts (optional, read-only)

These tools are registered only when the knowledge integration is explicitly
enabled and its configuration and contracts verify. Every tool is read-only,
returns untrusted knowledge content bounded by the configured personal-finance
scope, and fails closed with a named gap code instead of falling back to any
other source.

| Tool                              | Input                                                                 | Returns                                                                           |
| --------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `knowledge_search`                | core search terms, optional domain/type/date/amount filters and limit | personal-finance knowledge records with citations, filtered to configured domains |
| `knowledge_get_fact`              | fact id                                                               | one fact with verification status, validity, domains and references               |
| `knowledge_get_evidence`          | source id                                                             | one evidence source with bounded supporting text                                  |
| `knowledge_lookup_entity`         | merchant/entity name, optional limit                                  | merchant, alias and intermediary candidates with their basis                      |
| `knowledge_get_investigations`    | transaction reference or free text, optional limit                    | previous investigations; proposed links stay machine-proposed                     |
| `knowledge_get_missing_documents` | optional search terms and limit                                       | known evidence gaps; not verified absence                                         |

Semantic rules enforced by the knowledge boundary:

- Several supporting documents for one purchase are never treated as multiple
  expenses.
- A payment intermediary never establishes the merchant identity behind it;
  uncertain identities surface as evidence-backed alternatives or a targeted
  clarification.
- Confirmed relationships, machine proposals and unresolved ambiguity are
  reported as distinct states.
- Denied, empty or unavailable knowledge is missing evidence, not verified
  absence.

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
  Each potential duplicate carries the other series' recorded amount range and
  whether the two ranges overlap, so a likely price change over time can be
  distinguished from two separate subscriptions. Answers lead with the direct
  answer and note the possible duplication as a caveat rather than making the
  whole answer conditional on confirmation.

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
- The policy also states that knowledge tools explain Sampo records but never
  change them; candidate links and knowledge gaps stay separate from verified
  decisions; several supporting documents are not multiple expenses; an
  intermediary never establishes merchant identity; and denied, empty or
  unavailable knowledge is missing evidence rather than verified absence, with
  at most one `knowledge_search` retry using fewer terms.
- History keeps prior questions and answers across turns, so follow-up questions
  such as "And in November 2026?" stay grounded.

## Knowledge permissions and boundaries

The knowledge integration is off unless both environment variables are set, and
fails closed on anything unexpected:

- Trusted configuration lives outside Git: `SAMPO_AI_CORE_MCP_CONFIG` points to
  `~/.ai-core/mcp/sampo.json` and `SAMPO_AI_CORE_REPO` points to the AI-Core
  checkout. The caller identity ("sampo"), allowed operations
  (`["search"]`) and allowed domains (`["personal-finance"]`) come from that
  file, never from the repository or model input.
- Access is governed by a dedicated, revocable permission grant in
  `~/Personal-Knowledge/permissions/sampo.jsonl`
  (`grant-sampo-dev-001`): personal-finance scope, search-only, expiring.
  Revoking the grant denies every subsequent knowledge call.
- The MCP server's tool list is contract-verified before any tool is exposed
  (exact tool names, `additionalProperties: false`, required arguments and
  field types); drift surfaces as `KNOWLEDGE_CONTRACT_MISMATCH` and the
  integration stays closed.
- Every request revalidates the grant and the configuration hash; a changed
  configuration invalidates the integration with `KNOWLEDGE_ACCESS_DENIED`.
  Results, entities and merchant targets are filtered to the configured
  domains.
- There is no direct access to AI-Core's database or knowledge files, no cloud
  disclosure and no fallback: an unavailable service produces
  `KNOWLEDGE_SERVICE_UNAVAILABLE` and the financial tools continue
  unchanged.

## Integrated Ask interface

The application now contains an "Ask Sampo" navigation entry that opens a
conversational view over the same assistant core used by the development
launcher. The rest of the application is unchanged.

- Main process: `src/main/assistant/assistant-service.ts` owns the assistant
  lifecycle (`AssistantService`). It lazily verifies the local model route,
  reports local model and AI-Core knowledge availability, enforces a single
  in-flight question per session, validates the question with Zod, and
  supports cancellation and reset. Privileged operations stay in the main
  process; the renderer never touches the database, the model or the
  knowledge service directly.
- IPC: four narrow channels (`sampo:assistant:status`,
  `sampo:assistant:ask`, `sampo:assistant:cancel`,
  `sampo:assistant:reset`) with shared Zod-validated DTOs in
  `src/shared/dtos.ts`. The preload exposes only `status`, `ask`, `cancel`
  and `reset`; there is no write or execute surface. Answers, citations and
  their navigation targets are typed DTOs, not free-form strings.
- Renderer: `src/renderer/src/views/AskView.vue` with a small in-memory
  Pinia store (`src/renderer/src/stores/assistant.ts`). Nothing is persisted
  and no conversation content is logged.

Interface behaviour:

- A compact status strip shows local model availability and AI-Core
  knowledge status; unavailable services are named without cluttering the
  view.
- Conversations show user and assistant turns, the outcome badge
  (ANSWERED / PARTIAL / ALTERNATIVES / CLARIFICATION), a cancellation badge
  when relevant, round and tool-call counts, clarification questions, gaps,
  and evidence citations. Citations with a supported target offer a button
  that navigates to the filtered Transactions or Recurring view.
- While a question is in flight, a "Thinking… Ns" status with a Cancel
  button is shown. "New conversation" is always available: it stops any
  in-flight question, clears the conversation and the assistant session
  context, and a late answer from a superseded question can never appear in
  a new conversation.
- Model output is rendered as plain text with `pre-wrap`; there is no HTML
  rendering, so instructions embedded in retrieved documents or model output
  are displayed, never executed.
- The assistant remains read-only: the view cannot change financial
  records, write knowledge or fall back to a cloud provider.

To try it, run `npm run dev` (against the usual development database
selection) and open the "Ask Sampo" navigation entry. The interface uses the
same environment as the application; enabling AI-Core knowledge in the GUI
follows the same explicit configuration as the launcher
(`SAMPO_AI_CORE_MCP_CONFIG` and `SAMPO_AI_CORE_REPO`).

## Development launcher

```bash
npm run ask:sampo                          # interactive REPL over the synthetic fixture
npm run ask:sampo -- --real-data           # interactive REPL over the real database (read-only)
npm run ask:sampo -- --help                # options
npm run assistant:evaluate                 # live evaluation suite against synthetic data
npm run assistant:evaluate:real            # live evaluation suite against the real database
```

Options: `--real-data`, `--knowledge`, `--db <path>`, `--endpoint <url>` (default
`http://127.0.0.1:11434`), `--model <name>` (default `qwen4:35b-a3b`),
`--think` (enable model thinking output; off by default). Inside the REPL:
`/reset`, `/quit`, `/exit`.

The REPL also processes piped input (for example a script of questions on
stdin) and ends cleanly when the input stream closes.

Knowledge activation (all of it explicit):

```bash
# Interactive session with AI-Core knowledge, over the real database:
SAMPO_AI_CORE_MCP_CONFIG=$HOME/.ai-core/mcp/sampo.json \
SAMPO_AI_CORE_REPO=$HOME/Developer/AI-Core \
  npm run ask:sampo -- --knowledge --real-data

# Interactive session with AI-Core knowledge, over the synthetic fixture:
SAMPO_AI_CORE_MCP_CONFIG=$HOME/.ai-core/mcp/sampo.json \
SAMPO_AI_CORE_REPO=$HOME/Developer/AI-Core \
  npm run ask:sampo -- --knowledge
```

Without `--knowledge` (or without both environment variables) the assistant
behaves exactly as before: financial tools only, local inference only. A
missing or broken knowledge configuration is disclosed as a named gap and the
session continues without it; it never falls back to another source.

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

Hermetic tests (`src/main/tests/assistant.test.ts`, 41 tests, plus
`src/main/tests/assistant-knowledge.test.ts`, 22 tests) cover:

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
- knowledge settings resolution (unconfigured, partial, malformed and valid
  configurations), MCP contract verification with four drift rejections,
  envelope and error mapping, transport failure handling, out-of-scope domain
  refusal without a gateway call, single-domain injection, configuration-hash
  invalidation and domain filtering that keeps multi-domain records intact;
  registry registration of the six knowledge tools and session flows for
  knowledge results with citations, denial reporting and the protocol constant.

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

The AI-Core knowledge milestone extended both live suites. The synthetic
evaluation gained six knowledge conversations (seven prompts) run against a
synthetic knowledge fixture with its own revocable grant — the real knowledge
store is never touched — covering merchant identity, one purchase supported by
two documents, missing documents, previous investigations, a grounded
two-turn follow-up, and permission revocation (which must surface as
`KNOWLEDGE_ACCESS_DENIED`). The most recent synthetic run passed 23 of 23
prompts (average 9 seconds per prompt).

The real-data evaluation gained five knowledge conversations (six prompts) run
against the real trusted configuration with eligible real records:
merchant identification, receipt retrieval, missing documents, previous
investigations and a two-turn follow-up. The most recent real-data run
reported 20 passed, 0 failed and 3 honest skips (no refunds, no unidentified
merchant, no gap month), with aggregate output only. Most knowledge answers
are legitimately `PARTIAL`: the real personal-finance knowledge currently
holds evidence sources and missing-document records but no facts or entities
yet, so gaps are expected rather than failures.

## Limitations and boundaries

- Synthetic data is the default. The real database is accessed only through the
  explicitly selected read-only supervised mode.
- No renderer integration, no IPC surface, no production activation.
- No cross-application communication with Tapio.
- Knowledge access is search-only and read-only; there are no
  knowledge-writing tools, no Gmail collection and no cross-application
  transaction queries.
- The real personal-finance knowledge currently contains evidence sources and
  missing-document records but no confirmed facts or entities yet, so
  merchant-identity answers may legitimately be partial. Service-unavailable
  and revocation handling is covered hermetically; live revocation of the real
  grant was not performed during this milestone.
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

The AI-Core knowledge integration milestone adds the optional knowledge
boundary described above: a dedicated revocable grant, contract-verified
read-only MCP tools scoped to personal finance, and evaluation coverage for
merchant identity, receipts, investigations, missing documents, follow-ups and
revocation. Sampo remains responsible for all transaction records,
classifications and deterministic calculations; knowledge content explains but
never changes them.

The integrated Ask interface milestone adds the graphical Ask Sampo view
described above: shared IPC channels and DTOs, an `AssistantService` in the
main process, a typed preload surface and a read-only conversational view in
the existing navigation, with cancellation, status disclosure, evidence
citation navigation and safe plain-text rendering. It reuses the existing
assistant core unchanged and leaves all other application behaviour,
dashboard calculations and categorization rules untouched.

A post-interface owner-testing round hardened the conversational surface:
the launcher REPL processes piped input and ends cleanly on input-stream
close; recurring duplicate analysis carries amount ranges and overlap so a
price change can be distinguished from two subscriptions, and answers lead
with the direct answer before noting possible duplication; and the
"New conversation" control now works while a question is in flight,
stopping the pending question so a superseded answer can never appear in a
new conversation. Deterministic financial calculations, dashboard behaviour
and categorization rules are unchanged.
