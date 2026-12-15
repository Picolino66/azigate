# Provider Codex CLI

> **Model adapter** do Model Plane: `codex-cli-sol` significa "usar o modelo do Codex
> pelo gateway", não "executar o Codex CLI". Para o Codex como agente completo, use o
> provider `codex` do [Agent Plane](../agents/codex-agent.md).

## Descrição

Aliases Codex que falam diretamente com a **Responses API** da OpenAI
(`https://chatgpt.com/backend-api/codex/responses`), autenticados pela assinatura
do operador via OAuth — não por API key. Cada alias escolhe um modelo interno
fixo.

## Localização no código

`src/providers/codex-client.ts`, `src/providers/oauth/codex-oauth.ts`,
`src/providers/oauth/login-codex.ts`, `src/translation/openai-to-responses.ts`,
`src/translation/responses-to-openai.ts`, `src/translation/tool-names.ts`,
`src/translation/tool-schema.ts`, `src/providers/reasoning-replay.ts`,
`src/providers/http-retry.ts` e `src/providers/reasoning-effort.ts`.

## Entrada

Mensagens textuais ou multimodais (imagem, arquivo, áudio), function tools,
`tool_choice` e `parallel_tool_calls`. Os novos aliases `codex-cli-6-astra`, `codex-cli-6.1-sol`, `codex-cli-6.1-terra`, `codex-cli-6-sol` e `codex-cli-6-luna` selecionam, respectivamente, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-sol` e `gpt-6-luna`. Os aliases anteriores são `codex-cli-sol`,
`codex-cli-terra`, `codex-cli-luna`, `codex-cli-5.5` e `codex-cli-5.4`, mapeados
para `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5` e `gpt-5.4`.
`codex-cli` continua como sinônimo de `gpt-5.4`. Effort aceita `reasoning_effort`
ou `reasoning.effort` com `none`, `low`, `medium`, `high`, `xhigh` ou `max`, conforme a matriz do modelo.

## Saída

Chat Completion com `content` ou `tool_calls`, em JSON (buffer) ou SSE
incremental real, conforme o `stream` do pedido — que afeta apenas a resposta ao
cliente, nunca o formato pedido à Responses API. IDs de tool call vêm do
`call_id` da Responses API.

## Dependências

Token OAuth da assinatura salvo em `CODEX_TOKEN_FILE` (obtido uma vez com
`npm run login:codex`) e `ENABLE_CODEX_CLI=true`.

## Regras de negócio

- O corpo da Responses API tem campos fixos: `instructions: ""`, `store: false`,
  `reasoning.summary: "auto"` e `include: ["reasoning.encrypted_content"]`.
  `temperature`, `top_p` e `max_output_tokens` nunca são enviados — a Responses
  via Codex rejeita esses campos.
- O modelo chega somente pela allowlist interna (`src/cli-catalog.ts`); o cliente
  nunca escolhe o valor enviado em `model`.
- O default é `medium`. Astra e 6.1 Sol aceitam `low` a `max`; 6.1 Terra, 6 Sol, 6 Luna e 5.6 aceitam `none` a `max`; 5.5 e 5.4 aceitam `none` a `xhigh`. Valor fora da matriz recebe `400 invalid_reasoning_effort`. A disponibilidade real depende da conta e do fornecedor.
- `reasoning_effort` plano tem precedência sobre `reasoning.effort`; `reasoning: false`, ausência ou objeto sem `effort` usa o default.
- Mensagem de assistant que contém somente `tool_calls` não vira um item
  `message`: os `function_call` são emitidos diretamente no `input[]`, preservando
  a correlação por `call_id`.
- Nomes de ferramenta com caracteres fora de `[A-Za-z0-9_-]` têm esses caracteres
  trocados por `_`, e os acima de 64 caracteres são encurtados preservando o prefixo
  `mcp__` e o último segmento. O mapa reverso é aplicado na resposta para devolver ao
  cliente o nome original (`buildToolNameMap`, antes `buildShortNameMap`). Antes desta
  versão, o stream do Codex não recebia o mapa e devolvia o nome encurtado.
- Mensagens `developer` viram itens `developer`; antes eram descartadas.
- `call_id` acima de 64 caracteres vira um digest determinístico, igual no
  `function_call` e no `function_call_output`.
- Resultado de ferramenta com imagem vira `output` em partes (`input_text` e
  `input_image`); sem imagem, continua string.
- O schema dos parâmetros passa por `normalizeToolSchema`: `oneOf`/`anyOf` só de
  constantes de um mesmo tipo vira `enum`, e as descrições dos ramos vão para a descrição
  do campo.
- Replay de raciocínio ([ADR-030](../../../adr/ADR-030-cache-de-prompt-e-replay-de-raciocinio.md)):
  os itens `reasoning` com `encrypted_content` de uma resposta com tool calls ficam na
  guarda local (`ReasoningReplayStore`), por credencial, modelo e `call_id`, e voltam ao
  `input` antes do primeiro `function_call` correspondente no turno seguinte. O resumo
  legível não é guardado.
- `response.failed` e `error` encerram o stream como falha. Stream que termina sem
  `response.completed`/`response.incomplete` também conta como falha, nunca como resposta
  vazia.
- Cada requisição leva `prompt_cache_key` derivada da âncora da conversa, para
  estabilizar o roteamento do cache de prefixo entre turnos (ADR-020). A âncora é o
  primeiro `call_id` do histórico; antes da primeira tool call, cai para o primeiro
  texto de usuário não vazio. O tipo da âncora entra no digest, então um `call_id` e
  um texto idênticos nunca geram a mesma chave.
- Quando o fornecedor responde com `retry-after`, o valor é normalizado para segundos
  inteiros pelo gateway e devolvido ao cliente no cabeçalho `retry-after`. Valor
  inválido é descartado, nunca repassado como veio.
- Sem `retry-after`, o prazo devolvido vem da janela `x-codex-primary-*` ou
  `x-codex-secondary-*` com uso em 100% (`*-reset-after-seconds`).
- O retry interno respeita o `retry-after` do fornecedor; em `429` sem esse cabeçalho,
  a espera tem piso de 1s (limitado por `RETRY_MAX_DELAY_MS`) em vez do exponencial
  curto usado nos demais status retryable.
- A negociação com o fornecedor é sempre SSE (`stream: true` no corpo e
  `Accept: text/event-stream`), independentemente do `stream` pedido pelo cliente;
  o `stream` do cliente decide apenas se o gateway repassa chunks incrementais ou
  acumula um `chat.completion` (ADR-019).
- Streaming é incremental real: cada evento SSE (`response.output_text.delta`,
  `response.function_call_arguments.delta`, etc.) vira um chunk OpenAI assim que
  chega, sem heartbeat nem buffer da resposta inteira.
- Erro antes do primeiro byte vira status HTTP (`codex_upstream_error`,
  `codex_timeout`, `codex_connection_error`); erro depois do início do stream vira
  evento `error` sanitizado, sem `[DONE]`.
- Retentativas seguem a mesma política do upstream: só antes do início da
  resposta, limitadas a `429`/`502`/`503`/`504`. O número de tentativas repetidas é
  registrado na telemetria como `retryCount`.
- A telemetria registra a forma do prompt — `promptCacheKey`, `prefixFingerprint`,
  `requestBodyBytes`, `inputItemCount`, `toolCount` e `toolSchemaBytes` — mesmo quando
  a requisição falha antes de o fornecedor reportar `usage`. Ver
  [logs de requisição](../observability/logs.md).

## Fluxo resumido

Gateway normaliza modelo/effort -> traduz o corpo OpenAI para o corpo Responses ->
`CodexClient` injeta o token OAuth e chama a API -> SSE nativo é traduzido evento a
evento -> gateway devolve streaming incremental ou `chat.completion` acumulado.

## Possíveis erros

`invalid_reasoning_effort`, `cli_unavailable`, `oauth_not_logged_in`,
`oauth_refresh_failed`, `codex_upstream_error`, `codex_timeout` e
`codex_connection_error`. A causa de `oauth_refresh_failed` aparece no log em
`oauthRefreshStatus`/`oauthRefreshError` — ver
[Renovação de token OAuth](./oauth-token-renewal.md).
