// Guarda local e limitada do raciocínio opaco que o fornecedor devolve junto com tool
// calls (itens `reasoning` cifrados do Codex, blocos `thinking` assinados do Claude). O
// cliente Chat Completions não sabe devolver esses itens; o gateway os reinsere no turno
// seguinte, localizando-os pelo `call_id` que o próprio cliente ecoa (ADR-030).
//
// Regras: memória do processo apenas, TTL e teto em bytes, escopo por credencial do
// gateway, provedor e modelo. Nenhum conteúdo é registrado em log.

export interface ReplayScope {
  credentialId: string
  provider: 'codex' | 'claude'
  model: string
}

export interface ReasoningReplayOptions {
  maxBytes: number
  ttlMs: number
  now?: () => number
}

interface ReplayEntry {
  items: ReadonlyArray<Record<string, unknown>>
  keys: string[]
  bytes: number
  expiresAt: number
}

function scopePrefix(scope: ReplayScope): string {
  return `${scope.credentialId}\u0000${scope.provider}\u0000${scope.model}\u0000`
}

export class ReasoningReplayStore {
  private readonly entries = new Map<number, ReplayEntry>()
  private readonly index = new Map<string, number>()
  private nextId = 1
  private totalBytes = 0
  private readonly now: () => number

  constructor(private readonly options: ReasoningReplayOptions) {
    this.now = options.now ?? Date.now
  }

  get enabled(): boolean {
    return this.options.maxBytes > 0 && this.options.ttlMs > 0
  }

  get sizeBytes(): number {
    return this.totalBytes
  }

  remember(scope: ReplayScope, toolCallIds: readonly string[], items: ReadonlyArray<Record<string, unknown>>): void {
    if (!this.enabled || toolCallIds.length === 0 || items.length === 0) return
    const bytes = Buffer.byteLength(JSON.stringify(items))
    if (bytes > this.options.maxBytes) return

    const prefix = scopePrefix(scope)
    const keys = toolCallIds.map((id) => `${prefix}${id}`)
    for (const key of keys) this.deleteByKey(key)

    const id = this.nextId
    this.nextId += 1
    this.entries.set(id, { items, keys, bytes, expiresAt: this.now() + this.options.ttlMs })
    for (const key of keys) this.index.set(key, id)
    this.totalBytes += bytes
    this.evict()
  }

  lookup(scope: ReplayScope, toolCallId: string): ReadonlyArray<Record<string, unknown>> | undefined {
    if (!this.enabled) return undefined
    const key = `${scopePrefix(scope)}${toolCallId}`
    const id = this.index.get(key)
    if (id === undefined) return undefined
    const entry = this.entries.get(id)
    if (!entry) return undefined
    if (entry.expiresAt <= this.now()) {
      this.deleteEntry(id)
      return undefined
    }
    // Uso recente vai para o fim da ordem de inserção (LRU).
    this.entries.delete(id)
    this.entries.set(id, entry)
    return entry.items
  }

  private deleteByKey(key: string): void {
    const id = this.index.get(key)
    if (id !== undefined) this.deleteEntry(id)
  }

  private deleteEntry(id: number): void {
    const entry = this.entries.get(id)
    if (!entry) return
    this.entries.delete(id)
    for (const key of entry.keys) {
      if (this.index.get(key) === id) this.index.delete(key)
    }
    this.totalBytes -= entry.bytes
  }

  private evict(): void {
    const now = this.now()
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) this.deleteEntry(id)
    }
    for (const id of this.entries.keys()) {
      if (this.totalBytes <= this.options.maxBytes) break
      this.deleteEntry(id)
    }
  }
}
