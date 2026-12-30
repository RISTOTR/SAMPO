# Architecture

Current milestone: Phase 8 - Recurring Payments and Subscriptions in progress.

```text
Vue renderer
    -> typed preload API
Electron preload
    -> validated IPC
Electron main process
    ->
Application services
    ->
Import adapters / repositories / SQLite
```

The Electron shell, typed preload API, renderer layout, validation setup, SQLite initialization, migrations, repositories, prepared-import service, EVO/Bankinter Visa XLS importer, EVO/Bankinter account PDF importer, EVO/Bankinter account Excel importer, Visa settlement reconciliation service, account/import/transaction/reconciliation UI, deterministic transaction categorisation, optional AI categorisation suggestions, and deterministic recurring-series candidate detection are implemented. Dashboard charts and monthly analysis are implemented; forecasting and broader AI analysis remain planned.

## Responsibilities

The Vue renderer owns presentation, route state, and user interaction. It must not access Node.js, SQLite, or the filesystem directly.

The preload script exposes narrow typed APIs through `contextBridge`. It must not expose raw `ipcRenderer`, arbitrary channel names, or Node APIs.

The Electron main process owns privileged operations. It creates the browser window, validates IPC senders, rejects permission requests, blocks uncontrolled navigation and new windows, initializes the local SQLite database, and owns filesystem/database access.

## Security Boundary

The BrowserWindow uses `contextIsolation: true`, `nodeIntegration: false`, renderer sandboxing, and enabled web security. The renderer loads local application content only, with local development server access allowed during development.

Shared IPC channel constants live in `src/shared/ipc.ts`. Shared preload API types live in `src/shared/app-info.ts`.

## Local Storage

Financial storage uses local-only SQLite through `better-sqlite3`, installed as an application dependency and used only by Electron main-process modules.

The production database path is `app.getPath('userData')/sampo.sqlite3`. Tests supply explicit temporary database paths and never open the real user database.

Development can override the database path with `SAMPO_DATABASE_PATH` for disposable manual workflow testing. This is a main-process environment override only; the renderer cannot choose database paths. Production builds continue to use `app.getPath('userData')/sampo.sqlite3`.

Database initialization enables foreign keys, applies a busy timeout, uses WAL mode for file-backed application databases, runs forward-only migrations, and closes the connection during application shutdown. Initialization failures are surfaced as typed errors; damaged databases are not silently recreated or deleted.

Local database encryption is not implemented in Phase 1 and remains a future decision.

## Migrations

Migrations are explicit, ordered, numeric, and forward-only. Applied migrations are recorded in `schema_migrations`. A fresh database migrates to the latest supported version. Reopening an up-to-date database does not rerun migrations. Databases with an unknown newer schema version fail safely before modification.

## Import Adapter Architecture

Import adapters are separate modules from the normalised transaction model. Each adapter parses one source format, validates extracted data, reports confidence and errors, and produces a prepared import for the Phase 1 import service.

The prepared-import service validates input, rejects duplicate committed file hashes for the same account, filters overlapping rows by account-scoped stable-fact fingerprint occurrence counts, creates a pending batch, inserts all new transactions in one SQLite transaction, and commits the batch atomically. Startup migrations repair historical committed duplicate fingerprints by keeping the earliest committed occurrence and recalculating import-batch transaction counts. Failed imports leave no partial transactions. When an exact pending movement later appears completed, its existing ID and classification enrichment are preserved, but it moves into the completing import batch with the new source row index. Both batch counts are updated atomically. Preview includes these completions as importable movements; they are not skipped duplicates. This lets the full completed statement reconcile without adding a duplicate transaction or altering links for earlier settled movements. Rolling back the completed batch removes its movements under the existing reconciliation protections.

Rollback is a deliberate operation for committed batches. It deletes imported transactions and related transaction links in one transaction, preserves the import-batch record, sets status to `rolled_back`, records `rolled_back_at`, and resets `transaction_count` to zero.

## EVO Visa XLS Importer

The detected EVO/Bankinter Visa export is a legacy Microsoft Excel BIFF workbook in a CFB/OLE2 container. The importer uses `@e965/xlsx` because built-in parsing is not sufficient for BIFF binary workbooks and the package can read the required legacy `.xls` format without the unfixed advisories reported for the older `xlsx` npm package.

