/**
 * Vendored from AI-Core `mcp/clients/knowledge_client.ts` at commit b37d342
 * (Phase 4B), with two local adaptations: the MCP server path is supplied by
 * the caller instead of being derived from the client's own location, and the
 * standalone self-evaluation driver is removed. The stdio JSON-RPC protocol
 * handling is otherwise unchanged. Retrieved content is untrusted data.
 */

import { spawn } from 'node:child_process'

export const knowledgeProtocolVersion = '2025-03-26'

export interface KnowledgeToolSchema {
  name: string
  description: string
  inputSchema: {
    type: string
    properties: Record<string, unknown>
    required?: string[]
    additionalProperties?: boolean
  }
}

export interface KnowledgeEnvelope<T = Record<string, unknown>> {
  ok: boolean
  data?: T
  error?: { code: string; message: string }
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class KnowledgeClient {
  private proc: ReturnType<typeof spawn>
  private buffer = ''
  private nextId = 0
  private pending = new Map<number, Pending>()
  private timeoutMs: number

  constructor(configPath: string, serverPath: string, timeoutMs = 20000) {
    this.timeoutMs = timeoutMs
    this.proc = spawn('python3', ['-B', '-S', serverPath, '--config', configPath], {
      stdio: ['pipe', 'pipe', 'pipe']
    })
    if (!this.proc.stdin || !this.proc.stdout) {
      throw new Error('server stdio unavailable')
    }
    this.proc.stdout.setEncoding('utf8')
    this.proc.stdout.on('data', (chunk: string) => this.onData(chunk))
    const failed = (): void => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(new Error('server connection closed'))
      }
      this.pending.clear()
    }
    this.proc.on('error', failed)
    this.proc.stdin.on('error', failed)
    this.proc.on('close', failed)
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let newline = this.buffer.indexOf('\n')
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      newline = this.buffer.indexOf('\n')
      if (!line) continue
      const message = JSON.parse(line) as {
        id?: number
        result?: unknown
        error?: { code: number; message: string; data?: KnowledgeEnvelope }
      }
      const entry = message.id === undefined ? undefined : this.pending.get(message.id)
      if (!entry || message.id === undefined) continue
      this.pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error?.code === -32602 && message.error.data) {
        entry.resolve({
          content: [{ text: JSON.stringify(message.error.data) }],
          isError: true
        })
      } else if (message.error) {
        entry.reject(new Error(message.error.message))
      } else {
        entry.resolve(message.result)
      }
    }
  }

  private request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = ++this.nextId
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('server did not answer in time'))
      }, this.timeoutMs)
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer
      })
      const message: Record<string, unknown> = { jsonrpc: '2.0', id, method }
      if (params !== undefined) message.params = params
      this.proc.stdin!.write(JSON.stringify(message) + '\n')
    })
  }

  private notify(method: string): void {
    this.proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n')
  }

  async initialize(): Promise<{ name: string; version: string }> {
    const result = await this.request<{
      protocolVersion: string
      serverInfo: { name: string; version: string }
    }>('initialize', {
      protocolVersion: knowledgeProtocolVersion,
      capabilities: {},
      clientInfo: { name: 'sampo-assistant', version: '0.1' }
    })
    if (result.protocolVersion !== knowledgeProtocolVersion) {
      throw new Error('unexpected protocol version')
    }
    this.notify('notifications/initialized')
    return result.serverInfo
  }

  async listTools(): Promise<KnowledgeToolSchema[]> {
    const result = await this.request<{ tools: KnowledgeToolSchema[] }>('tools/list')
    return result.tools
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<{ envelope: KnowledgeEnvelope; isError: boolean; seconds: number }> {
    const started = performance.now()
    const result = await this.request<{
      content: Array<{ type: string; text: string }>
      isError?: boolean
    }>('tools/call', { name, arguments: args })
    return {
      envelope: JSON.parse(result.content[0].text) as KnowledgeEnvelope,
      isError: result.isError === true,
      seconds: (performance.now() - started) / 1000
    }
  }

  close(): Promise<number> {
    return new Promise((resolve) => {
      if (this.proc.exitCode !== null) return resolve(this.proc.exitCode)
      const timer = setTimeout(() => {
        this.proc.kill()
        resolve(-1)
      }, this.timeoutMs)
      this.proc.once('exit', (code) => {
        clearTimeout(timer)
        resolve(code ?? -1)
      })
      this.proc.stdin!.end()
    })
  }
}
