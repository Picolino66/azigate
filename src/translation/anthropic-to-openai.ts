import { baseChunk, originalToolName, rememberToolCallId, roleDelta, trackToolCall, type OpenAiChunk, type OpenAiUsage, type StreamState, type TranslatedStreamStep } from './state.js'

export type AnthropicStopReason = string

export interface AnthropicUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export type AnthropicStreamEvent =
  | { type: 'message_start'; message: { id: string; model: string; usage?: AnthropicUsage } }
  | {
      type: 'content_block_start'
      index: number
      content_block:
        | { type: 'text' }
        | { type: 'thinking'; thinking?: string; signature?: string }
        | { type: 'redacted_thinking'; data?: string }
        | { type: 'tool_use'; id: string; name: string }
        | { type: string }
    }
  | {
      type: 'content_block_delta'
      index: number
      delta:
        | { type: 'text_delta'; text: string }
        | { type: 'thinking_delta'; thinking: string }
        | { type: 'signature_delta'; signature: string }
        | { type: 'input_json_delta'; partial_json: string }
        | { type: string }
    }
  | { type: 'content_block_stop'; index: number }
  | { type: 'message_delta'; delta: { stop_reason?: AnthropicStopReason | null }; usage?: AnthropicUsage }
  | { type: 'message_stop' }
  | { type: 'error'; error: { message?: string; type?: string } }

export type { OpenAiChunk, OpenAiChunkDelta, OpenAiUsage, TranslatedStreamStep } from './state.js'

