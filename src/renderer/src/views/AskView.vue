<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import type { AssistantCitationDto, AssistantCitationNavigationDto } from '../../../shared/dtos'
import { useAssistantStore } from '../stores/assistant'

const assistant = useAssistantStore()
const router = useRouter()
const question = ref('')
const elapsedSeconds = ref(0)
let elapsedTimer: ReturnType<typeof setInterval> | undefined
let elapsedStart = 0

const exampleQuestions = [
  'How much did I spend last month?',
  'Compare this month with last month.',
  'Which subscriptions do I have?',
  'Who is the merchant behind this payment?'
]

const modelStatus = computed(() => assistant.status?.model)
const knowledgeStatus = computed(() => assistant.status?.knowledge)
const canSend = computed(() => question.value.trim().length > 0 && !assistant.busy)

onMounted(async () => {
  await assistant.loadStatus()
})

onBeforeUnmount(() => stopElapsedTimer())

function startElapsedTimer(): void {
  elapsedStart = Date.now()
  elapsedSeconds.value = 0
  elapsedTimer = setInterval(() => {
    elapsedSeconds.value = Math.round((Date.now() - elapsedStart) / 1000)
  }, 1000)
}

function stopElapsedTimer(): void {
  if (elapsedTimer) clearInterval(elapsedTimer)
  elapsedTimer = undefined
}

async function send(): Promise<void> {
  const trimmed = question.value.trim()
  if (!trimmed || assistant.busy) return
  question.value = ''
  startElapsedTimer()
  try {
    await assistant.ask(trimmed)
  } finally {
    stopElapsedTimer()
  }
}

async function cancel(): Promise<void> {
  await assistant.cancel()
}

async function startNewConversation(): Promise<void> {
  question.value = ''
  stopElapsedTimer()
  await assistant.reset()
}

function useExample(example: string): void {
  question.value = example
}

function outcomeClass(outcome: string): string {
  if (outcome === 'ANSWERED') return 'badge badge-good'
  if (outcome === 'PARTIAL') return 'badge badge-warning'
  return 'badge'
}

function citationTarget(citation: AssistantCitationDto): { label: string; to: string } | null {
  const navigation = citation.navigation
  if (!navigation) return null
  return navigationRoute(navigation)
}

function navigationRoute(navigation: AssistantCitationNavigationDto): {
  label: string
  to: string
} | null {
  if (navigation.kind === 'recurring') {
    return { label: 'Open Recurring', to: '/recurring' }
  }
  const query = navigation.query
  const params = new URLSearchParams()
  if (query.dateFrom) params.set('dateFrom', query.dateFrom)
  if (query.dateTo) params.set('dateTo', query.dateTo)
  if (query.merchantId) params.set('merchantId', query.merchantId)
  const suffix = params.toString()
  return {
    label: 'Open in Transactions',
    to: suffix ? '/transactions?' + suffix : '/transactions'
  }
}

async function openCitation(citation: AssistantCitationDto): Promise<void> {
  const target = citationTarget(citation)
  if (target) await router.push(target.to)
}
</script>