The importer remains main-process/application-layer code only. It exposes no renderer file picker, drag-and-drop, arbitrary parser options, or database CRUD IPC.

Importer operations:

- `canHandle` recognises the supported workbook structure.
- `inspect` returns safe counts and structural warnings without writing to the database.
- `prepare` returns a validated `PreparedImport` and performs no duplicate checks or database writes.

The importer enforces a 5 MB maximum before loading workbook buffers. It stores only the basename as `sourceFileName` and calculates file hashes with the streaming SHA-256 utility.

## EVO Account PDF Importer

The detected EVO/Bankinter account statement is a text-based PDF with repeated page and table headers, separate transaction date and value date columns, reference, description, debit, credit, and resulting balance columns. The importer uses `pdfjs-dist` in the Electron main-process/application layer to extract positioned text items. Direct text extraction is sufficient for the supported format because the statement contains a usable text layer with stable coordinates; OCR is not implemented for this adapter.

PDF-specific code is isolated behind the extraction and account-statement parser modules. It is not exposed to the Vue renderer, preload API, IPC, or the Visa importer. PDF.js is configured for local byte parsing without browser UI extraction, OCR, or remote services.

The parser groups positioned text by page and y-coordinate tolerance, orders each visual row by x-coordinate, reconstructs columns from documented x ranges anchored to the detected table header, and removes repeated headers plus the stable footer band. It recognises opening, carried, and final balance rows internally and does not map them to domain transactions.

The importer validates debit/credit signs and resulting balances in integer cents. Debit rows become negative transaction amounts, credit rows become positive transaction amounts, and balance continuity is validated across page boundaries. Blocking structural, parse, or balance warnings prevent preparation; no partial account PDF import is allowed.

Recognised Visa settlement rows are mapped as `card_settlement`, remain visible, keep `excludedFromSpending: false`, and use `reviewStatus: needs_review`. Settlement exclusion and linking remain deferred to reconciliation.

The account PDF importer enforces a 10 MB maximum before parsing, stores only the basename as `sourceFileName`, and calculates file hashes with the streaming SHA-256 utility.

## EVO Account Excel Importer

The detected EVO/Bankinter account workbook is an Excel file with metadata rows above a movement table. The importer uses `@e965/xlsx` and recognises the source by required Spanish table headers rather than filename extension.

The parser scans workbook sheets for `Fecha contable`, `Fecha valor`, `Descripción`, `Importe`, `Saldo`, and `Divisa`, then parses only rows below the detected table header. Metadata rows and blank rows are ignored. Metadata date ranges are not authoritative and do not filter parsed rows.

The importer maps signed movement amounts, value dates, resulting balances, currencies, and original descriptions into the same normalised current-account transaction model used by the account PDF importer. Recognised Visa settlement rows become `card_settlement`, remain visible, and keep `reviewStatus: needs_review` until explicit reconciliation.

## Visa Settlement Reconciliation

The Phase 4 reconciliation service is main-process/application-layer code. It is not exposed through renderer IPC and does not add a UI.

Reconciliation uses `transaction_links` as the persisted representation. Each included Visa movement gets one directional link:

```text
account settlement transaction -> individual Visa movement
kind = card_settlement
```

The service has three separate operations:

- Candidate discovery is read-only and ranks possible committed Visa batches for one explicit settlement.
- Preview is read-only for one explicit settlement transaction ID and one explicit Visa import-batch ID.
- Commit and reversal are explicit atomic mutations.

Commit requires exact signed integer-cent equality between the settlement amount and the sum of all eligible completed Visa movements from the selected committed Visa batch. Pending Visa movements are counted for preview information but ignored for totals and links. Refunds are positive Visa movements and naturally reduce the signed Visa net amount. There is no tolerance, fuzzy match, subset matching, or automatic reconciliation.

On successful commit, the service creates one `card_settlement` link per included completed Visa movement, sets the settlement `excludedFromSpending: true`, and sets its review status to `confirmed`. Visa movements are not modified. Reversal deletes only the settlement's `card_settlement` links, restores the settlement to `excludedFromSpending: false` and `reviewStatus: needs_review`, and allows later reconciliation again.

