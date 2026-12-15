import { randomBytes } from 'node:crypto'
import type { ChatBody } from '../types.js'
import type { ShortNameMapping } from './state.js'

export interface AnthropicCacheControl {
  type: 'ephemeral'
}

export interface AnthropicTextBlock {
  type: 'text'
  text: string
  cache_control?: AnthropicCacheControl
}

export interface AnthropicImageBlock {
  type: 'image'
  source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string }
  cache_control?: AnthropicCacheControl
}

export interface AnthropicDocumentBlock {
  type: 'document'
  source: { type: 'base64'; media_type: string; data: string }
  cache_control?: AnthropicCacheControl
}

export interface AnthropicToolUseBlock {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
  cache_control?: AnthropicCacheControl
}

export interface AnthropicToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content: string | Array<AnthropicTextBlock | AnthropicImageBlock>
  cache_control?: AnthropicCacheControl
}

// Bloco `thinking`/`redacted_thinking` assinado, reinserido sem modificação (ADR-030).
export type AnthropicThinkingReplayBlock = Record<string, unknown> & { type: 'thinking' | 'redacted_thinking' }

export type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicImageBlock
  | AnthropicDocumentBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock
  | AnthropicThinkingReplayBlock

export interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: AnthropicContentBlock[]
}

export interface AnthropicTool {
  name: string
  description?: string
  input_schema: Record<string, unknown>
  cache_control?: AnthropicCacheControl
}

export type AnthropicToolEntry = AnthropicTool | Record<string, unknown>

export type AnthropicToolChoice =
  | { type: 'auto' }
  | { type: 'any' }
  | { type: 'none' }
  | { type: 'tool'; name: string }

export type AnthropicThinking = { type: 'adaptive' } | { type: 'enabled'; budget_tokens: number }

export interface AnthropicOutputConfig {
  effort?: string
  format?: { type: 'json_schema'; schema: Record<string, unknown> }
}

export interface AnthropicRequestBody {
  model: string
  messages: AnthropicMessage[]
  max_tokens: number
  system?: AnthropicTextBlock[]
  stream: true
  top_p?: number
  temperature?: number
  stop_sequences?: string[]
  tools?: AnthropicToolEntry[]
  tool_choice?: AnthropicToolChoice
  thinking?: AnthropicThinking
  output_config?: AnthropicOutputConfig
}

export type CliEffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type ThinkingReplayLookup = (toolCallId: string) => ReadonlyArray<Record<string, unknown>> | undefined

export interface OpenAiToAnthropicOptions {
  model: string
  defaultMaxTokens: number
  effort?: CliEffortLevel
  thinkingBudgetTokens?: Readonly<Record<CliEffortLevel, number>>
  // Modelos que rejeitam `tool_choice` `any`/`tool` recebem `auto` (ADR-021).
  forcedToolChoice?: boolean
  // Mapa de nomes de ferramenta aceitos pela Messages API (o stream faz o caminho inverso).
  toolNames?: ShortNameMapping
  // Breakpoints automáticos de cache quando o cliente não envia `cache_control` (ADR-030).
  promptCache?: boolean
  // Blocos `thinking` assinados guardados para um tool call emitido antes (ADR-030).
  thinkingReplay?: ThinkingReplayLookup
}

// Limite da Messages API para blocos com `cache_control` numa requisição.
export const MAX_CACHE_BREAKPOINTS = 4

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const DATA_URL = /^data:([^;]+);base64,([\s\S]+)$/u
const TOOL_USE_ID = /^[A-Za-z0-9_-]+$/u

function sanitizeToolUseId(id: unknown): string {
  if (typeof id === 'string' && id.length > 0 && TOOL_USE_ID.test(id)) return id
  return `toolu_${randomBytes(12).toString('hex')}`
}

