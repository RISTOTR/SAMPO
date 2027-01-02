import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { AssistantAnswerDto, AssistantStatusDto } from '../../../shared/dtos'
import { errorMessage, unwrapResult } from './api-result'

export type AskMessage = {
  id: number
  role: 'user' | 'assistant'
  text: string
  answer?: AssistantAnswerDto
}

// The conversation stays in memory for the lifetime of the view; nothing is
// persisted and no conversation content is logged.
export const useAssistantStore = defineStore('assistant', () => {
  const messages = ref<AskMessage[]>([])
  const status = ref<AssistantStatusDto | null>(null)
  const busy = ref(false)
  const loadingStatus = ref(false)
  const error = ref<string | null>(null)
  let nextId = 1
  // Each reset invalidates any in-flight question so a late answer from a
  // previous conversation can never appear in a new one.
  let generation = 0

  async function loadStatus(): Promise<void> {
    loadingStatus.value = true
    try {
      status.value = unwrapResult(await window.sampo.assistant.status())
    } catch (caught) {
      status.value = null
      error.value ??= errorMessage(caught)
    } finally {
      loadingStatus.value = false
    }
  }

  async function ask(question: string): Promise<void> {
    const trimmed = question.trim()
    if (!trimmed || busy.value) return
    busy.value = true
    error.value = null
    const askedGeneration = generation
    messages.value.push({ id: nextId++, role: 'user', text: trimmed })
    try {
      const answer = unwrapResult(await window.sampo.assistant.ask({ question: trimmed }))
      if (askedGeneration === generation) {
        messages.value.push({ id: nextId++, role: 'assistant', text: answer.answer, answer })
      }
    } catch (caught) {
      if (askedGeneration === generation) error.value = errorMessage(caught)
    } finally {
      if (askedGeneration === generation) busy.value = false
    }
  }

  async function cancel(): Promise<void> {
    if (!busy.value) return
    try {
      await window.sampo.assistant.cancel()
    } catch {
      // Cancellation is best-effort; the pending answer still resolves.
    }
  }

  async function reset(): Promise<void> {
    generation += 1
    busy.value = false
    messages.value = []
    error.value = null
    try {
      // Stopping the current conversation also stops any in-flight question.
      await window.sampo.assistant.cancel()
      await window.sampo.assistant.reset()
    } catch (caught) {
      error.value = errorMessage(caught)
    }
  }

  return { messages, status, busy, loadingStatus, error, loadStatus, ask, cancel, reset }
})
