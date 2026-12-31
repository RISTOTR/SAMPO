import type { TapioExportResult } from './dtos'
import type {
  ReviewListInputDto,
  ReviewPageDto,
  ReviewAcceptInputDto,
  ReviewMatchingPreviewDto,
  ReviewAcceptMatchingInputDto
} from './dtos'
import type {
  AccountSummaryDto,
  AcceptAiSuggestionInputDto,
  AiConnectionTestDto,
  AiSettingsDto,
  AiSuggestionDto,
  AiSuggestionReviewDto,
  ApiResult,
  ApplyRuleInputDto,
  AssistantAnswerDto,
  AssistantAskInputDto,
  AssistantStatusDto,
  BulkClassificationInputDto,
  BulkClassificationResultDto,
  CategorisationRuleDto,
  CategoryDto,
  ClassificationProposalDto,
  CommittedImportDto,
  CommittedReconciliationDto,
  CreateManualRecurringInputDto,
  CreateAccountInputDto,
  CreateCategoryInputDto,
  CreateMerchantAliasInputDto,
  CreateMerchantInputDto,
  DashboardDataDto,
  DashboardQueryDto,
  ImportBatchSummaryDto,
  ImportPreviewSessionDto,
  ListAiSuggestionsInputDto,
  MatchingClassificationSummaryDto,
  MatchingClassificationSummaryInputDto,
  MerchantAliasDto,
  MerchantDto,
  MerchantListQueryDto,
  OverviewStatsDto,
  ReconciliationCandidateDto,
  ReconciliationPreviewDto,
  RecurringConfirmInputDto,
  RecurringManualPreviewDto,
  RecurringManualPreviewInputDto,
  RecurringRejectInputDto,
  RecurringScanSummaryDto,
  RecurringSeriesDetailDto,
  RecurringSeriesDto,
  RecurringDeleteInputDto,
  RecurringUpdateInputDto,
  ReversedReconciliationDto,
  RuleApplicationPreviewDto,
  RuleInputDto,
  SaveManualAndConfirmMatchesResultDto,
  SaveManualClassificationInputDto,
  SaveOpenAiApiKeyInputDto,
  SettlementSummaryDto,
  SmartClassifyBatchInputDto,
  SmartClassifyInputDto,
  SmartClassifySummaryDto,
  TransactionListQueryDto,
  TransactionPageDto,
  TransactionRowDto,
  UpdateAccountInputDto,
  UpdateAiSettingsInputDto,
  UpdateCategoryInputDto,
  UpdateMerchantAliasInputDto,
  UpdateMerchantInputDto
} from './dtos'

export type AppInfo = {
  name: string
  version: string
  platform: string
  arch: string
}