function parseToolArguments(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

// Só `{ "type": "ephemeral" }` é repassado: outros campos (como `ttl`) dependem de beta
// e poderiam transformar uma requisição válida em 400.
function clientCacheControl(value: unknown): AnthropicCacheControl | undefined {
  return isRecord(value) && isRecord(value.cache_control) && value.cache_control.type === 'ephemeral'
    ? { type: 'ephemeral' }
    : undefined
}

function withCacheControl<T extends object>(block: T, source: unknown): T {
  const cacheControl = clientCacheControl(source)
  return cacheControl ? { ...block, cache_control: cacheControl } : block
}

function extractPlainText(content: unknown): string {
  if (typeof content === 'string') return content
  if (content === null || content === undefined) return ''
  if (Array.isArray(content)) {
    return content
      .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
      .join('')
  }
  return ''
}

function imageBlockFromUrl(url: string): AnthropicImageBlock {
  const match = DATA_URL.exec(url)
  if (match) {
    const mediaType = match[1] ?? 'application/octet-stream'
    const data = match[2] ?? ''
    return { type: 'image', source: { type: 'base64', media_type: mediaType, data } }
  }
  return { type: 'image', source: { type: 'url', url } }
}

function documentBlockFromFileData(fileData: string): AnthropicDocumentBlock | undefined {
  const match = DATA_URL.exec(fileData)
  if (!match) return undefined
  const mediaType = match[1] ?? 'application/octet-stream'
  const data = match[2] ?? ''
  return { type: 'document', source: { type: 'base64', media_type: mediaType, data } }
}

function convertContentPart(part: unknown): AnthropicContentBlock[] {
  if (!isRecord(part)) return []
  if (part.type === 'text' && typeof part.text === 'string') {
    return [withCacheControl<AnthropicTextBlock>({ type: 'text', text: part.text }, part)]
  }
  if (part.type === 'image_url' && isRecord(part.image_url) && typeof part.image_url.url === 'string') {
    return [withCacheControl(imageBlockFromUrl(part.image_url.url), part)]
  }
  if (part.type === 'file' && isRecord(part.file) && typeof part.file.file_data === 'string') {
    const block = documentBlockFromFileData(part.file.file_data)
    return block ? [withCacheControl(block, part)] : []
  }
  return []
}

// `cache_control` no nível da mensagem vale para o último bloco que pode recebê-lo.
function applyMessageCacheControl(blocks: AnthropicContentBlock[], message: Record<string, unknown>): AnthropicContentBlock[] {
  const cacheControl = clientCacheControl(message)
  if (!cacheControl) return blocks
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]
    if (block && canHostCacheControl(block)) {
      const updated = [...blocks]
      updated[index] = { ...block, cache_control: cacheControl }
      return updated
    }
  }
  return blocks
}

function convertUserContent(message: Record<string, unknown>): AnthropicContentBlock[] {
  const content = message.content
  if (typeof content === 'string') return applyMessageCacheControl([{ type: 'text', text: content }], message)
  if (!Array.isArray(content)) return [{ type: 'text', text: '' }]
  const blocks = content.flatMap((part) => convertContentPart(part))
  return blocks.length > 0 ? applyMessageCacheControl(blocks, message) : [{ type: 'text', text: '' }]
}

function convertAssistantContent(
  message: Record<string, unknown>,
  toolCallIdMap: Map<string, string>,
  context: ConversionContext,
): AnthropicContentBlock[] {
  const blocks: AnthropicContentBlock[] = []
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []

  // A Messages API exige os blocos `thinking` assinados antes dos `tool_use` do mesmo
  // turno quando o thinking está ligado; sem thinking, eles não são reenviados.
  if (context.thinkingEnabled && context.thinkingReplay) {
    for (const rawCall of toolCalls) {
      if (!isRecord(rawCall) || typeof rawCall.id !== 'string') continue
      const replay = context.thinkingReplay(rawCall.id)
      if (!replay) continue
      for (const block of replay) {
        if (block.type === 'thinking' || block.type === 'redacted_thinking') {
          blocks.push({ ...block, type: block.type })
        }
      }
      break
    }
  }

  const text = extractPlainText(message.content)
  if (text.length > 0) blocks.push({ type: 'text', text })
  for (const rawCall of toolCalls) {
    if (!isRecord(rawCall) || !isRecord(rawCall.function)) continue
    const anthropicId = sanitizeToolUseId(rawCall.id)
    if (typeof rawCall.id === 'string') toolCallIdMap.set(rawCall.id, anthropicId)
    const originalName = typeof rawCall.function.name === 'string' ? rawCall.function.name : ''
    blocks.push({
      type: 'tool_use',
      id: anthropicId,
      name: context.toolNames?.originalToShort.get(originalName) ?? originalName,
      input: parseToolArguments(rawCall.function.arguments),
    })
  }
  return applyMessageCacheControl(blocks, message)
}

