import { describe, expect, it } from 'vitest'
import { translateAnthropicEvent, type AnthropicStreamEvent } from '../src/translation/anthropic-to-openai.js'
import { translateOpenAiToAnthropic, type AnthropicRequestBody } from '../src/translation/openai-to-anthropic.js'
import { createStreamState } from '../src/translation/state.js'
import { buildToolNameMap } from '../src/translation/tool-names.js'
import type { ChatBody } from '../src/types.js'

const EPHEMERAL = { type: 'ephemeral' }

function chat(overrides: Partial<ChatBody> = {}): ChatBody {
  return { model: 'claude-cli', messages: [{ role: 'user', content: 'olá' }], ...overrides }
}

function translate(body: ChatBody, options: Partial<Parameters<typeof translateOpenAiToAnthropic>[1]> = {}): AnthropicRequestBody {
  return translateOpenAiToAnthropic(body, { model: 'claude-opus-5-5', defaultMaxTokens: 1000, ...options })
}

function cacheMarks(body: AnthropicRequestBody): number {
  return JSON.stringify(body).split('"cache_control"').length - 1
}

const TOOLS = [
  { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } },
  { type: 'function', function: { name: 'write_file', parameters: { type: 'object' } } },
]

describe('cache de prompt do Claude (ADR-030)', () => {
  it('marca automaticamente o fim das ferramentas, do sistema e da conversa', () => {
    const result = translate(
      chat({
        messages: [
          { role: 'system', content: 'regras' },
          { role: 'user', content: 'primeira' },
          { role: 'assistant', content: 'resposta' },
          { role: 'user', content: 'segunda' },
        ],
        tools: TOOLS,
      }),
    )
    expect(result.tools?.[0]).not.toHaveProperty('cache_control')
    expect(result.tools?.[1]).toMatchObject({ name: 'write_file', cache_control: EPHEMERAL })
    expect(result.system).toEqual([{ type: 'text', text: 'regras', cache_control: EPHEMERAL }])
    expect(result.messages.at(-1)?.content).toEqual([{ type: 'text', text: 'segunda', cache_control: EPHEMERAL }])
    expect(cacheMarks(result)).toBe(3)
  })

  it('não marca bloco de texto vazio nem blocos thinking', () => {
    const result = translate(chat({ messages: [{ role: 'user', content: '' }] }))
    expect(cacheMarks(result)).toBe(0)
  })

  it('respeita as marcas do cliente e não adiciona automáticas', () => {
    const result = translate(
      chat({
        messages: [
          { role: 'system', content: [{ type: 'text', text: 'fixo', cache_control: { type: 'ephemeral', ttl: '1h' } }] },
          { role: 'user', content: 'pergunta' },
        ],
        tools: TOOLS,
      }),
    )
    expect(result.system).toEqual([{ type: 'text', text: 'fixo', cache_control: EPHEMERAL }])
    expect(cacheMarks(result)).toBe(1)
  })

  it('aplica cache_control de mensagem ao último bloco e limita a 4 marcas', () => {
    const messages = Array.from({ length: 6 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `m${String(index)}`,
      cache_control: { type: 'ephemeral' },
    }))
    const result = translate(chat({ messages }))
    expect(cacheMarks(result)).toBe(4)
    // As marcas mantidas são as do fim, que cobrem o maior prefixo.
    expect(result.messages[0]?.content[0]).not.toHaveProperty('cache_control')
    expect(result.messages[5]?.content[0]).toMatchObject({ cache_control: EPHEMERAL })
  })

  it('sobe o cache_control da parte para o bloco tool_result', () => {
    const result = translate(
      chat({
        messages: [
          { role: 'user', content: 'leia' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'toolu_1', content: [{ type: 'text', text: 'ok', cache_control: { type: 'ephemeral' } }] },
        ],
      }),
    )
    expect(result.messages.at(-1)?.content).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok', cache_control: EPHEMERAL },
    ])
  })

  it('pode ser desligado', () => {
    expect(cacheMarks(translate(chat({ tools: TOOLS }), { promptCache: false }))).toBe(0)
  })
})

