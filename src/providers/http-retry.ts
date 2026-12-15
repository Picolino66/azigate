export const RETRYABLE_STATUSES = new Set([429, 502, 503, 504])

export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const date = Date.parse(value)
  if (Number.isNaN(date)) return undefined
  return Math.max(0, date - Date.now())
}

export function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Operação cancelada'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error('Operação cancelada'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

interface HeaderSource {
  get(name: string): string | null
}

function epochOrIsoToMs(value: string | null, now: number): number | undefined {
  if (!value) return undefined
  const numeric = Number(value)
  if (Number.isFinite(numeric) && numeric > 0) return Math.max(0, numeric * 1000 - now)
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now)
}

// Janelas de cota da assinatura Claude (`anthropic-ratelimit-unified-*`). Só uma janela
// marcada `rejected` conta; o maior prazo entre elas é quando a conta volta a responder.
function claudeQuotaResetMs(headers: HeaderSource, now: number): number | undefined {
  let latest: number | undefined
  for (const window of ['', '5h-', '7d-', '7d_oi-']) {
    const status = headers.get(`anthropic-ratelimit-unified-${window}status`)?.trim().toLowerCase()
    if (status !== 'rejected') continue
    const reset = epochOrIsoToMs(headers.get(`anthropic-ratelimit-unified-${window}reset`), now)
    if (reset !== undefined) latest = Math.max(latest ?? 0, reset)
  }
  return latest
}

// Janelas do Codex (`x-codex-primary-*` e `x-codex-secondary-*`). Uma janela com uso em
// 100% é a que está esgotada.
function codexQuotaResetMs(headers: HeaderSource): number | undefined {
  let latest: number | undefined
  for (const window of ['primary', 'secondary']) {
    const used = Number(headers.get(`x-codex-${window}-used-percent`))
    if (!Number.isFinite(used) || used < 100) continue
    const seconds = Number(headers.get(`x-codex-${window}-reset-after-seconds`))
    if (Number.isFinite(seconds) && seconds >= 0) latest = Math.max(latest ?? 0, seconds * 1000)
  }
  return latest
}

// Prazo de nova tentativa: `Retry-After` quando presente; senão, o fim da janela de cota
// esgotada informada pelo fornecedor.
export function providerRetryAfterMs(headers: HeaderSource, now: number = Date.now()): number | undefined {
  return (
    parseRetryAfter(headers.get('retry-after')) ??
    claudeQuotaResetMs(headers, now) ??
    codexQuotaResetMs(headers)
  )
}

// Converte o prazo em segundos inteiros. Valores que não são número nem data HTTP são
// descartados, então o que chega ao cliente é sempre um dígito gerado pelo gateway.
export function providerRetryAfterSeconds(headers: HeaderSource): string | undefined {
  const ms = providerRetryAfterMs(headers)
  if (ms === undefined) return undefined
  return String(Math.max(0, Math.ceil(ms / 1000)))
}