function toolResultContent(content: unknown): AnthropicToolResultBlock['content'] {
  if (!Array.isArray(content)) return extractPlainText(content)
  const parts = content.flatMap((part): Array<AnthropicTextBlock | AnthropicImageBlock> => {
    if (!isRecord(part)) return []
    if (part.type === 'text' && typeof part.text === 'string') return [{ type: 'text', text: part.text }]
    if (part.type === 'image_url' && isRecord(part.image_url) && typeof part.image_url.url === 'string') {
      return [imageBlockFromUrl(part.image_url.url)]
    }
    return []
  })
  // Sem imagem, mantém a forma textual: o prefixo de cache dos turnos anteriores não muda.
  if (!parts.some((part) => part.type === 'image')) return extractPlainText(content)
  return parts.filter((part) => part.type !== 'text' || part.text.length > 0)
}

function toolResultBlock(
  message: Record<string, unknown>,
  toolCallIdMap: Map<string, string>,
): AnthropicToolResultBlock {
  const originalId = message.tool_call_id
  const mapped = typeof originalId === 'string' ? toolCallIdMap.get(originalId) : undefined
  const toolUseId = mapped ?? sanitizeToolUseId(originalId)
  // A Messages API recusa `cache_control` dentro de `tool_result.content`: o da parte ou
  // da mensagem sobe para o próprio bloco `tool_result`.
  const partCacheControl = Array.isArray(message.content)
    ? message.content.map((part) => clientCacheControl(part)).find((value) => value !== undefined)
    : undefined
  const cacheControl = clientCacheControl(message) ?? partCacheControl
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    content: toolResultContent(message.content),
    ...(cacheControl ? { cache_control: cacheControl } : {}),
  }
}

interface ConversionContext {
  toolNames?: ShortNameMapping
  thinkingEnabled: boolean
  thinkingReplay?: ThinkingReplayLookup
}

function convertMessages(
  messages: unknown[],
  context: ConversionContext,
): { system: AnthropicTextBlock[]; messages: AnthropicMessage[] } {
  const system: AnthropicTextBlock[] = []
  const result: AnthropicMessage[] = []
  const toolCallIdMap = new Map<string, string>()
  let pendingToolResults: AnthropicToolResultBlock[] = []

  const flushToolResults = (): void => {
    if (pendingToolResults.length > 0) result.push({ role: 'user', content: pendingToolResults })
    pendingToolResults = []
  }

  for (const raw of messages) {
    if (!isRecord(raw)) continue
    const role = raw.role
    if (role === 'system' || role === 'developer') {
      flushToolResults()
      if (Array.isArray(raw.content)) {
        const start = system.length
        for (const part of raw.content) {
          if (isRecord(part) && typeof part.text === 'string' && part.text.length > 0) {
            system.push(withCacheControl<AnthropicTextBlock>({ type: 'text', text: part.text }, part))
          }
        }
        const last = system[system.length - 1]
        const cacheControl = clientCacheControl(raw)
        if (cacheControl && last && system.length > start && !last.cache_control) {
          system[system.length - 1] = { ...last, cache_control: cacheControl }
        }
      } else {
        const text = extractPlainText(raw.content)
        if (text.length > 0) system.push(withCacheControl<AnthropicTextBlock>({ type: 'text', text }, raw))
      }
      continue
    }
    if (role === 'tool') {
      pendingToolResults = [...pendingToolResults, toolResultBlock(raw, toolCallIdMap)]
      continue
    }
    flushToolResults()
    if (role === 'user') {
      result.push({ role: 'user', content: convertUserContent(raw) })
    } else if (role === 'assistant') {
      const content = convertAssistantContent(raw, toolCallIdMap, context)
      if (content.length > 0) result.push({ role: 'assistant', content })
    }
  }
  flushToolResults()
  return { system, messages: result }
}

const EMPTY_ARRAY_KEYS_TO_DROP = ['allowed_domains', 'blocked_domains']

function sanitizeOpaqueTool(tool: Record<string, unknown>): Record<string, unknown> {
  const clone = { ...tool }
  for (const key of EMPTY_ARRAY_KEYS_TO_DROP) {
    if (Array.isArray(clone[key]) && clone[key].length === 0) delete clone[key]
  }
  return clone
}