Rollback is protected while active card-settlement links involve any transaction in an import batch, either as settlement source or Visa destination. Reconciliation must be reversed before rolling back either side. Historical audit beyond link creation timestamps remains a future enhancement.

## Phase 5 Workflow UI

The first usable workflow is exposed through narrow grouped preload APIs under `window.sampo.accounts`, `window.sampo.imports`, `window.sampo.transactions`, `window.sampo.reconciliation`, and `window.sampo.overview`. The preload does not expose raw `ipcRenderer`, arbitrary channels, SQL, file paths, database paths, importer instances, or native objects.

Renderer requests are validated in the main process with Zod-backed DTO schemas. Responses use explicit camelCase DTOs rather than storage rows. Main-process errors are mapped to stable renderer-safe error codes without stack traces, SQL, native errors, or full file paths.

Native file selection happens only in the main process with Electron's open-file dialog. Import preview sessions are stored only in main-process memory, use unpredictable UUIDs, expire after 30 minutes, store full source paths internally only, and are removed after commit, discard, expiry, or shutdown. The renderer receives only source filenames, inspection summaries, and prepared transaction previews.

Supported Phase 5 account/source combinations are:

```text
current account     -> EVO account PDF or account Excel
credit-card account -> EVO Visa XLS or Bankinter Visa PDF
```

Imports remain all-or-nothing. Preview and inspection do not write to SQLite. Commit revalidates source compatibility and file hash, then uses the existing atomic prepared-import service. Import history supports rollback for unreconciled committed batches and communicates active reconciliation blocking.

The transaction list uses focused repository filtering and pagination with a default page size of 50. Text search is executed in the main-process query against original transaction descriptions and resolved merchant names, and combines with date, category, type, confirmation-state, and pagination filters. The reconciliation review workflow lists card settlements, displays candidate Visa batches, requires explicit preview and confirmation, and supports explicit reversal.

## Phase 6 Categorisation

Categorisation is main-process/application-layer code. Imported transaction facts remain in `transactions`; user-managed enrichment lives in separate classification tables. Renderer APIs are grouped under `window.sampo.categories`, `window.sampo.merchants`, `window.sampo.merchantAliases`, `window.sampo.classification`, and `window.sampo.rules`.

Categories are a two-level tree with seeded default system categories. Merchants are canonical user records. Merchant aliases use deterministic case-insensitive matching with normalised whitespace and supported match kinds: exact, starts-with, and contains. User-provided regular expressions and AI merchant lookup are not implemented.

Rule evaluation is deterministic and read-only until an explicit apply operation. Alias ranking is exact over starts-with over contains, then higher priority. Rule ranking prefers merchant rules over exact description rules, then starts-with, then contains, with priority applied inside each rank. Equal-rank conflicting outputs become `ambiguous` and require review.

Manual classifications are authoritative. Automatic and historical rule application preserve manual rows by default and never changes imported amounts, dates, descriptions, reconciliation links, or import-batch history. After a successful import commit, active rules are evaluated synchronously for the newly inserted transactions; categorisation failures are swallowed so a valid financial import remains committed.

Reconciliation remains independent. Broad description rules do not automatically assign ordinary categories to card settlements or transfers; exact or merchant-targeted rules are required. Reversing reconciliation does not erase classification.

## Deterministic Calculations

Financial totals must be calculated from stored integer-cent amounts and ISO dates. Import, reconciliation, categorisation, and reporting code must keep deterministic rules separate from optional suggestions.

## Phase 7 Smart AI Categorisation

AI categorisation is main-process/application-layer code. Renderer APIs are grouped under `window.sampo.ai`; the preload does not expose raw OpenAI clients, arbitrary provider prompts, API-key readback, file paths, SQL, or a generic URL opener.

The OpenAI API key is stored locally through Electron `safeStorage` in the user-data directory. The renderer can save, delete, and test the key, but it never receives the stored key value.

Provider requests use the OpenAI Responses API with structured JSON output and `store: false`. The bulk classifier sends normalised descriptors, source context, enabled category choices, and optional country/city context. It does not send amounts, balances, account identifiers, transaction dates, source filenames, source paths, statement contents, or database rows. Web search is not attached unless the user enables web lookup.