describe('tradução de requisição Claude: paridade', () => {
  it('leva imagens do resultado da ferramenta como blocos', () => {
    const result = translate(
      chat({
        messages: [
          { role: 'user', content: 'tire print' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'shot', arguments: '{}' } }] },
          {
            role: 'tool',
            tool_call_id: 'toolu_1',
            content: [
              { type: 'text', text: 'captura:' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            ],
          },
        ],
      }),
      { promptCache: false },
    )
    expect(result.messages.at(-1)?.content[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 'toolu_1',
      content: [
        { type: 'text', text: 'captura:' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ],
    })
  })

  it('traduz response_format json_schema para output_config.format junto com o effort', () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } }
    const result = translate(
      chat({ response_format: { type: 'json_schema', json_schema: { name: 'r', schema } } }),
      { effort: 'high', promptCache: false },
    )
    expect(result.output_config).toEqual({ effort: 'high', format: { type: 'json_schema', schema } })
  })

  it('traduz response_format json_object para instrução de sistema', () => {
    const result = translate(chat({ response_format: { type: 'json_object' } }), { promptCache: false })
    expect(result.system?.at(-1)?.text).toMatch(/JSON/u)
    expect(result.output_config).toBeUndefined()
  })

  it('aceita max_completion_tokens com precedência sobre max_tokens', () => {
    expect(translate(chat({ max_completion_tokens: 321, max_tokens: 50 })).max_tokens).toBe(321)
  })

  it('troca nomes de ferramenta inválidos em ferramentas, histórico e tool_choice', () => {
    const toolNames = buildToolNameMap(['files.read'])
    const result = translate(
      chat({
        messages: [
          { role: 'user', content: 'x' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'files.read', arguments: '{}' } }] },
        ],
        tools: [{ type: 'function', function: { name: 'files.read', parameters: { type: 'object' } } }],
        tool_choice: { type: 'function', function: { name: 'files.read' } },
      }),
      { toolNames, promptCache: false },
    )
    expect(result.tools?.[0]).toMatchObject({ name: 'files_read' })
    expect(result.messages[1]?.content[0]).toMatchObject({ type: 'tool_use', name: 'files_read' })
    expect(result.tool_choice).toEqual({ type: 'tool', name: 'files_read' })
  })

  it('reinsere thinking assinado antes do tool_use quando o thinking está ligado', () => {
    const thinking = { type: 'thinking', thinking: 'plano', signature: 'sig' }
    const messages = [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'toolu_1', content: 'ok' },
    ]
    const lookup = (id: string) => (id === 'toolu_1' ? [thinking] : undefined)

    const withThinking = translate(chat({ messages }), { effort: 'high', thinkingReplay: lookup, promptCache: false })
    expect(withThinking.messages[1]?.content.map((block) => block.type)).toEqual(['thinking', 'tool_use'])
    expect(withThinking.messages[1]?.content[0]).toEqual(thinking)

    const withoutThinking = translate(chat({ messages }), { thinkingReplay: lookup, promptCache: false })
    expect(withoutThinking.messages[1]?.content.map((block) => block.type)).toEqual(['tool_use'])
  })
})

function runEvents(events: AnthropicStreamEvent[], state = createStreamState('m', 'id', 1)) {
  const steps = events.map((event) => translateAnthropicEvent(event, state))
  return { state, chunks: steps.flatMap((step) => step.chunks) }
}

describe('tradução de stream Claude: paridade', () => {
  it('soma tokens de cache em prompt_tokens e expõe cached_tokens', () => {
    const { chunks, state } = runEvents([
      {
        type: 'message_start',
        message: { id: 'msg', model: 'm', usage: { input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90 } },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    ])
    expect(chunks.at(-1)?.usage).toEqual({
      prompt_tokens: 1000,
      completion_tokens: 5,
      total_tokens: 1005,
      prompt_tokens_details: { cached_tokens: 900 },
    })
    expect(state.cacheCreationTokens).toBe(90)
  })

  it('signature_delta não cria tool call fantasma e o bloco assinado é capturado', () => {
    const { chunks, state } = runEvents([
      { type: 'message_start', message: { id: 'msg', model: 'm' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'pensa' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'assinatura' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_9', name: 'f' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    ])
    const toolCalls = chunks.flatMap((chunk) => chunk.choices[0]?.delta.tool_calls ?? [])
    expect(toolCalls).toEqual([{ index: 0, id: 'toolu_9', type: 'function', function: { name: 'f', arguments: '' } }])
    expect(state.replay.items).toEqual([{ type: 'thinking', thinking: 'pensa', signature: 'assinatura' }])
    expect(state.replay.toolCallIds).toEqual(['toolu_9'])
  })

  it('não captura thinking sem assinatura e captura redacted_thinking', () => {
    const { state } = runEvents([
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'cifrado' } },
      { type: 'content_block_stop', index: 1 },
    ])
    expect(state.replay.items).toEqual([{ type: 'redacted_thinking', data: 'cifrado' }])
  })

  it('devolve o nome original da ferramenta renomeada', () => {
    const state = createStreamState('m', 'id', 1, buildToolNameMap(['files.read']))
    const { chunks } = runEvents(
      [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'files_read' } }],
      state,
    )
    expect(chunks[0]?.choices[0]?.delta.tool_calls?.[0]?.function?.name).toBe('files.read')
  })

  it.each([
    ['pause_turn', 'stop'],
    ['model_context_window_exceeded', 'length'],
  ])('mapeia stop_reason %s para %s', (reason, expected) => {
    const { chunks } = runEvents([{ type: 'message_delta', delta: { stop_reason: reason } }])
    expect(chunks[0]?.choices[0]?.finish_reason).toBe(expected)
  })
})