function convertTools(tools: unknown, toolNames: ShortNameMapping | undefined): AnthropicToolEntry[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map((tool) => {
    if (isRecord(tool) && tool.type === 'function' && isRecord(tool.function)) {
      const fn = tool.function
      const originalName = typeof fn.name === 'string' ? fn.name : ''
      const name = toolNames?.originalToShort.get(originalName) ?? originalName
      const description = typeof fn.description === 'string' ? fn.description : undefined
      const parameters = isRecord(fn.parameters) ? fn.parameters : { type: 'object', properties: {} }
      return withCacheControl<AnthropicTool>(
        {
          name,
          ...(description === undefined ? {} : { description }),
          input_schema: parameters,
        },
        tool,
      )
    }
    return isRecord(tool) ? sanitizeOpaqueTool(tool) : {}
  })
}

function convertToolChoice(toolChoice: unknown, toolNames: ShortNameMapping | undefined): AnthropicToolChoice | undefined {
  if (toolChoice === undefined) return undefined
  if (toolChoice === 'auto') return { type: 'auto' }
  if (toolChoice === 'required') return { type: 'any' }
  if (toolChoice === 'none') return { type: 'none' }
  if (
    isRecord(toolChoice) &&
    toolChoice.type === 'function' &&
    isRecord(toolChoice.function) &&
    typeof toolChoice.function.name === 'string'
  ) {
    const name = toolNames?.originalToShort.get(toolChoice.function.name) ?? toolChoice.function.name
    return { type: 'tool', name }
  }
  return undefined
}

function convertStop(stop: unknown): string[] | undefined {
  if (typeof stop === 'string') return [stop]
  if (Array.isArray(stop)) {
    const values = stop.filter((value): value is string => typeof value === 'string')
    return values.length > 0 ? values : undefined
  }
  return undefined
}

function convertThinking(
  effort: CliEffortLevel | undefined,
  budgetTable: Readonly<Record<CliEffortLevel, number>> | undefined,
): { thinking?: AnthropicThinking; effort?: string } {
  if (effort === undefined) return {}
  if (budgetTable) return { thinking: { type: 'enabled', budget_tokens: budgetTable[effort] } }
  return { thinking: { type: 'adaptive' }, effort }
}

const JSON_OBJECT_INSTRUCTION =
  'Responda somente com um objeto JSON válido, sem blocos de código Markdown e sem texto fora do objeto.'

