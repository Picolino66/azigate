import { describe, expect, it } from 'vitest'
import { normalizeCallId, translateOpenAiToResponses } from '../src/translation/openai-to-responses.js'
import { translateResponsesEvent, type ResponsesStreamEvent } from '../src/translation/responses-to-openai.js'
import { createStreamState } from '../src/translation/state.js'
import { normalizeToolSchema } from '../src/translation/tool-schema.js'
import { buildToolNameMap } from '../src/translation/tool-names.js'
import type { ChatBody } from '../src/types.js'

function chat(overrides: Partial<ChatBody> = {}): ChatBody {
  return { model: 'codex-cli', messages: [{ role: 'user', content: 'olá' }], ...overrides }
}

describe('tradução de requisição Codex: paridade', () => {
  it('converte mensagens developer em mensagens developer (antes eram descartadas)', () => {
    const { request } = translateOpenAiToResponses(
      chat({ messages: [{ role: 'developer', content: 'regra' }, { role: 'user', content: 'oi' }] }),
      { model: 'gpt-5.4' },
    )
    expect(request.input[0]).toEqual({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'regra' }] })
  })

  it('reinsere o raciocínio cifrado antes do function_call correspondente', () => {
    const reasoning = { type: 'reasoning', summary: [], encrypted_content: 'enc' }
    const { request } = translateOpenAiToResponses(
      chat({
        messages: [
          { role: 'user', content: 'x' },
          { role: 'assistant', content: null, tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'f', arguments: '{}' } },
            { id: 'call_2', type: 'function', function: { name: 'f', arguments: '{}' } },
          ] },
          { role: 'tool', tool_call_id: 'call_1', content: 'a' },
          { role: 'tool', tool_call_id: 'call_2', content: 'b' },
        ],
      }),
      { model: 'gpt-5.4', reasoningReplay: (id) => (id === 'call_1' || id === 'call_2' ? [reasoning] : undefined) },
    )
    expect(request.input.map((item) => item.type)).toEqual([
      'message', 'reasoning', 'function_call', 'function_call', 'function_call_output', 'function_call_output',
    ])
    expect(request.input[1]).toEqual(reasoning)
  })

  it('encurta call_id acima de 64 caracteres igualmente na chamada e na saída', () => {
    const longId = `call_${'x'.repeat(80)}`
    const { request } = translateOpenAiToResponses(
      chat({
        messages: [
          { role: 'user', content: 'x' },
          { role: 'assistant', content: null, tool_calls: [{ id: longId, type: 'function', function: { name: 'f', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: longId, content: 'ok' },
        ],
      }),
      { model: 'gpt-5.4' },
    )
    const ids = request.input.flatMap((item) =>
      item.type === 'function_call' || item.type === 'function_call_output' ? [item.call_id] : [])
    expect(ids).toHaveLength(2)
    expect(ids[0]).toBe(ids[1])
    expect(ids[0]?.length).toBeLessThanOrEqual(64)
    expect(normalizeCallId('curto')).toBe('curto')
  })

  it('leva imagens do resultado da ferramenta e mantém texto puro como string', () => {
    const { request } = translateOpenAiToResponses(
      chat({
        messages: [
          { role: 'user', content: 'x' },
          { role: 'assistant', content: null, tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'f', arguments: '{}' } },
            { id: 'call_2', type: 'function', function: { name: 'f', arguments: '{}' } },
          ] },
          { role: 'tool', tool_call_id: 'call_1', content: [
            { type: 'text', text: 'print' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ] },
          { role: 'tool', tool_call_id: 'call_2', content: [{ type: 'text', text: 'só texto' }] },
        ],
      }),
      { model: 'gpt-5.4' },
    )
    const outputs = request.input.filter((item) => item.type === 'function_call_output')
    expect(outputs[0]).toMatchObject({ output: [
      { type: 'input_text', text: 'print' },
      { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
    ] })
    expect(outputs[1]).toMatchObject({ output: 'só texto' })
  })

  it('normaliza oneOf de constantes em enum nas ferramentas', () => {
    const { request } = translateOpenAiToResponses(
      chat({
        tools: [{ type: 'function', function: { name: 'f', parameters: {
          type: 'object',
          properties: { mode: { description: 'Modo', oneOf: [
            { const: 'fast', description: 'rápido' },
            { const: 'safe', description: 'seguro' },
          ] } },
        } } }],
      }),
      { model: 'gpt-5.4' },
    )
    expect(request.tools?.[0]?.parameters).toEqual({
      type: 'object',
      properties: { mode: { type: 'string', enum: ['fast', 'safe'], description: 'Modo\n- fast: rápido\n- safe: seguro' } },
    })
  })

  it('troca caracteres inválidos do nome da ferramenta de forma reversível', () => {
    const { request, shortNames } = translateOpenAiToResponses(
      chat({ tools: [{ type: 'function', function: { name: 'files.read', parameters: { type: 'object' } } }] }),
      { model: 'gpt-5.4' },
    )
    expect(request.tools?.[0]?.name).toBe('files_read')
    expect(shortNames.shortToOriginal.get('files_read')).toBe('files.read')
  })
})

describe('normalizeToolSchema', () => {
  it('mantém uniões que não são só constantes e não toca em enum/default', () => {
    const schema = {
      type: 'object',
      properties: {
        a: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        b: { enum: [{ oneOf: [] }], default: { oneOf: [{ const: 1 }] } },
        c: { oneOf: [{ const: 'x' }, { const: 2 }] },
      },
    }
    expect(normalizeToolSchema(schema)).toEqual(schema)
  })
})

function run(events: ResponsesStreamEvent[]) {
  const state = createStreamState('m', 'id', 1)
  const steps = events.map((event) => translateResponsesEvent(event, state))
  return { state, steps }
}

describe('tradução de stream Codex: paridade', () => {
  it.each(['response.failed', 'error'] as const)('%s encerra o stream como erro', (type) => {
    const { steps } = run([{ type }])
    expect(steps[0]).toEqual({ chunks: [], done: true, errored: true })
  })

  it('captura o raciocínio cifrado e os call_id da resposta', () => {
    const { state, steps } = run([
      { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', encrypted_content: 'enc' } },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'call_7', name: 'f' } },
    ])
    expect(steps[0]?.chunks).toEqual([])
    expect(state.replay.items).toEqual([{ type: 'reasoning', summary: [], encrypted_content: 'enc' }])
    expect(state.replay.toolCallIds).toEqual(['call_7'])
  })

  it('devolve o nome original da ferramenta renomeada', () => {
    const state = createStreamState('m', 'id', 1, buildToolNameMap(['files.read']))
    const step = translateResponsesEvent(
      { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'c', name: 'files_read' } },
      state,
    )
    expect(step.chunks[0]?.choices[0]?.delta.tool_calls?.[0]?.function?.name).toBe('files.read')
  })
})
