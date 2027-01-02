import { readFileSync } from 'fs'
import { describe, expect, it } from 'vitest'

const appShell = readFileSync('src/renderer/src/App.vue', 'utf8')
const router = readFileSync('src/renderer/src/router/index.ts', 'utf8')
const askView = readFileSync('src/renderer/src/views/AskView.vue', 'utf8')
const assistantStore = readFileSync('src/renderer/src/stores/assistant.ts', 'utf8')
const preload = readFileSync('src/preload/index.ts', 'utf8')
const ipc = readFileSync('src/shared/ipc.ts', 'utf8')
const appInfo = readFileSync('src/shared/app-info.ts', 'utf8')
const mainCss = readFileSync('src/renderer/src/assets/main.css', 'utf8')

describe('Ask Sampo renderer contract', () => {
  it('adds Ask Sampo navigation and route', () => {
    expect(appShell).toContain("path: '/ask', label: 'Ask Sampo'")
    expect(router).toContain("{ path: '/ask', name: 'ask', component: AskView }")
  })

  it('exposes narrow typed assistant IPC methods', () => {
    expect(ipc).toContain("assistantStatus: 'sampo:assistant:status'")
    expect(ipc).toContain("assistantAsk: 'sampo:assistant:ask'")
    expect(ipc).toContain("assistantCancel: 'sampo:assistant:cancel'")
    expect(ipc).toContain("assistantReset: 'sampo:assistant:reset'")
    expect(preload).toContain('assistant: {')
    expect(preload).toContain('status: () => ipcRenderer.invoke(IPC_CHANNELS.assistantStatus)')
    expect(preload).toContain(
      'ask: (input) => ipcRenderer.invoke(IPC_CHANNELS.assistantAsk, input)'
    )
    expect(preload).toContain('cancel: () => ipcRenderer.invoke(IPC_CHANNELS.assistantCancel)')
    expect(preload).toContain('reset: () => ipcRenderer.invoke(IPC_CHANNELS.assistantReset)')
    expect(appInfo).toContain('assistant: {')
    expect(appInfo).toContain(
      'ask: (input: AssistantAskInputDto) => Promise<ApiResult<AssistantAnswerDto>>'
    )
  })

  it('renders model content safely without executing embedded markup', () => {
    expect(askView).not.toContain('v-html')
    expect(askView).not.toContain('innerHTML')
    expect(askView).toContain('{{ message.text }}')
    expect(mainCss).toContain('white-space: pre-wrap')
    expect(mainCss).toContain('.ask-message-text')
  })

  it('supports multi-turn conversation, cancellation and new-conversation controls', () => {
    expect(askView).toContain('assistant.ask')
    expect(askView).toContain('assistant.cancel')
    expect(askView).toContain('assistant.reset')
    expect(askView).toContain('Cancel')
    expect(askView).toContain('New conversation')
    expect(askView).toContain('Thinking')
    expect(assistantStore).toContain('window.sampo.assistant.ask')
    expect(assistantStore).toContain('window.sampo.assistant.cancel')
    expect(assistantStore).toContain('window.sampo.assistant.reset')
    expect(assistantStore).toContain('window.sampo.assistant.status')
  })

  it('keeps the new-conversation control usable while a question is processing', () => {
    const newConversationStart = askView.indexOf('New conversation')
    const buttonStart = askView.lastIndexOf('<button', newConversationStart)
    const buttonBlock = askView.slice(buttonStart, newConversationStart)
    expect(buttonBlock).toContain('startNewConversation')
    expect(buttonBlock).not.toContain('disabled')
  })

  it('invalidates in-flight answers when a conversation is reset', () => {
    expect(assistantStore).toContain('let generation = 0')
    expect(assistantStore).toContain('askedGeneration === generation')
    // Reset cancels any in-flight question before clearing the conversation.
    const resetStart = assistantStore.indexOf('async function reset()')
    const resetBlock = assistantStore.slice(resetStart, resetStart + 400)
    expect(resetBlock).toContain('generation += 1')
    expect(resetBlock).toContain('window.sampo.assistant.cancel()')
  })

  it('shows local model and AI-Core knowledge status', () => {
    expect(askView).toContain('Local model')
    expect(askView).toContain('AI-Core knowledge')
    expect(askView).toContain('modelStatus.available')
    expect(askView).toContain('knowledgeStatus.enabled')
  })

  it('presents outcomes, clarifications, gaps and evidence with navigation', () => {
    expect(askView).toContain('outcomeClass')
    expect(askView).toContain('ANSWERED')
    expect(askView).toContain('PARTIAL')
    expect(askView).toContain('clarificationQuestion')
    expect(askView).toContain('message.answer.gaps')
    expect(askView).toContain('message.answer.citations')
    expect(askView).toContain('citationTarget')
    expect(askView).toContain('/transactions?')
    expect(askView).toContain('/recurring')
  })

  it('keeps conversation content in memory only', () => {
    expect(assistantStore).not.toContain('localStorage')
    expect(assistantStore).not.toContain('sessionStorage')
    expect(assistantStore).not.toContain('console.log')
    expect(askView).not.toContain('console.log')
  })
})