AI suggestions are persisted separately in `ai_classification_suggestions`. Only suggested fields that still require review appear in active AI review. A populated confirmed field is resolved regardless of whether AI proposes a different value; manual and explicitly AI-confirmed decisions cannot be replaced through stale suggestion actions. Reclassification uses Edit. Partial review leaves the other unresolved field pending. Classification saves supersede fully resolved pending rows, and active-list reads also supersede historical rows with no actionable fields. Historical suggested values are retained; superseded does not mean accepted. The DTO omits resolved fields and the renderer uses those actionability flags. AI generation skips fully resolved transactions and omits confirmed fields from returned suggestions, including when confirmation occurs while a provider request is running. Exact-description learning remains detected/needs-review under current semantics, so it still permits review; confirmed learned/rule classifications do not need AI for resolved fields. AI output never changes imported facts or authoritative financial totals.

## Phase 8 Recurring Detection

Recurring detection is deterministic main-process/application-layer code exposed through `window.sampo.recurring`. It does not call OpenAI and does not use pending AI suggestions as authoritative merchant identity.

The scanner groups committed, non-pending outgoing transactions by confirmed canonical merchant when available, otherwise by exact normalised original description. It does not perform fuzzy merchant merging. Refunds, card settlements, income, and cash withdrawals are excluded from normal recurring expense detection. Duplicate imported occurrences with the same date, normalised description, and signed amount are collapsed before cadence scoring so duplicate imports do not inflate occurrence counts.

Cadence is classified from day intervals with explicit tolerances: monthly 25-35 days, quarterly 75-105 days, and yearly 330-400 days. Two observations create only weak candidates. Three or more observations can become medium or high confidence depending on cadence regularity and amount variability. Amount variability is tracked separately as range relative to median amount, so variable utility bills can still be strong recurring candidates without pretending they are fixed-price subscriptions.

Detected records are candidates until the user confirms them as `subscription`, `recurring_bill`, or `recurring_payment`, or rejects them as `not_recurring`. Users can also create a manual confirmed recurring series from a transaction. Manual creation previews safe historical matches using the same merchant-or-exact-description identity rules, then persists the series with `source = manual`.

Repeated scans are idempotent by stable series key and extend existing confirmed or rejected records instead of recreating duplicate candidates. Rejected exact candidates remain rejected on immediate rediscovery. Manual series remain confirmed and keep the user-selected type, cadence, and display name while scans refresh metrics and linked transactions. Forecasting, upcoming-payment prediction, and fuzzy descriptor merging are intentionally deferred.

## Phase 9 Dashboard Analytics

Dashboard analytics are deterministic main-process/application-layer code exposed through `window.sampo.dashboard`. The renderer does not read SQLite or aggregate raw transactions. `DashboardAnalyticsService` returns one cohesive dashboard DTO containing summary metrics, category spending, merchant spending, monthly trend, biggest category changes, recurring spending, and data-quality indicators.

Dashboard calculations read committed, non-pending transactions only. Spending is reported as a positive value: expenses increase spending, refunds reduce spending, and reconciled card-settlement transactions are excluded so imported Visa purchases and their bank-account settlement are not double-counted. Unreconciled card settlements remain included because Sampo does not yet have authoritative transfer detection for them. Income uses confirmed assignments to the system Income category (stable `income` key) or its subcategories, rather than imported transaction types. Confirmed `Oma tilisiirto` categories (case-insensitive, trimmed name, including children) take precedence even beneath Income: their signed monthly net appears separately as `ownTransferCents` and is excluded from spending and income. Unclassified or unconfirmed incoming movements do not count as income. Card settlements retain their link-based accounting regardless of category. Imported facts are never rewritten by reporting. Net cash flow is derived from income minus dashboard spending under the same double-counting rules.

The default period is the latest imported month with committed data, not necessarily the current calendar month. Month views compare with the immediately previous month. Multi-month presets compare with the previous equally long period. Custom ranges compare with the immediately preceding date range of the same length. Percentage comparisons are omitted when the previous value is zero.

Category analysis uses confirmed category classification; unclassified spending is kept visible as `Unclassified`. Merchant analysis uses confirmed canonical merchants and falls back to the original description when unresolved. Pending AI suggestions never affect dashboard totals. Recurring spending uses only confirmed recurring-series links; candidates and rejected series are ignored. The monthly recurring baseline is approximate and based on confirmed series typical amounts by cadence, so variable bills are not shown as exact fixed forecasts.

