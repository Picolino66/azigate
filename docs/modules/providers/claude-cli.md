# Provider Claude CLI

> **Model adapter** do Model Plane: `claude-cli-*` usa o modelo Claude pelo gateway, não
> executa o Claude Code. Para o Claude Code como agente completo (login oficial, sem OAuth
> próprio), use o provider `claude` do [Agent Plane](../agents/claude-agent.md).

## Descrição

Aliases Claude que falam diretamente com a **Messages API** da Anthropic
(`https://api.anthropic.com/v1/messages`), autenticados pela assinatura do
operador via OAuth — não por API key. Quatro modelos versionados (Opus 5.5, Fable 5.1,
Sonnet 5 e Haiku 4.5) mais o sinônimo `claude-cli` (Opus 5.5), espelhando o seletor da
assinatura, conforme o [ADR-021](../../../adr/ADR-021-catalogo-claude-geracao-5.md) e o
[ADR-027](../../../adr/ADR-027-catalogo-claude-espelha-seletor.md).

## Localização no código

`src/providers/anthropic-client.ts`, `src/providers/oauth/claude-oauth.ts`,
`src/providers/oauth/login-claude.ts`, `src/translation/openai-to-anthropic.ts`,
`src/translation/anthropic-to-openai.ts`, `src/translation/tool-names.ts`,
`src/providers/reasoning-replay.ts`, `src/providers/http-retry.ts` e
`src/providers/reasoning-effort.ts`.

## Entrada

Mensagens textuais ou multimodais (imagem, documento), function tools (resultados com
texto e imagem), `tool_choice`, `parallel_tool_calls`, `max_completion_tokens`/`max_tokens`,
`response_format` e `cache_control` `ephemeral` em partes, mensagens e ferramentas. O campo público `model` seleciona apenas um
alias fechado; `reasoning_effort` ou `reasoning.effort` aceita `low`, `medium`,
`high`, `xhigh` ou `max`.

## Saída

Chat Completion com `content`/`tool_calls`, em JSON (buffer) ou SSE incremental
real, conforme o `stream` do pedido — que afeta apenas a resposta ao cliente,
nunca o formato pedido à Messages API.

## Dependências

Token OAuth da assinatura salvo em `CLAUDE_TOKEN_FILE` (obtido uma vez com
`npm run login:claude`) e `ENABLE_CLAUDE_CLI=true`.

## Regras de negócio

- `max_tokens` é obrigatório na Messages API; quando o cliente não o envia, o gateway
  aplica o default fixo de 64000. O thinking adaptativo consome esse limite, e um valor
  baixo cortaria a resposta (`finish_reason: length`) em efforts altos; como a negociação
  é sempre SSE, o limite alto não causa timeout HTTP.
- Cada alias mapeia para um único `model` completo enviado à API;
  `claude-cli` equivale a Opus 5.5. Alias `claude-cli-*` fora do catálogo recebe
  `400 invalid_model`, sem fallback para o upstream.
- Omissão ou effort incompatível aplica o padrão do catálogo: `medium` no Opus 5.5
  e `high` no Fable 5.1 e no Sonnet 5. Haiku 4.5 nunca recebe `thinking`.
- Opus 5.5 e Fable 5.1 recusam `tool_choice` forçado: `required` e função nomeada
  são enviados como `{type:auto}`, e `auto`/`none` passam inalterados. Quando `thinking` está ativo, `temperature`
  e `top_p` são omitidos (a API rejeita a combinação em alguns modelos).
- O formato plano (`reasoning_effort`) tem precedência sobre o aninhado
  (`reasoning.effort`); `reasoning: false` usa o default do modelo.
- Ferramentas nativas não-`function` (ex.: `web_search_*`) são preservadas de
  forma opaca; `allowed_domains`/`blocked_domains` vazios são removidos porque a
  API rejeita array vazio nesses campos.
- A negociação com o fornecedor é sempre SSE (`stream: true` no corpo e
  `Accept: text/event-stream`), independentemente do `stream` pedido pelo cliente
  (ADR-019).
- Streaming é incremental real: cada evento SSE (`content_block_delta`,
  `message_delta`, etc.) vira um chunk OpenAI assim que chega, sem heartbeat nem
  buffer da resposta inteira.
