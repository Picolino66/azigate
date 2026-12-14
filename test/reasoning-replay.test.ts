import { describe, expect, it } from 'vitest'
import { providerRetryAfterMs, providerRetryAfterSeconds } from '../src/providers/http-retry.js'
import { ReasoningReplayStore, type ReplayScope } from '../src/providers/reasoning-replay.js'

const SCOPE: ReplayScope = { credentialId: 'cred-a', provider: 'codex', model: 'gpt-5.4' }
const ITEM = [{ type: 'reasoning', encrypted_content: 'x'.repeat(100) }]

function store(options: { maxBytes?: number; ttlMs?: number; clock?: { now: number } } = {}) {
  const clock = options.clock ?? { now: 0 }
  return new ReasoningReplayStore({
    maxBytes: options.maxBytes ?? 10_000,
    ttlMs: options.ttlMs ?? 1000,
    now: () => clock.now,
  })
}

describe('ReasoningReplayStore', () => {
  it('devolve os itens por qualquer call_id da mesma resposta', () => {
    const replay = store()
    replay.remember(SCOPE, ['call_1', 'call_2'], ITEM)
    expect(replay.lookup(SCOPE, 'call_1')).toEqual(ITEM)
    expect(replay.lookup(SCOPE, 'call_2')).toEqual(ITEM)
    expect(replay.lookup(SCOPE, 'call_3')).toBeUndefined()
  })

  it('isola credencial, provedor e modelo', () => {
    const replay = store()
    replay.remember(SCOPE, ['call_1'], ITEM)
    expect(replay.lookup({ ...SCOPE, credentialId: 'cred-b' }, 'call_1')).toBeUndefined()
    expect(replay.lookup({ ...SCOPE, provider: 'claude' }, 'call_1')).toBeUndefined()
    expect(replay.lookup({ ...SCOPE, model: 'gpt-6-luna' }, 'call_1')).toBeUndefined()
  })

  it('expira pelo TTL', () => {
    const clock = { now: 0 }
    const replay = store({ clock, ttlMs: 100 })
    replay.remember(SCOPE, ['call_1'], ITEM)
    clock.now = 100
    expect(replay.lookup(SCOPE, 'call_1')).toBeUndefined()
    expect(replay.sizeBytes).toBe(0)
  })

  it('respeita o teto de bytes descartando o menos usado', () => {
    const entryBytes = Buffer.byteLength(JSON.stringify(ITEM))
    const replay = store({ maxBytes: entryBytes * 2 })
    replay.remember(SCOPE, ['call_1'], ITEM)
    replay.remember(SCOPE, ['call_2'], ITEM)
    expect(replay.lookup(SCOPE, 'call_1')).toEqual(ITEM)
    replay.remember(SCOPE, ['call_3'], ITEM)
    expect(replay.lookup(SCOPE, 'call_2')).toBeUndefined()
    expect(replay.lookup(SCOPE, 'call_1')).toEqual(ITEM)
    expect(replay.sizeBytes).toBeLessThanOrEqual(entryBytes * 2)
  })

  it('ignora entrada maior que o teto e fica desligado com teto zero', () => {
    const tiny = store({ maxBytes: 10 })
    tiny.remember(SCOPE, ['call_1'], ITEM)
    expect(tiny.lookup(SCOPE, 'call_1')).toBeUndefined()

    const disabled = store({ maxBytes: 0 })
    expect(disabled.enabled).toBe(false)
    disabled.remember(SCOPE, ['call_1'], ITEM)
    expect(disabled.lookup(SCOPE, 'call_1')).toBeUndefined()
  })

  it('substitui a entrada anterior do mesmo call_id', () => {
    const replay = store()
    replay.remember(SCOPE, ['call_1', 'call_2'], ITEM)
    const newer = [{ type: 'reasoning', encrypted_content: 'novo' }]
    replay.remember(SCOPE, ['call_1'], newer)
    expect(replay.lookup(SCOPE, 'call_1')).toEqual(newer)
    expect(replay.lookup(SCOPE, 'call_2')).toBeUndefined()
  })
})

function headers(values: Record<string, string>) {
  return { get: (name: string) => values[name] ?? null }
}

describe('prazo de nova tentativa pelos cabeçalhos de cota', () => {
  it('prefere Retry-After', () => {
    expect(providerRetryAfterMs(headers({ 'retry-after': '7', 'x-codex-primary-used-percent': '100' }))).toBe(7000)
  })

  it('usa o reset da janela Claude rejeitada', () => {
    const now = 1_000_000
    const value = providerRetryAfterMs(
      headers({
        'anthropic-ratelimit-unified-5h-status': 'rejected',
        'anthropic-ratelimit-unified-5h-reset': String(now / 1000 + 600),
        'anthropic-ratelimit-unified-7d-status': 'allowed',
        'anthropic-ratelimit-unified-7d-reset': String(now / 1000 + 99_999),
      }),
      now,
    )
    expect(value).toBe(600_000)
  })

  it('usa o reset da janela Codex esgotada', () => {
    expect(providerRetryAfterSeconds(headers({
      'x-codex-primary-used-percent': '45',
      'x-codex-primary-reset-after-seconds': '10',
      'x-codex-secondary-used-percent': '100',
      'x-codex-secondary-reset-after-seconds': '3600',
    }))).toBe('3600')
  })

  it('sem cabeçalho de cota não inventa prazo', () => {
    expect(providerRetryAfterMs(headers({ 'anthropic-ratelimit-unified-status': 'allowed' }))).toBeUndefined()
  })
})