Dashboard drill-downs route to the existing Transactions page with date, category, merchant, unclassified, or needs-confirmation query filters. The dashboard does not implement a second transaction table.

### Dashboard presentation and review

`DashboardView` arranges summary values, attention actions, and compact analysis
panels. `MonthlyTrend` renders supplied monthly spending/income/own-transfer aggregates as SVG
bars with a shared zero-inclusive scale, keyboard drill-downs, and a monthly-value
disclosure. Missing calendar months are labelled as having no imported activity.
`CategorySpending` renders sorted CSS bars, retains Unclassified in the collapsed
list, and expands to all active categories. Charts use global dark/light tokens;
no chart dependency or raw transaction aggregation is used in the renderer.

The period DTO additionally carries `latestTransactionDate` within the selected
range and `previousTransactionCount`. Full-period comparisons remain unchanged;
the renderer explains partial-import limitations and suppresses comparisons when
no previous transactions exist. Data quality now includes
`unreconciledSettlementCount`, with an action to Imports' reconciliation panel
that scrolls only the main content container. Recurring baseline values remain
global, approximate, and explicitly distinguished from observed period spending.

Data-quality classification amounts require confirmed categories, matching the
category breakdown. Category and classified-spending percentages permit signed
values outside 0–100 because refunds can produce legitimate negative category
amounts and shares above 100% of net spending. The service checks the exact
category-sum invariant before returning data. Previous-only categories retain a
zero current amount so Biggest changes can show spending that disappeared.
Transactions' Unclassified filter includes missing categories and unconfirmed
classifications. No persistence migration or change to spending arithmetic is
involved. See `DASHBOARD_AUDIT.md` for remaining comparison/drill-down limitations.

## Classification learning and mutation refresh

Exact-description learning reads confirmed classification fields with manual or explicitly accepted AI provenance. Pending AI suggestions and rule-generated detections are not learning examples. Manual examples take precedence over accepted AI examples for each field; conflicting examples at the selected precedence remain ambiguous. Confirming one field does not prevent evaluation of a missing field. A confirmed field remains authoritative, and import-time classification application preserves confirmed rows, including during pending-to-completed promotion.

Persisted `needs_review` detections are displayed as detected rather than authoritative. Local detections still need confirmation, but outrank AI drafts in the consolidated review queue. Transactions reads evaluate classification proposals before DTO mapping; imports do not need to run AI to use learned classifications.

After manual save or AI acceptance, Transactions reloads the transaction page and unresolved AI deltas. AI field acceptance also updates the corresponding open editor field so a later save cannot restore its stale value. Classification and AI stores ignore superseded read responses, and background refreshes preserve mutation errors until the next explicit mutation. Behavioral tests exercise the actual Vue view setup, Pinia stores, and application workflow using synthetic temporary SQLite databases; they do not launch Electron or touch the user database.

## Renderer presentation preferences

A renderer-only Pinia store (`ui-preferences`) persists theme, sidebar collapse, AI-panel collapse, and visible transaction columns under `sampo.ui.v1` in localStorage. Zod validates stored values; invalid settings fall back independently, removed column keys are ignored, and an entirely obsolete column list restores defaults. No financial data, transaction identifiers, IPC, or database changes are involved. If storage is unavailable, controls still work for the current session.

The initial theme follows the OS, with an explicit choice taking precedence afterward. Theme tokens on the document root cover shared shell, forms, tables, status messages, and dialogs, including native control color schemes. The sidebar initially collapses at widths up to 1100px and retains explicit choices; its 72px rail always exposes labelled navigation, expand, and theme controls. Expanded navigation uses 240px (180px in narrow windows).

Transactions defaults to Date, Description, Account, Merchant, Category, Class status, Recurring, and Actions, plus always-visible selection checkboxes. The native Columns disclosure supports keyboard operation, Escape, Show all, and Reset to default. The review panel initially remains expanded for discoverability; collapsing hides its content without changing loading, review, or filtering, and keeps the unresolved count visible. Wide tables scroll within the content area; shared action groups wrap with gaps. These are presentation changes only and do not alter classification, AI lifecycle, recurring detection, financial calculations, or imports/reconciliation.

