import { mkdtemp, rm } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
import { createTestConfig, type AppConfig } from '../src/config.js'
import { writeTokenFile } from '../src/providers/oauth/token-store.js'
import { MockUpstream } from './mock-upstream.js'

const KEY_A = 'gateway-test-secret'
const KEY_B = 'gateway-other-secret'

function headersFor(key: string) {
  return { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
}

type SseEventData = Record<string, unknown> & { type: string }

function sse(events: SseEventData[]): string {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

function sseResponse(response: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'content-type': 'text/event-stream', ...headers })
  response.end(body)
}

const CREATED = { type: 'response.created', response: { id: 'resp_1', model: 'gpt-5.4', created_at: 1 } }
const COMPLETED = { type: 'response.completed', response: { usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } }

function codexToolTurn(callId: string, encrypted: string): SseEventData[] {
  return [
    CREATED,
    { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', encrypted_content: encrypted, summary: [] } },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: callId, name: 'read_file' } },
    { type: 'response.function_call_arguments.done', output_index: 1, arguments: '{}' },
    COMPLETED,
  ]
}

const CODEX_TEXT = [CREATED, { type: 'response.output_text.delta', delta: 'fim' }, COMPLETED]

const TOOLS = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }]

function secondTurn(callId: string) {
  return [
    { role: 'user', content: 'leia' },
    { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: callId, content: 'conteúdo' },
  ]
}