// `json_schema` vira saída estruturada nativa (`output_config.format`); `json_object`, que
// não tem equivalente nativo, vira instrução de sistema.
function convertResponseFormat(responseFormat: unknown): { format?: AnthropicOutputConfig['format']; instruction?: string } {
  if (!isRecord(responseFormat)) return {}
  if (responseFormat.type === 'json_object') return { instruction: JSON_OBJECT_INSTRUCTION }
  if (responseFormat.type !== 'json_schema' || !isRecord(responseFormat.json_schema)) return {}
  const schema = responseFormat.json_schema.schema
  if (!isRecord(schema)) return { instruction: JSON_OBJECT_INSTRUCTION }
  return { format: { type: 'json_schema', schema } }
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function canHostCacheControl(value: object): boolean {
  const block = value as Record<string, unknown>
  if (block.type === 'thinking' || block.type === 'redacted_thinking') return false
  if (block.type === 'text') return typeof block.text === 'string' && block.text.length > 0
  return true
}

interface CacheSlot {
  block: Record<string, unknown>
  replace: (block: Record<string, unknown>) => void
}

// Todos os pontos que podem receber `cache_control`, na ordem em que a Messages API
// monta o prefixo: ferramentas, sistema e mensagens.
function cacheSlots(body: AnthropicRequestBody): CacheSlot[] {
  const slots: CacheSlot[] = []
  const tools = body.tools
  if (tools) {
    tools.forEach((tool, index) => {
      slots.push({ block: tool as Record<string, unknown>, replace: (block) => { tools[index] = block } })
    })
  }
  const system = body.system
  if (system) {
    system.forEach((block, index) => {
      slots.push({ block: block as unknown as Record<string, unknown>, replace: (updated) => { system[index] = updated as unknown as AnthropicTextBlock } })
    })
  }
  for (const message of body.messages) {
    message.content.forEach((block, index) => {
      slots.push({ block: block as Record<string, unknown>, replace: (updated) => { message.content[index] = updated as AnthropicContentBlock } })
    })
  }
  return slots
}

function setCacheControl(slot: CacheSlot): void {
  slot.replace({ ...slot.block, cache_control: { type: 'ephemeral' } })
}

function lastHostable(slots: readonly CacheSlot[]): CacheSlot | undefined {
  for (let index = slots.length - 1; index >= 0; index -= 1) {
    const slot = slots[index]
    if (slot && canHostCacheControl(slot.block)) return slot
  }
  return undefined
}

// Aplica a política de cache de prompt (ADR-030):
// - se o cliente marcou blocos, mantém só as marcas dele, até o limite da API;
// - senão, marca o fim das ferramentas, o fim do sistema e o último bloco da conversa,
//   de modo que cada turno lê do cache o prefixo gravado pelo turno anterior.
function applyPromptCache(body: AnthropicRequestBody, automatic: boolean): void {
  const slots = cacheSlots(body)
  const marked = slots.filter((slot) => slot.block.cache_control !== undefined)
  if (marked.length > 0) {
    // Excesso: mantém as marcas mais ao fim, que cobrem o maior prefixo.
    for (const slot of marked.slice(0, Math.max(0, marked.length - MAX_CACHE_BREAKPOINTS))) {
      const clone = { ...slot.block }
      delete clone.cache_control
      slot.replace(clone)
    }
    return
  }
  if (!automatic) return

  const toolSlot = body.tools?.length ? slots[body.tools.length - 1] : undefined
  const systemCount = body.system?.length ?? 0
  const toolCount = body.tools?.length ?? 0
  const systemSlot = systemCount > 0 ? lastHostable(slots.slice(toolCount, toolCount + systemCount)) : undefined
  const messageSlot = lastHostable(slots.slice(toolCount + systemCount))
  for (const slot of [toolSlot, systemSlot, messageSlot]) {
    if (slot && canHostCacheControl(slot.block)) setCacheControl(slot)
  }
}

export function translateOpenAiToAnthropic(body: ChatBody, options: OpenAiToAnthropicOptions): AnthropicRequestBody {
  const { thinking, effort } = convertThinking(options.effort, options.thinkingBudgetTokens)
  const { system, messages } = convertMessages(body.messages, {
    ...(options.toolNames === undefined ? {} : { toolNames: options.toolNames }),
    thinkingEnabled: thinking !== undefined,
    ...(options.thinkingReplay === undefined ? {} : { thinkingReplay: options.thinkingReplay }),
  })
  const nonEmptyMessages = messages.length > 0 ? messages : [{ role: 'user' as const, content: [{ type: 'text' as const, text: '' }] }]

  // `max_completion_tokens` é o nome atual no Chat Completions; `max_tokens` segue aceito.
  const maxTokens = positiveNumber(body.max_completion_tokens) ?? positiveNumber(body.max_tokens) ?? options.defaultMaxTokens

  const { format, instruction } = convertResponseFormat(body.response_format)
  if (instruction !== undefined) system.push({ type: 'text', text: instruction })

  const tools = convertTools(body.tools, options.toolNames)
  const convertedToolChoice = convertToolChoice(body.tool_choice, options.toolNames)
  const toolChoice =
    options.forcedToolChoice === false && (convertedToolChoice?.type === 'any' || convertedToolChoice?.type === 'tool')
      ? { type: 'auto' as const }
      : convertedToolChoice
  const stopSequences = convertStop(body.stop)
  const topP = typeof body.top_p === 'number' ? body.top_p : undefined
  const temperature = typeof body.temperature === 'number' ? body.temperature : undefined
  const dropSamplingParams = thinking !== undefined
  const outputConfig: AnthropicOutputConfig = {
    ...(effort === undefined ? {} : { effort }),
    ...(format === undefined ? {} : { format }),
  }

  const request: AnthropicRequestBody = {
    model: options.model,
    messages: nonEmptyMessages,
    max_tokens: maxTokens,
    ...(system.length > 0 ? { system } : {}),
    stream: true,
    ...(!dropSamplingParams && topP !== undefined ? { top_p: topP } : {}),
    ...(!dropSamplingParams && temperature !== undefined ? { temperature } : {}),
    ...(stopSequences === undefined ? {} : { stop_sequences: stopSequences }),
    ...(tools === undefined ? {} : { tools }),
    ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(Object.keys(outputConfig).length === 0 ? {} : { output_config: outputConfig }),
  }
  applyPromptCache(request, options.promptCache !== false)
  return request
}