- Erro antes do primeiro byte vira status HTTP (`anthropic_upstream_error`,
  `anthropic_timeout`, `anthropic_connection_error`); erro depois do início do
  stream vira evento `error` sanitizado, sem `[DONE]`.
- Autenticação sem técnicas de "cloaking"/fingerprint do cliente oficial — risco
  aceito e documentado no adendo do [ADR-018](../../../adr/ADR-018-credencial-oauth-da-assinatura.md).
- Quando a Anthropic responde com `retry-after`, o valor é normalizado para segundos
  inteiros e devolvido ao cliente no cabeçalho `retry-after`; valor inválido é
  descartado. O driver de streaming é compartilhado com o Codex, então a regra é a
  mesma nos dois adaptadores CLI.
- A telemetria registra `usageObserved`, indicando se o provedor chegou a reportar
  `usage` no stream. As métricas de forma do prompt (`promptCacheKey`,
  `prefixFingerprint`, `requestBodyBytes`, `inputItemCount`, `toolCount`,
  `toolSchemaBytes`) existem apenas no adaptador Codex.

- Cache de prompt ([ADR-030](../../../adr/ADR-030-cache-de-prompt-e-replay-de-raciocinio.md)):
  o `cache_control` do cliente é preservado (até 4 marcas, só `type: ephemeral`) e, sem
  ele, o gateway marca a última ferramenta, o último bloco de sistema e o último bloco da
  conversa. `CLAUDE_PROMPT_CACHE=false` desliga as marcas automáticas. O `usage` soma
  `input_tokens`, `cache_read_input_tokens` e `cache_creation_input_tokens` em
  `prompt_tokens` e expõe a leitura em `cached_tokens`. A telemetria registra
  `cacheReadInputTokens` e `cacheCreationInputTokens`.
- Thinking assinado: os blocos `thinking`/`redacted_thinking` com assinatura de uma
  resposta com `tool_use` ficam na guarda local (`ReasoningReplayStore`) e são reinseridos,
  sem modificação, antes do `tool_use` correspondente no turno seguinte, só quando o
  thinking está ligado. Um `signature_delta` nunca vira tool call (antes criava uma
  tool call fantasma).
- Nomes de ferramenta fora de `[A-Za-z0-9_-]{1,64}` são trocados de forma reversível
  (`buildToolNameMap`) em `tools`, no histórico e em `tool_choice`, e o stream devolve
  o nome original.
- `response_format: json_schema` vira `output_config.format`, ao lado do `effort`;
  `json_object` vira instrução de sistema.
- `pause_turn` vira `finish_reason: stop`, e `model_context_window_exceeded` vira `length`.
- Stream que termina sem `message_stop` conta como falha, nunca como resposta vazia.
- Em `429` sem `retry-after`, o prazo vem da janela `anthropic-ratelimit-unified-*`
  marcada `rejected`. Prazo acima de `RETRY_MAX_DELAY_MS` não gera nova tentativa.
- `CLAUDE_GZIP_REQUESTS=true` comprime corpos acima de 4 KiB; um `415` faz reenviar sem
  compressão.

## Fluxo resumido

Gateway resolve alias/modelo/effort -> traduz o corpo OpenAI para o corpo Messages
-> `AnthropicClient` injeta o token OAuth e chama a API -> SSE nativo é traduzido
evento a evento -> gateway devolve streaming incremental ou `chat.completion`
acumulado.

## Possíveis erros

`invalid_reasoning_effort`, `cli_unavailable`, `oauth_not_logged_in`,
`invalid_model` (alias fora do catálogo), `oauth_refresh_failed`, `anthropic_upstream_error`, `anthropic_timeout` e
`anthropic_connection_error`. A causa de `oauth_refresh_failed` aparece no log
em `oauthRefreshStatus`/`oauthRefreshError` — ver
[Renovação de token OAuth](./oauth-token-renewal.md). Bloqueio de detecção de cliente não-oficial pela
Anthropic aparece como `anthropic_upstream_error` com status `403`/`429` —
consulte o risco residual no threat model.