<template>
  <section class="view-stack ask-view" :aria-busy="assistant.busy">
    <header class="ask-header">
      <div>
        <h3>Ask Sampo</h3>
        <p class="ask-muted">
          Conversational questions over your own records. Amounts come from Sampo's deterministic
          calculations; the local model only phrases the answer.
        </p>
      </div>
      <div
        class="ask-status-strip"
        role="status"
        :aria-label="assistant.loadingStatus ? 'Checking local services' : 'Local service status'"
      >
        <span v-if="assistant.loadingStatus" class="ask-status-item">Checking services…</span>
        <template v-else-if="modelStatus">
          <span class="ask-status-item" :class="{ 'ask-status-bad': !modelStatus.available }">
            <span aria-hidden="true">{{ modelStatus.available ? '●' : '○' }}</span>
            Local model {{ modelStatus.available ? 'ready' : 'unavailable' }}
          </span>
          <span
            v-if="!modelStatus.available && modelStatus.reason"
            class="ask-status-item ask-status-bad"
            :title="modelStatus.reason"
          >
            {{ modelStatus.reason }}
          </span>
        </template>
        <template v-if="knowledgeStatus">
          <span
            class="ask-status-item"
            :class="{ 'ask-status-bad': !knowledgeStatus.enabled }"
            :title="knowledgeStatus.reason"
          >
            <span aria-hidden="true">{{ knowledgeStatus.enabled ? '●' : '○' }}</span>
            AI-Core knowledge {{ knowledgeStatus.enabled ? 'enabled' : 'off' }}
          </span>
        </template>
      </div>
    </header>

    <p v-if="assistant.error" class="error-message" role="alert">{{ assistant.error }}</p>

    <div v-if="assistant.messages.length === 0" class="panel ask-empty">
      <h3>Start a conversation</h3>
      <p>
        Ask about spending, income, categories, merchants, refunds, transfers or recurring payments.
        Follow-up questions keep the context of the previous answer.
      </p>
      <div class="button-row ask-examples">
        <button
          v-for="example in exampleQuestions"
          :key="example"
          type="button"
          class="secondary-button"
          @click="useExample(example)"
        >
          {{ example }}
        </button>
      </div>
    </div>

    <ol v-else class="ask-conversation" aria-label="Conversation">
      <li
        v-for="message in assistant.messages"
        :key="message.id"
        class="ask-message"
        :class="'ask-message-' + message.role"
      >
        <p class="ask-message-role">{{ message.role === 'user' ? 'You' : 'Ask Sampo' }}</p>
        <div class="ask-message-body">
          <p class="ask-message-text">{{ message.text }}</p>
          <template v-if="message.answer">
            <div class="ask-message-meta">
              <span :class="outcomeClass(message.answer.outcome)">{{
                message.answer.outcome
              }}</span>
              <span v-if="message.answer.cancelled" class="badge badge-warning">cancelled</span>
              <span class="ask-muted">
                {{ message.answer.rounds }} round{{ message.answer.rounds === 1 ? '' : 's' }} ·
                {{ message.answer.toolCallCount }} tool call{{
                  message.answer.toolCallCount === 1 ? '' : 's'
                }}
              </span>
            </div>
            <p v-if="message.answer.clarificationQuestion" class="ask-clarification">
              {{ message.answer.clarificationQuestion }}
            </p>
            <div v-if="message.answer.gaps.length > 0" class="ask-gaps">
              <p class="ask-muted">Gaps</p>
              <ul>
                <li v-for="gap in message.answer.gaps" :key="gap">{{ gap }}</li>
              </ul>
            </div>
            <div v-if="message.answer.citations.length > 0" class="ask-citations">
              <p class="ask-muted">Evidence</p>
              <ul>
                <li v-for="citation in message.answer.citations" :key="citation.handle">
                  <span class="ask-citation">
                    <strong>{{ citation.handle }}</strong>
                    <span class="ask-muted">{{ citation.tool }}</span>
                    <button
                      v-if="citationTarget(citation)"
                      type="button"
                      class="secondary-button"
                      @click="openCitation(citation)"
                    >
                      {{ citationTarget(citation)?.label }}
                    </button>
                  </span>
                </li>
              </ul>
            </div>
          </template>
        </div>
      </li>
    </ol>

    <p v-if="assistant.busy" class="status-message" role="status">
      Thinking… {{ elapsedSeconds }}s
      <button type="button" class="secondary-button" @click="cancel">Cancel</button>
    </p>

    <form class="ask-composer panel" @submit.prevent="send">
      <label for="ask-question" class="sr-only">Question for Ask Sampo</label>
      <textarea
        id="ask-question"
        v-model="question"
        rows="3"
        placeholder="Ask about your finances…"
        :disabled="assistant.busy"
        @keydown.enter.exact.prevent="send"
      ></textarea>
      <div class="button-row">
        <button type="submit" :disabled="!canSend">Send</button>
        <button
          type="button"
          class="secondary-button"
          :disabled="assistant.busy"
          @click="startNewConversation"
        >
          New conversation
        </button>
      </div>
    </form>
  </section>
</template>