const ANTHROPIC_EVENT_TYPES = new Set([
  'message_start',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'message_delta',
  'message_stop',
  'error',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isAnthropicStreamEvent(value: unknown): value is AnthropicStreamEvent {
  return isRecord(value) && typeof value.type === 'string' && ANTHROPIC_EVENT_TYPES.has(value.type)
}

const STOP_REASON_MAP: Record<string, string> = {
  end_turn: 'stop',
  max_tokens: 'length',
  tool_use: 'tool_calls',
  stop_sequence: 'stop',
  refusal: 'content_filter',
  pause_turn: 'stop',
  model_context_window_exceeded: 'length',
}

function recordInputUsage(state: StreamState, usage: AnthropicUsage | undefined): void {
  if (!usage) return
  if (usage.input_tokens !== undefined) state.inputTokens = usage.input_tokens
  if (usage.cache_read_input_tokens !== undefined) state.cacheReadTokens = usage.cache_read_input_tokens
  if (usage.cache_creation_input_tokens !== undefined) state.cacheCreationTokens = usage.cache_creation_input_tokens
}

// Na Messages API `input_tokens` exclui o que veio do cache; no formato OpenAI
// `prompt_tokens` é o input inteiro e `cached_tokens` é a parte lida do cache.
function promptTokens(state: StreamState): number | undefined {
  if (state.inputTokens === undefined && state.cacheReadTokens === undefined && state.cacheCreationTokens === undefined) {
    return undefined
  }
  return (state.inputTokens ?? 0) + (state.cacheReadTokens ?? 0) + (state.cacheCreationTokens ?? 0)
}

function isText(value: unknown): value is string {
  return typeof value === 'string'
}

function hasStringField<K extends string>(value: object, key: K): value is Record<K, string> {
  return isText((value as Record<string, unknown>)[key])
}

function mapStopReason(reason: string | null | undefined): string {
  if (reason === null || reason === undefined) return 'stop'
  return STOP_REASON_MAP[reason] ?? 'stop'
}

export function translateAnthropicEvent(event: AnthropicStreamEvent, state: StreamState): TranslatedStreamStep {
  switch (event.type) {
    case 'message_start': {
      state.id = event.message.id
      state.model = event.message.model
      recordInputUsage(state, event.message.usage)
      return { chunks: [], done: false }
    }

    case 'content_block_start': {
      const block = event.content_block
      if (block.type === 'tool_use' && hasStringField(block, 'id') && hasStringField(block, 'name')) {
        rememberToolCallId(state, block.id)
        const track = trackToolCall(state, String(event.index))
        const role = roleDelta(state)
        return {
          chunks: [
            baseChunk(state, {
              ...role,
              tool_calls: [
                {
                  index: track.openAiIndex,
                  id: block.id,
                  type: 'function',
                  function: { name: originalToolName(state, block.name), arguments: '' },
                },
              ],
            }),
          ],
          done: false,
        }
      }
      if (block.type === 'text') {
        const role = roleDelta(state)
        if (!role) return { chunks: [], done: false }
        return { chunks: [baseChunk(state, role)], done: false }
      }
      if (block.type === 'thinking') {
        const thinking = hasStringField(block, 'thinking') ? block.thinking : ''
        const signature = hasStringField(block, 'signature') ? block.signature : ''
        state.replay.pendingBlocks.set(event.index, { type: 'thinking', thinking, signature })
        return { chunks: [], done: false }
      }
      if (block.type === 'redacted_thinking' && hasStringField(block, 'data')) {
        state.replay.pendingBlocks.set(event.index, { type: 'redacted_thinking', data: block.data })
      }
      return { chunks: [], done: false }
    }

    case 'content_block_delta': {
      const delta = event.delta
      if (delta.type === 'text_delta' && hasStringField(delta, 'text')) {
        return { chunks: [baseChunk(state, { content: delta.text })], done: false }
      }
      if (delta.type === 'thinking_delta' && hasStringField(delta, 'thinking')) {
        const pending = state.replay.pendingBlocks.get(event.index)
        if (pending?.type === 'thinking') pending.thinking = `${String(pending.thinking)}${delta.thinking}`
        return { chunks: [baseChunk(state, { reasoning_content: delta.thinking })], done: false }
      }
      if (delta.type === 'signature_delta' && hasStringField(delta, 'signature')) {
        const pending = state.replay.pendingBlocks.get(event.index)
        if (pending?.type === 'thinking') pending.signature = `${String(pending.signature)}${delta.signature}`
        return { chunks: [], done: false }
      }
      // Só `input_json_delta` pertence a tool calls; outros deltas (inclusive tipos
      // futuros) não podem criar uma chamada de ferramenta fantasma.
      if (delta.type !== 'input_json_delta' || !hasStringField(delta, 'partial_json')) return { chunks: [], done: false }
      const track = trackToolCall(state, String(event.index))
      return {
        chunks: [
          baseChunk(state, {
            tool_calls: [{ index: track.openAiIndex, function: { arguments: delta.partial_json } }],
          }),
        ],
        done: false,
      }
    }

    case 'content_block_stop': {
      const pending = state.replay.pendingBlocks.get(event.index)
      if (pending) {
        state.replay.pendingBlocks.delete(event.index)
        const signed = pending.type === 'redacted_thinking' || (isText(pending.signature) && pending.signature.length > 0)
        if (signed) state.replay.items.push(pending)
      }
      return { chunks: [], done: false }
    }

    case 'message_delta': {
      const chunks: OpenAiChunk[] = []
      if (event.delta.stop_reason !== undefined && event.delta.stop_reason !== null) {
        chunks.push(baseChunk(state, {}, mapStopReason(event.delta.stop_reason)))
      }
      recordInputUsage(state, event.usage)
      if (event.usage?.output_tokens !== undefined) {
        const prompt = promptTokens(state)
        const usage: OpenAiUsage = {
          ...(prompt === undefined ? {} : { prompt_tokens: prompt }),
          completion_tokens: event.usage.output_tokens,
          total_tokens: (prompt ?? 0) + event.usage.output_tokens,
          ...(state.cacheReadTokens === undefined ? {} : { prompt_tokens_details: { cached_tokens: state.cacheReadTokens } }),
        }
        chunks.push({ ...baseChunk(state, {}), choices: [], usage })
      }
      return { chunks, done: false }
    }

    case 'message_stop':
      return { chunks: [], done: true }

    case 'error':
      return { chunks: [], done: true, errored: true }
  }
}