export type SampoApi = {
  getAppInfo: () => Promise<AppInfo>
  overview: {
    getStats: () => Promise<ApiResult<OverviewStatsDto>>
  }
  accounts: {
    list: () => Promise<ApiResult<AccountSummaryDto[]>>
    create: (input: CreateAccountInputDto) => Promise<ApiResult<AccountSummaryDto>>
    update: (input: UpdateAccountInputDto) => Promise<ApiResult<AccountSummaryDto>>
    deleteUnused: (accountId: string) => Promise<ApiResult<void>>
  }
  imports: {
    selectAndInspect: (accountId: string) => Promise<ApiResult<ImportPreviewSessionDto | null>>
    commitPreview: (sessionId: string) => Promise<ApiResult<CommittedImportDto>>
    discardPreview: (sessionId: string) => Promise<ApiResult<void>>
    list: () => Promise<ApiResult<ImportBatchSummaryDto[]>>
    rollback: (importBatchId: string) => Promise<ApiResult<ImportBatchSummaryDto>>
  }
  transactions: {
    get: (transactionId: string) => Promise<ApiResult<TransactionRowDto>>
    exportForTapio: (input: { transactionIds: string[] }) => Promise<ApiResult<TapioExportResult>>
    list: (query: TransactionListQueryDto) => Promise<ApiResult<TransactionPageDto>>
  }
  dashboard: {
    get: (query?: DashboardQueryDto) => Promise<ApiResult<DashboardDataDto>>
  }
  reconciliation: {
    listUnreconciledSettlements: () => Promise<ApiResult<SettlementSummaryDto[]>>
    findCandidates: (
      settlementTransactionId: string
    ) => Promise<ApiResult<ReconciliationCandidateDto[]>>
    preview: (
      settlementTransactionId: string,
      visaImportBatchId: string
    ) => Promise<ApiResult<ReconciliationPreviewDto>>
    commit: (
      settlementTransactionId: string,
      visaImportBatchId: string
    ) => Promise<ApiResult<CommittedReconciliationDto>>
    reverse: (settlementTransactionId: string) => Promise<ApiResult<ReversedReconciliationDto>>
  }
  categories: {
    list: () => Promise<ApiResult<CategoryDto[]>>
    create: (input: CreateCategoryInputDto) => Promise<ApiResult<CategoryDto>>
    update: (input: UpdateCategoryInputDto) => Promise<ApiResult<CategoryDto>>
    deactivate: (id: string) => Promise<ApiResult<CategoryDto>>
    reactivate: (id: string) => Promise<ApiResult<CategoryDto>>
    deleteUnused: (id: string) => Promise<ApiResult<void>>
  }
  merchants: {
    list: (query?: MerchantListQueryDto) => Promise<ApiResult<MerchantDto[]>>
    create: (input: CreateMerchantInputDto) => Promise<ApiResult<MerchantDto>>
    update: (input: UpdateMerchantInputDto) => Promise<ApiResult<MerchantDto>>
  }
  merchantAliases: {
    list: () => Promise<ApiResult<MerchantAliasDto[]>>
    create: (input: CreateMerchantAliasInputDto) => Promise<ApiResult<MerchantAliasDto>>
    update: (input: UpdateMerchantAliasInputDto) => Promise<ApiResult<MerchantAliasDto>>
    deactivate: (id: string) => Promise<ApiResult<MerchantAliasDto>>
  }
  review: {
    previewMatching: (input: {
      transactionId: string
    }) => Promise<ApiResult<ReviewMatchingPreviewDto>>
    acceptMatching: (input: ReviewAcceptMatchingInputDto) => Promise<ApiResult<number>>
    list: (input: ReviewListInputDto) => Promise<ApiResult<ReviewPageDto>>
    accept: (input: ReviewAcceptInputDto) => Promise<ApiResult<number>>
    reject: (input: { transactionId: string }) => Promise<ApiResult<void>>
  }
  classification: {
    get: (transactionId: string) => Promise<ApiResult<ClassificationProposalDto>>
    saveManual: (
      input: SaveManualClassificationInputDto
    ) => Promise<ApiResult<ClassificationProposalDto>>
    matchingSummary: (
      input: MatchingClassificationSummaryInputDto
    ) => Promise<ApiResult<MatchingClassificationSummaryDto>>
    saveManualAndConfirmMatches: (
      input: SaveManualClassificationInputDto
    ) => Promise<ApiResult<SaveManualAndConfirmMatchesResultDto>>
    previewRule: (input: RuleInputDto) => Promise<ApiResult<RuleApplicationPreviewDto>>
    createRule: (input: RuleInputDto) => Promise<ApiResult<CategorisationRuleDto>>
    applyRule: (input: ApplyRuleInputDto) => Promise<ApiResult<RuleApplicationPreviewDto>>
    bulkUpdate: (
      input: BulkClassificationInputDto
    ) => Promise<ApiResult<BulkClassificationResultDto>>
  }
  rules: {
    list: () => Promise<ApiResult<CategorisationRuleDto[]>>
    activate: (id: string) => Promise<ApiResult<CategorisationRuleDto>>
    deactivate: (id: string) => Promise<ApiResult<CategorisationRuleDto>>
  }
  ai: {
    getSettings: () => Promise<ApiResult<AiSettingsDto>>
    saveOpenAiApiKey: (input: SaveOpenAiApiKeyInputDto) => Promise<ApiResult<AiSettingsDto>>
    deleteOpenAiApiKey: () => Promise<ApiResult<AiSettingsDto>>
    updateSettings: (input: UpdateAiSettingsInputDto) => Promise<ApiResult<AiSettingsDto>>
    testConnection: () => Promise<ApiResult<AiConnectionTestDto>>
    smartClassify: (input: SmartClassifyInputDto) => Promise<ApiResult<SmartClassifySummaryDto>>
    smartClassifyImportBatch: (
      input: SmartClassifyBatchInputDto
    ) => Promise<ApiResult<SmartClassifySummaryDto>>
    listSuggestions: (input?: ListAiSuggestionsInputDto) => Promise<ApiResult<AiSuggestionDto[]>>
    acceptSuggestion: (
      input: AcceptAiSuggestionInputDto
    ) => Promise<ApiResult<AiSuggestionReviewDto>>
    rejectSuggestion: (input: { suggestionId: string }) => Promise<ApiResult<AiSuggestionReviewDto>>
  }
  recurring: {
    scan: () => Promise<ApiResult<RecurringScanSummaryDto>>
    list: () => Promise<ApiResult<RecurringSeriesDto[]>>
    get: (seriesId: string) => Promise<ApiResult<RecurringSeriesDetailDto>>
    confirm: (input: RecurringConfirmInputDto) => Promise<ApiResult<RecurringSeriesDto>>
    reject: (input: RecurringRejectInputDto) => Promise<ApiResult<RecurringSeriesDto>>
    update: (input: RecurringUpdateInputDto) => Promise<ApiResult<RecurringSeriesDetailDto>>
    delete: (input: RecurringDeleteInputDto) => Promise<ApiResult<void>>
    previewManual: (
      input: RecurringManualPreviewInputDto
    ) => Promise<ApiResult<RecurringManualPreviewDto>>
    createManual: (
      input: CreateManualRecurringInputDto
    ) => Promise<ApiResult<RecurringSeriesDetailDto>>
  }
  assistant: {
    status: () => Promise<ApiResult<AssistantStatusDto>>
    ask: (input: AssistantAskInputDto) => Promise<ApiResult<AssistantAnswerDto>>
    cancel: () => Promise<ApiResult<void>>
    reset: () => Promise<ApiResult<void>>
  }
}