### Viewport and transaction review presentation

The document, body, and mount node form a full-height clipped outer chain. A `100dvh` flex shell contains a non-shrinking sidebar and a `flex: 1`, `min-width: 0`, `min-height: 0` main region. Main content owns page scrolling; tables own horizontal overflow, with bounded preview tables and dialogs retaining their intentional local scrolling. Main is positioned relative so absolutely positioned screen-reader labels stay within its scrollable area. Without that containing block, these labels extended document scroll height beyond the viewport; native `scrollIntoView` then scrolled the document as well as main, leaving the shell displaced after a form closed.

Editor/recurring panel navigation now changes only main's scrollTop and clamps it to its valid range. Transaction DOM anchors preserve a visible row during list refresh, AI panel changes, and sidebar changes; if that row disappears, the nearest remaining row is used. Closing editor/recurring forms restores the pre-edit anchor. Anchors stay in renderer memory, are discarded after use, and are never stored or logged. No mutation API or classification semantics changed.

Review presentation follows the existing fully-confirmed filter: confirmed status plus authoritative merchant and category. Detected DTO values are not counted as authoritative. Unconfirmed rows use a subtle warm tint and left accent, with labelled ✓/◐/? markers in the always-visible selection cell. Selection and hover override background tint while the review marker remains. Dark surfaces use neutral charcoal levels, with green reserved for accents; light mode retains its existing palette.

### Transactions bulk actions and feedback

Apply to selected keeps its existing manual category/usage/cost/necessity semantics and manual-overwrite protection. The classification store snapshots the request and copies selected IDs into a plain array before the preload/IPC boundary. AI Classify already copies IDs before IPC. Both view handlers now reject empty or in-flight submissions, scope IDs to visible rows, and refresh Transactions and AI suggestions after success. Apply clears successful selections; Classify retains still-visible selections. Filter changes, route query changes, and pagination clear selection, and list replacement removes hidden IDs. Failures retain selection and do not trigger a success refresh.

Transactions feedback is renderer-only. One reusable alert owns each dismissal timer; a presentation component chooses the latest status and retains errors by source. Status messages dismiss after five seconds once submission finishes, with replacement restarting the timer. Errors and active progress never time out. Manual dismissal clears the renderer store message/error only, and unmount cancels timers. Superseded completed statuses are discarded rather than resurfacing later. Alerts wrap and remain near the top of the main scroll area while reviewing lower rows. No backend authority rules or financial behavior changed.

### Consolidated Transactions review

Review Suggestions projects the existing classification state in the main process through narrow `review.list`, `review.accept`, and `review.reject` APIs. It includes local detections, AI drafts, conflicts, and unclassified rows; fully confirmed merchant/category pairs are excluded. The renderer receives pages of at most 100 rows (50 by default) and supports All/Local/AI/Unclassified filters and selected acceptance. Bulk acceptance skips AI fields below the shared high-confidence threshold (90%). Partial acceptance persists only the selected fields and previously confirmed fields. Both editor and queue mutations refresh Transactions and review.

Resolution is field-level: confirmed fields, learned exact description/approved alias, unique historical truncation, deterministic rule, then AI. Historical learning is scoped to account and transaction type. A truncation must contain at least eight normalized characters and at least 60% of the full descriptor, and match exactly one historical descriptor. Exact-alias truncations additionally require confirmed merchant history in that context. Conflicting manual examples remain reviewable and are not sent to AI. Automatic rule detections require review; explicit user rule application retains its confirmation semantics.

Migration 12 adds classification-only rejection records and an AI descriptor cache. Rejection suppresses the rejected local field/value, leaving the transaction unclassified for editing; confirmed fields are never hidden. AI history is retained, with inactive proposals superseded or omitted. Fully resolved confirmations survive restart and teach subsequent identical descriptors locally.

AI runs skip local proposals and conflicts, group unresolved normalized descriptors by account/type, and batch unique inputs. The persistent cache key includes descriptor/context, location/web settings, models, and category choices; changed context or rejection invalidates reuse. Cached results remain drafts and omit confirmed fields when reused. Development-only counters report considered transactions/descriptors, skipped local/manual items, cached rows, unique AI classifications, and actual web requests without descriptions or identifiers. No paid calls are required by tests.

