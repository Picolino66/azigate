import { createHash } from 'node:crypto'
import type { ChatBody } from '../types.js'
import type { ShortNameMapping } from './state.js'
import { normalizeToolSchema } from './tool-schema.js'
import { buildToolNameMap, declaredToolNames } from './tool-names.js'

export type ResponsesContentPart =
  | { type: 'input_text'; text: string }
  | { type: 'output_text'; text: string }
  | { type: 'input_image'; image_url: string }
  | { type: 'input_file'; file_data: string; filename?: string }
  | { type: 'input_audio'; data: string; format: string }

export interface ResponsesMessageItem {
  type: 'message'
  role: 'developer' | 'user' | 'assistant'
  content: ResponsesContentPart[]
}

export interface ResponsesFunctionCallItem {
  type: 'function_call'
  call_id: string
  name: string
  arguments: string
}

export type ResponsesToolOutputPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string }

export interface ResponsesFunctionCallOutputItem {
  type: 'function_call_output'
  call_id: string
  output: string | ResponsesToolOutputPart[]
}

// Item `reasoning` cifrado reinserido pelo replay (ADR-030); opaco para o gateway.
export type ResponsesReasoningItem = Record<string, unknown> & { type: 'reasoning' }

export type ResponsesInputItem =
  | ResponsesMessageItem
  | ResponsesFunctionCallItem
  | ResponsesFunctionCallOutputItem
  | ResponsesReasoningItem

export interface ResponsesTool {
  type: 'function'
  name: string
  description?: string
  parameters: Record<string, unknown>
  strict?: boolean
}

export type ResponsesToolChoice = 'auto' | 'required' | 'none' | { type: 'function'; name: string }

export interface ResponsesTextFormat {
  type: string
  name?: string
  strict?: boolean
  schema?: Record<string, unknown>
}

export interface ResponsesRequestBody {
  model: string
  instructions: ''
  store: false
  stream: true
  parallel_tool_calls?: boolean
  reasoning: { effort: string; summary: 'auto' }
  include: ['reasoning.encrypted_content']
  prompt_cache_key?: string
  input: ResponsesInputItem[]
  tools?: ResponsesTool[]
  tool_choice?: ResponsesToolChoice
  text?: { format: ResponsesTextFormat }
}

export type ReasoningReplayLookup = (toolCallId: string) => ReadonlyArray<Record<string, unknown>> | undefined

export interface OpenAiToResponsesOptions {
  model: string
  effort?: string
  // Devolve os itens `reasoning` guardados para um `call_id` emitido antes (ADR-030).
  reasoningReplay?: ReasoningReplayLookup
}

// Métricas derivadas do corpo já traduzido. Só contagens e digests: nenhuma delas
// carrega mensagem, prompt, argumento de ferramenta ou schema em texto claro.
export interface ResponsesRequestMetrics {
  promptCacheKey?: string
  prefixFingerprint: string
  inputItemCount: number
  toolCount: number
  toolSchemaBytes: number
}