function claudeToolTurn(callId: string): SseEventData[] {
  return [
    { type: 'message_start', message: { id: 'msg_1', model: 'claude-opus-5-5', usage: { input_tokens: 4, cache_read_input_tokens: 100 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plano' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: callId, name: 'read_file' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ]
}

const CLAUDE_TEXT: SseEventData[] = [
  { type: 'message_start', message: { id: 'msg_2', model: 'claude-opus-5-5', usage: { input_tokens: 4 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'fim' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
]

describe('paridade dos model adapters com o CLIProxyAPI (integração)', () => {
  let codex: MockUpstream
  let claude: MockUpstream
  let codexUrl: URL
  let claudeUrl: URL
  let secretsDir: string
  let codexTokenFile: string
  let claudeTokenFile: string
  const apps: ReturnType<typeof createApp>[] = []

  beforeEach(async () => {
    codex = new MockUpstream()
    codexUrl = await codex.start()
    claude = new MockUpstream()
    claudeUrl = await claude.start()
    secretsDir = await mkdtemp(join(tmpdir(), 'azigate-parity-'))
    codexTokenFile = join(secretsDir, 'codex-oauth.json')
    claudeTokenFile = join(secretsDir, 'claude-oauth.json')
    const token = { accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000 }
    await writeTokenFile(codexTokenFile, token)
    await writeTokenFile(claudeTokenFile, token)
  })

  afterEach(async () => {
    await Promise.all(apps.splice(0).map(async (app) => app.close()))
    await Promise.all([codex.close(), claude.close()])
    await rm(secretsDir, { recursive: true, force: true })
  })

  function appFor(overrides: Partial<AppConfig> = {}) {
    const app = createApp(
      createTestConfig({
        gatewayApiKeys: [KEY_A, KEY_B],
        codexBaseUrl: codexUrl,
        claudeBaseUrl: claudeUrl,
        codexTokenFile,
        claudeTokenFile,
        enableCodexCli: true,
        enableClaudeCli: true,
        ...overrides,
      }),
    )
    apps.push(app)
    return app
  }

  function post(app: ReturnType<typeof createApp>, payload: Record<string, unknown>, key = KEY_A) {
    return app.inject({ method: 'POST', url: '/v1/chat/completions', headers: headersFor(key), payload })
  }

  describe('fim de stream sem evento terminal', () => {
    it('Codex response.failed vira 502 sem resposta vazia de sucesso', async () => {
      codex.setHandler((_request, response) => {
        sseResponse(response, 200, sse([CREATED, { type: 'response.failed', response: { error: { message: 'interno' } } }]))
      })
      const response = await post(appFor(), { model: 'codex-cli', messages: [{ role: 'user', content: 'oi' }] })
      expect(response.statusCode).toBe(502)
      expect(response.body).not.toContain('interno')
    })

    it('Codex cortado depois do início devolve evento error e nunca [DONE]', async () => {
      codex.setHandler((_request, response) => {
        sseResponse(response, 200, sse([CREATED, { type: 'response.output_text.delta', delta: 'parcial' }]))
      })
      const response = await post(appFor(), { model: 'codex-cli', stream: true, messages: [{ role: 'user', content: 'oi' }] })
      expect(response.body).toContain('parcial')
      expect(response.body).toContain('event: error')
      expect(response.body).not.toContain('[DONE]')
    })

    it('Claude sem message_stop vira 502', async () => {
      claude.setHandler((_request, response) => {
        sseResponse(response, 200, sse(CLAUDE_TEXT.slice(0, 3)))
      })
      const response = await post(appFor(), { model: 'claude-cli-opus-5.5', messages: [{ role: 'user', content: 'oi' }] })
      expect(response.statusCode).toBe(502)
    })
  })

  describe('replay de raciocínio (ADR-030)', () => {
    it('Codex reenvia o raciocínio cifrado só para a mesma credencial', async () => {
      codex.setHandler((request, response) => {
        const body = JSON.parse(request.body) as { input: Array<{ type: string }> }
        const isSecondTurn = body.input.some((item) => item.type === 'function_call_output')
        sseResponse(response, 200, sse(isSecondTurn ? CODEX_TEXT : codexToolTurn('call_1', 'cifrado-1')))
      })
      const app = appFor()
      const first = await post(app, { model: 'codex-cli', messages: [{ role: 'user', content: 'leia' }], tools: TOOLS })
      expect(first.statusCode).toBe(200)
      expect(first.body).not.toContain('cifrado-1')

      await post(app, { model: 'codex-cli', messages: secondTurn('call_1'), tools: TOOLS })
      const replayed = JSON.parse(codex.requests[1]?.body ?? '{}') as { input: Array<Record<string, unknown>> }
      expect(replayed.input.map((item) => item.type)).toEqual(['message', 'reasoning', 'function_call', 'function_call_output'])
      expect(replayed.input[1]).toEqual({ type: 'reasoning', summary: [], encrypted_content: 'cifrado-1' })

      await post(app, { model: 'codex-cli', messages: secondTurn('call_1'), tools: TOOLS }, KEY_B)
      const otherCredential = JSON.parse(codex.requests[2]?.body ?? '{}') as { input: Array<Record<string, unknown>> }
      expect(otherCredential.input.some((item) => item.type === 'reasoning')).toBe(false)
    })

    it('Codex não guarda nada quando o replay está desligado', async () => {
      codex.setHandler((request, response) => {
        const body = JSON.parse(request.body) as { input: Array<{ type: string }> }
        const isSecondTurn = body.input.some((item) => item.type === 'function_call_output')
        sseResponse(response, 200, sse(isSecondTurn ? CODEX_TEXT : codexToolTurn('call_1', 'cifrado-1')))
      })
      const app = appFor({ reasoningReplayMaxBytes: 0 })
      await post(app, { model: 'codex-cli', messages: [{ role: 'user', content: 'leia' }], tools: TOOLS })
      await post(app, { model: 'codex-cli', messages: secondTurn('call_1'), tools: TOOLS })
      expect(codex.requests[1]?.body).not.toContain('cifrado-1')
    })

    it('Claude reenvia o thinking assinado antes do tool_use e aplica cache de prompt', async () => {
      claude.setHandler((request, response) => {
        const isSecondTurn = request.body.includes('tool_result')
        sseResponse(response, 200, sse(isSecondTurn ? CLAUDE_TEXT : claudeToolTurn('toolu_1')))
      })
      const app = appFor()
      const first = await post(app, {
        model: 'claude-cli-opus-5.5',
        reasoning_effort: 'high',
        messages: [{ role: 'user', content: 'leia' }],
        tools: TOOLS,
      })
      expect(first.statusCode).toBe(200)
      expect(first.json()).toMatchObject({ usage: { prompt_tokens: 104, prompt_tokens_details: { cached_tokens: 100 } } })

      await post(app, { model: 'claude-cli-opus-5.5', reasoning_effort: 'high', messages: secondTurn('toolu_1'), tools: TOOLS })
      const body = JSON.parse(claude.requests[1]?.body ?? '{}') as {
        messages: Array<{ role: string; content: Array<Record<string, unknown>> }>
        tools: Array<Record<string, unknown>>
      }
      expect(body.messages[1]?.content.slice(0, 2)).toEqual([
        { type: 'thinking', thinking: 'plano', signature: 'sig' },
        { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} },
      ])
      expect(body.tools.at(-1)).toMatchObject({ cache_control: { type: 'ephemeral' } })
      expect(body.messages.at(-1)?.content.at(-1)).toMatchObject({ cache_control: { type: 'ephemeral' } })
    })
  })

  it('429 com cota esgotada devolve Retry-After da janela sem novas tentativas', async () => {
    codex.setHandler((_request, response) => {
      response.writeHead(429, {
        'content-type': 'application/json',
        'x-codex-primary-used-percent': '100',
        'x-codex-primary-reset-after-seconds': '1800',
      })
      response.end('{}')
    })
    const response = await post(appFor({ upstreamMaxRetries: 2 }), { model: 'codex-cli', messages: [{ role: 'user', content: 'oi' }] })
    expect(response.statusCode).toBe(429)
    expect(response.headers['retry-after']).toBe('1800')
    expect(codex.requests).toHaveLength(1)
  })

  describe('gzip opcional do corpo enviado ao Claude', () => {
    const bigMessage = { role: 'user', content: 'x'.repeat(10_000) }

    it('comprime corpos grandes quando ligado', async () => {
      claude.setHandler((_request, response) => sseResponse(response, 200, sse(CLAUDE_TEXT)))
      const response = await post(appFor({ claudeGzipRequests: true }), { model: 'claude-cli-opus-5.5', messages: [bigMessage] })
      expect(response.statusCode).toBe(200)
      const recorded = claude.requests[0]
      expect(recorded?.headers['content-encoding']).toBe('gzip')
      const decoded = JSON.parse(gunzipSync(recorded?.rawBody ?? Buffer.alloc(0)).toString('utf8')) as { model: string }
      expect(decoded.model).toBe('claude-opus-5-5')
    })

    it('reenvia sem compressão quando o fornecedor responde 415', async () => {
      claude.setHandler((request, response) => {
        if (request.headers['content-encoding'] === 'gzip') {
          response.writeHead(415)
          response.end()
          return
        }
        sseResponse(response, 200, sse(CLAUDE_TEXT))
      })
      const response = await post(appFor({ claudeGzipRequests: true }), { model: 'claude-cli-opus-5.5', messages: [bigMessage] })
      expect(response.statusCode).toBe(200)
      expect(claude.requests).toHaveLength(2)
      expect(claude.requests[1]?.headers['content-encoding']).toBeUndefined()
    })

    it('não comprime por padrão', async () => {
      claude.setHandler((_request, response) => sseResponse(response, 200, sse(CLAUDE_TEXT)))
      await post(appFor(), { model: 'claude-cli-opus-5.5', messages: [bigMessage] })
      expect(claude.requests[0]?.headers['content-encoding']).toBeUndefined()
    })
  })
})
