import type { ShortNameMapping } from './state.js'

// Limite comum às APIs da Anthropic e da OpenAI para nomes de função.
export const MAX_TOOL_NAME_LENGTH = 64
const VALID_TOOL_NAME = /^[A-Za-z0-9_-]+$/u

function isAcceptedName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_TOOL_NAME_LENGTH && VALID_TOOL_NAME.test(name)
}

function sanitizeCharacters(name: string): string {
  const sanitized = name.replace(/[^A-Za-z0-9_-]/gu, '_')
  return sanitized.length > 0 ? sanitized : 'tool'
}

function shorten(name: string): string {
  if (name.length <= MAX_TOOL_NAME_LENGTH) return name
  const prefix = name.startsWith('mcp__') ? 'mcp__' : ''
  const rest = prefix ? name.slice(prefix.length) : name
  const lastSeparator = rest.lastIndexOf('__')
  const lastSegment = lastSeparator >= 0 ? rest.slice(lastSeparator + 2) : rest
  const separator = '__'
  const budget = MAX_TOOL_NAME_LENGTH - prefix.length - separator.length - lastSegment.length
  const head = budget > 0 ? rest.slice(0, budget) : ''
  return budget > 0 ? `${prefix}${head}${separator}${lastSegment}` : `${prefix}${lastSegment}`.slice(0, MAX_TOOL_NAME_LENGTH)
}

// Mapa reversível entre o nome declarado pelo cliente e um nome aceito pelo fornecedor.
// Nomes já válidos não mudam; os demais têm caracteres trocados por `_`, são encurtados
// preservando o prefixo `mcp__` e o último segmento, e recebem sufixo em caso de colisão.
export function buildToolNameMap(names: readonly string[]): ShortNameMapping {
  const shortToOriginal = new Map<string, string>()
  const originalToShort = new Map<string, string>()
  const used = new Set<string>(names.filter(isAcceptedName))

  for (const name of names) {
    if (isAcceptedName(name) || originalToShort.has(name)) continue
    let candidate = shorten(sanitizeCharacters(name))
    let suffix = 2
    while (used.has(candidate)) {
      const suffixText = `_${String(suffix)}`
      candidate = `${candidate.slice(0, MAX_TOOL_NAME_LENGTH - suffixText.length)}${suffixText}`
      suffix += 1
    }
    used.add(candidate)
    shortToOriginal.set(candidate, name)
    originalToShort.set(name, candidate)
  }

  return { shortToOriginal, originalToShort }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Nomes das ferramentas `function` declaradas no corpo OpenAI-compatible.
export function declaredToolNames(tools: unknown): string[] {
  if (!Array.isArray(tools)) return []
  return tools
    .map((tool) => (isRecord(tool) && isRecord(tool.function) && typeof tool.function.name === 'string' ? tool.function.name : undefined))
    .filter((name): name is string => name !== undefined)
}