export interface TranslatedResponsesRequest {
  request: ResponsesRequestBody
  shortNames: ShortNameMapping
  metrics: ResponsesRequestMetrics
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Mantido pelo nome antigo: o mapa agora também troca caracteres inválidos.
export const buildShortNameMap = buildToolNameMap

// A Responses API limita `call_id` a 64 caracteres. IDs maiores (gerados por outros
// provedores no mesmo histórico) viram um digest determinístico, igual na chamada e
// na saída da ferramenta.
const MAX_CALL_ID_LENGTH = 64

export function normalizeCallId(id: string): string {
  if (id.length <= MAX_CALL_ID_LENGTH) return id
  return `call_${createHash('sha256').update(id).digest('hex').slice(0, 48)}`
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

function convertUserOrAssistantContent(
  content: unknown,
  textType: 'input_text' | 'output_text',
): ResponsesContentPart[] {
  if (typeof content === 'string') return [{ type: textType, text: content }]
  if (!Array.isArray(content)) return []
  return content.flatMap((part): ResponsesContentPart[] => {
    if (!isRecord(part)) return []
    if (part.type === 'text' && typeof part.text === 'string') return [{ type: textType, text: part.text }]
    if (part.type === 'image_url' && isRecord(part.image_url) && typeof part.image_url.url === 'string') {
      return [{ type: 'input_image', image_url: part.image_url.url }]
    }
    if (part.type === 'file' && isRecord(part.file) && typeof part.file.file_data === 'string') {
      const filename = typeof part.file.filename === 'string' ? part.file.filename : undefined
      return [{ type: 'input_file', file_data: part.file.file_data, ...(filename === undefined ? {} : { filename }) }]
    }
    if (part.type === 'input_audio' && isRecord(part.input_audio) && typeof part.input_audio.data === 'string') {
      const format = typeof part.input_audio.format === 'string' ? part.input_audio.format : 'wav'
      return [{ type: 'input_audio', data: part.input_audio.data, format }]
    }
    return []
  })
}

function convertToolOutput(content: unknown): string | ResponsesToolOutputPart[] {
  if (!Array.isArray(content)) return extractPlainText(content)
  const parts = content.flatMap((part): ResponsesToolOutputPart[] => {
    if (!isRecord(part)) return []
    if (part.type === 'text' && typeof part.text === 'string') return [{ type: 'input_text', text: part.text }]
    if (part.type === 'image_url' && isRecord(part.image_url) && typeof part.image_url.url === 'string') {
      return [{ type: 'input_image', image_url: part.image_url.url }]
    }
    return []
  })
  // Sem imagem, a forma textual de sempre: evita mudar o prefixo de cache dos turnos.
  return parts.some((part) => part.type === 'input_image') ? parts : extractPlainText(content)
}

function convertMessages(
  messages: unknown[],
  shortNames: ShortNameMapping,
  reasoningReplay: ReasoningReplayLookup | undefined,
): ResponsesInputItem[] {
  const items: ResponsesInputItem[] = []

  for (const raw of messages) {
    if (!isRecord(raw)) continue
    const role = raw.role

    if (role === 'system' || role === 'developer') {
      const content = convertUserOrAssistantContent(raw.content, 'input_text')
      if (content.length > 0) items.push({ type: 'message', role: 'developer', content })
      continue
    }

    if (role === 'user') {
      const content = convertUserOrAssistantContent(raw.content, 'input_text')
      items.push({ type: 'message', role: 'user', content })
      continue
    }

    if (role === 'assistant') {
      const content = convertUserOrAssistantContent(raw.content, 'output_text')
      if (content.length > 0) items.push({ type: 'message', role: 'assistant', content })

      const toolCalls = Array.isArray(raw.tool_calls) ? raw.tool_calls : []
      let replayed = false
      for (const rawCall of toolCalls) {
        if (!isRecord(rawCall) || !isRecord(rawCall.function) || typeof rawCall.id !== 'string') continue
        if (!replayed && reasoningReplay) {
          const reasoning = reasoningReplay(rawCall.id)
          if (reasoning) {
            for (const item of reasoning) items.push({ ...item, type: 'reasoning' })
            replayed = true
          }
        }
        const originalName = typeof rawCall.function.name === 'string' ? rawCall.function.name : ''
        const name = shortNames.originalToShort.get(originalName) ?? originalName
        const args = typeof rawCall.function.arguments === 'string' ? rawCall.function.arguments : '{}'
        items.push({ type: 'function_call', call_id: normalizeCallId(rawCall.id), name, arguments: args })
      }
      continue
    }

    if (role === 'tool') {
      const callId = typeof raw.tool_call_id === 'string' ? normalizeCallId(raw.tool_call_id) : ''
      items.push({ type: 'function_call_output', call_id: callId, output: convertToolOutput(raw.content) })
    }
  }

  return items
}

const CACHE_KEY_PREFIX = 'azigate'
const CACHE_KEY_HEX_LENGTH = 32
const PREFIX_FINGERPRINT_ITEMS = 3
const PREFIX_FINGERPRINT_HEX_LENGTH = 16

export type ConversationAnchor =
  | { kind: 'call_id'; value: string }
  | { kind: 'user_text'; value: string }

// Primeiro `call_id` do histórico. O identificador é gerado pelo fornecedor, devolvido
// pelo agente em `tool_calls[].id`/`tool_call_id` e não se repete entre conversas, então
// distingue sessões concorrentes que compartilham o mesmo texto de abertura (ADR-020).
function firstCallId(messages: readonly unknown[]): string | undefined {
  for (const raw of messages) {
    if (!isRecord(raw)) continue
    if (raw.role === 'assistant' && Array.isArray(raw.tool_calls)) {
      for (const call of raw.tool_calls) {
        if (isRecord(call) && typeof call.id === 'string' && call.id.length > 0) return call.id
      }
    }
    if (raw.role === 'tool' && typeof raw.tool_call_id === 'string' && raw.tool_call_id.length > 0) {
      return raw.tool_call_id
    }
  }
  return undefined
}

// Fallback do primeiro turno, antes de existir qualquer tool call: o primeiro texto de
// usuário não vazio. Mensagens `system` ficam de fora de propósito — agentes injetam
// conteúdo volátil nelas (data, cwd, arquivos abertos), o que rotacionaria a chave a
// cada turno e anularia o roteamento.
function firstUserText(messages: readonly unknown[]): string | undefined {
  for (const raw of messages) {
    if (!isRecord(raw) || raw.role !== 'user') continue
    const text = extractPlainText(raw.content)
    if (text.length > 0) return text
  }
  return undefined
}

export function conversationAnchor(messages: readonly unknown[]): ConversationAnchor | undefined {
  const callId = firstCallId(messages)
  if (callId !== undefined) return { kind: 'call_id', value: callId }
  const text = firstUserText(messages)
  if (text !== undefined) return { kind: 'user_text', value: text }
  return undefined
}

// Deriva um identificador opaco de roteamento de cache. Só o digest sai do
// processo: nenhum trecho da conversa é enviado ou registrado por esta função.
// O tipo da âncora entra no digest para separar os dois regimes: um `call_id` e um
// texto de usuário idênticos nunca produzem a mesma chave.
export function buildPromptCacheKey(anchor: ConversationAnchor, toolNames: readonly string[]): string {
  const hash = createHash('sha256')
  hash.update(`${String(toolNames.length)}\n`)
  for (const name of toolNames) hash.update(`${name}\n`)
  hash.update('\u0000')
  hash.update(`${anchor.kind}\u0000`)
  hash.update(anchor.value)
  return `${CACHE_KEY_PREFIX}-${hash.digest('hex').slice(0, CACHE_KEY_HEX_LENGTH)}`
}

// Digest dos primeiros itens do `input`, usado só para detectar que o prefixo enviado
// mudou entre turnos. É unidirecional: permite comparar dois turnos sem revelar nada do
// conteúdo comparado.
export function buildPrefixFingerprint(input: readonly ResponsesInputItem[]): string {
  const hash = createHash('sha256')
  for (const item of input.slice(0, PREFIX_FINGERPRINT_ITEMS)) {
    hash.update(JSON.stringify(item))
    hash.update('\u0000')
  }
  return hash.digest('hex').slice(0, PREFIX_FINGERPRINT_HEX_LENGTH)
}

function convertTools(tools: unknown, shortNames: ShortNameMapping): ResponsesTool[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map((tool) => {
    const fn = isRecord(tool) && isRecord(tool.function) ? tool.function : {}
    const originalName = typeof fn.name === 'string' ? fn.name : ''
    const name = shortNames.originalToShort.get(originalName) ?? originalName
    const description = typeof fn.description === 'string' ? fn.description : undefined
    const parameters = isRecord(fn.parameters) ? normalizeToolSchema(fn.parameters) : { type: 'object', properties: {} }
    const strict = typeof fn.strict === 'boolean' ? fn.strict : undefined
    return {
      type: 'function' as const,
      name,
      ...(description === undefined ? {} : { description }),
      parameters,
      ...(strict === undefined ? {} : { strict }),
    }
  })
}

function convertToolChoice(toolChoice: unknown, shortNames: ShortNameMapping): ResponsesToolChoice | undefined {
  if (toolChoice === undefined) return undefined
  if (toolChoice === 'auto' || toolChoice === 'required' || toolChoice === 'none') return toolChoice
  if (
    isRecord(toolChoice) &&
    toolChoice.type === 'function' &&
    isRecord(toolChoice.function) &&
    typeof toolChoice.function.name === 'string'
  ) {
    const name = shortNames.originalToShort.get(toolChoice.function.name) ?? toolChoice.function.name
    return { type: 'function', name }
  }
  return undefined
}

function convertTextFormat(responseFormat: unknown): { format: ResponsesTextFormat } | undefined {
  if (!isRecord(responseFormat) || responseFormat.type !== 'json_schema' || !isRecord(responseFormat.json_schema)) {
    return undefined
  }
  const jsonSchema = responseFormat.json_schema
  const name = typeof jsonSchema.name === 'string' ? jsonSchema.name : undefined
  const strict = typeof jsonSchema.strict === 'boolean' ? jsonSchema.strict : undefined
  const schema = isRecord(jsonSchema.schema) ? jsonSchema.schema : undefined
  return {
    format: {
      type: 'json_schema',
      ...(name === undefined ? {} : { name }),
      ...(strict === undefined ? {} : { strict }),
      ...(schema === undefined ? {} : { schema }),
    },
  }
}

export function translateOpenAiToResponses(body: ChatBody, options: OpenAiToResponsesOptions): TranslatedResponsesRequest {
  const toolNames = declaredToolNames(body.tools)
  const shortNames = buildToolNameMap(toolNames)

  const anchor = conversationAnchor(body.messages)
  const promptCacheKey = anchor === undefined ? undefined : buildPromptCacheKey(anchor, toolNames)

  const input = convertMessages(body.messages, shortNames, options.reasoningReplay)
  const tools = convertTools(body.tools, shortNames)
  const toolChoice = convertToolChoice(body.tool_choice, shortNames)
  const textFormat = convertTextFormat(body.response_format)
  const parallelToolCalls = typeof body.parallel_tool_calls === 'boolean' ? body.parallel_tool_calls : undefined

  const request: ResponsesRequestBody = {
    model: options.model,
    instructions: '',
    store: false,
    stream: true,
    ...(tools !== undefined && parallelToolCalls !== undefined ? { parallel_tool_calls: parallelToolCalls } : {}),
    reasoning: { effort: options.effort ?? 'medium', summary: 'auto' },
    include: ['reasoning.encrypted_content'],
    ...(promptCacheKey === undefined ? {} : { prompt_cache_key: promptCacheKey }),
    input,
    ...(tools === undefined ? {} : { tools }),
    ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
    ...(textFormat === undefined ? {} : { text: textFormat }),
  }

  const metrics: ResponsesRequestMetrics = {
    ...(promptCacheKey === undefined ? {} : { promptCacheKey }),
    prefixFingerprint: buildPrefixFingerprint(input),
    inputItemCount: input.length,
    toolCount: tools?.length ?? 0,
    toolSchemaBytes: tools === undefined ? 0 : Buffer.byteLength(JSON.stringify(tools)),
  }

  return { request, shortNames, metrics }
}