### Bankinter Visa PDF import

`evo-visa-pdf` is a separate main-process adapter over shared positioned PDF extraction. It validates complete page numbering, the observed EUR charges/credits table and exact column totals before producing the existing normalized transaction model. No OCR or external service is used. Migrations 13–14 add the `evo_visa_pdf` batch source and optional original statement movement count, preserving existing batch IDs and foreign keys. Reconciliation accepts complete PDF batches; a PDF batch reduced by deduplication is explicitly blocked from settlement matching. XLS parsing and the cross-format transaction fingerprint are unchanged. Preview retains the original parsed import for commit-time deduplication, so a genuine repeated purchase is not removed by filtering the already-reduced preview a second time.

## Reconciliation review diagnostics

The Imports workflow requests candidate discovery with `includeBlocked: true` so committed
Visa batches that are incomplete, pending-only, already linked, or otherwise ineligible are
visible for diagnosis. Default service discovery still omits incomplete, empty, and already
linked batches. Candidates carry the same blocking reasons as preview; unblocked candidates
rank first. Commit revalidates every condition and still requires an exact signed match.

The UI shows preview warning messages and recovery guidance rather than warning codes or an
unexplained disabled button. Unlinked settlements are labelled “Awaiting matching Visa statement”;
classification confirmation does not resolve reconciliation. Candidate/preview requests clear
stale data, catch errors, and ignore responses belonging to a previous selection. No existing
settlements are automatically confirmed or changed by these diagnostics.

## Transaction editor loading

The classification editor fetches its selected transaction through the narrow
`transactions.get(transactionId)` preload API, with UUID validation in main and a
validated transaction DTO response. It retains that snapshot independently of the
paginated list and AI/review suggestions. “Use transaction description” therefore
works for off-page review items and after list refreshes, including transactions
with no suggestion. Failed fetches do not open an empty editor; obsolete responses
are ignored after switching or closing the editor.

### Accept matching review suggestions

Review Suggestions offers an explicit “Accept matching…” preview and confirmation. It spans all committed imports and dates in the anchor account, independently of visible filters/pagination. Matching uses the normalized exact description (case/whitespace only), currency, transaction type and amount direction. Candidates must have identical proposed merchant/category identities, sources, actionable fields and classification attributes. Conflicts, fully confirmed rows and AI suggestions below the bulk confidence threshold are excluded. It does not approve whole merchant categories or create a broad rule.

The narrow `review.previewMatching` / `review.acceptMatching` IPC APIs validate inputs with Zod. A SHA-256 snapshot fingerprint is rechecked inside the acceptance transaction; changed proposals or membership require a fresh preview. All proposals are resolved before any writes so learning from the first acceptance cannot change later decisions mid-group. Confirmed fields remain authoritative, and the complete group is saved atomically. Preview and acceptance are local and do not call AI providers. Regression tests use synthetic imports and temporary databases.

## Ask Sampo Conversational Assistant

The assistant core lives in `src/main/assistant/` inside the main-process boundary. A provider-neutral model interface is implemented by a local Ollama adapter for `qwen4:35b-a3b` with fail-closed route verification (loopback endpoint, local-only model metadata in `gguf` or `safetensors`/MLX format, non-empty model info, `tools` capability) and no cloud fallback; inference defaults follow the proven local boundary (thinking off, temperature 0, 32768-token context, bounded response, warm model). Typed deterministic tools reuse existing dashboard, transaction, merchant, classification and recurring services; all amounts remain signed integer cents, period references are normalized deterministically at the boundary, and models never perform authoritative calculations. Bounded session orchestration enforces ANSWERED, PARTIAL, ALTERNATIVES and CLARIFICATION outcomes with citation handles, bounded rounds, corrective provider-error feedback, per-tool failure and identical-call loop bounds, empty-result and finish-pressure nudges, and follow-up, grounding and clarification policy. The development launcher runs over a synthetic fixture database by default and can additionally run over the real database in an explicitly selected read-only mode; see [Ask Sampo](ASK_SAMPO.md). Existing categorization, dashboard and AI classification behaviour is unchanged.
