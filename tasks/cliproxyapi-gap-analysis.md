# Comparação dos model adapters com o CLIProxyAPI

Data: 14/12/2026. Escopo: só os model adapters `claude-cli-*` e `codex-cli-*` do Model Plane
(`src/providers/` e `src/translation/`). O Agent Plane fica de fora, porque o CLIProxyAPI não tem nada
equivalente.

Referência: CLIProxyAPI v8 (`github.com/router-for-me/CLIProxyAPI`), em Go, lido em
`OUTRO PROJETO/CLIProxyAPI` (clone local, fora do versionamento deste repositório). Só os
executores Claude e Codex dele somam cerca de 97 mil linhas com testes. Os dois adaptadores do
azigate somam cerca de 1.800.

## Status (14/12/2026)

Implementado no mesmo dia, com testes e o [ADR-030](../adr/ADR-030-cache-de-prompt-e-replay-de-raciocinio.md):
todos os itens P0, P1 e P2 (1 a 14). Durante a implementação apareceram e foram corrigidos
mais três defeitos: `signature_delta` do Claude criava uma tool call fantasma; o stream do
Codex não recebia o mapa de nomes encurtados e devolvia ao cliente o nome trocado; e o
`inputTokens` da telemetria do Claude excluía o cache.

O item 6 foi implementado sem o experimento manual com o token OAuth: os blocos só
voltam com thinking ligado, como a API exige. O item 7 não envia `is_error`, porque o
formato Chat Completions não tem esse sinal. P3 continua pendente de decisão, e
"O que não trazer" continua valendo.

## Conclusão

O CLIProxyAPI é mais completo em quatro frentes:

- cache de prompt;
- continuidade do raciocínio entre turnos;
- casos de borda do protocolo;
- várias contas.

Boa parte do resto é disfarce de cliente e superfície aberta, e o azigate recusa isso de propósito.
Vale trazer os itens abaixo, em ordem de prioridade. Nenhum exige código Go: são comportamentos
de protocolo que podem ser reimplementados em TypeScript dentro das invariantes atuais.

## P0: defeitos encontrados no azigate durante a comparação

| # | Adaptador | Problema | Evidência | Correção |
|---|---|---|---|---|
| 1 | Codex | `response.failed` e `error` não estão em `RESPONSES_EVENT_TYPES`. O evento é descartado, o stream acaba sem evento terminal e o cliente recebe `[DONE]` (ou um JSON 200 vazio). Uma falha vira resposta vazia de sucesso. | `src/translation/responses-to-openai.ts`, `src/providers/cli-completion.ts` (laço `for await` sem checagem de término) | Mapear `response.failed`/`error` para `errored: true` e tratar fim de stream sem evento terminal (`response.completed`/`response.incomplete` no Codex e `message_stop` no Claude) como erro sanitizado, sem `[DONE]` (ADR-017). |
| 2 | Codex | Mensagens com `role: developer` são descartadas: `convertMessages` só trata `system`. | `src/translation/openai-to-responses.ts` | Tratar `developer` como `system` (o tradutor Claude já faz isso). |
| 3 | Claude | `usage` ignora `cache_read_input_tokens` e `cache_creation_input_tokens`. `prompt_tokens` fica subestimado e `prompt_tokens_details.cached_tokens` nunca aparece. | `src/translation/anthropic-to-openai.ts` | Somar os três campos em `prompt_tokens` e expor a leitura do cache em `cached_tokens`, como já é feito no Codex. |

Cada item precisa de teste de regressão.

## P1: ganhos grandes de custo, latência e qualidade

### 4. Cache de prompt no Claude (`cache_control`)

Hoje o azigate não envia `cache_control` e descarta o que o cliente manda. Assim, cada turno de um
agente reprocessa o histórico inteiro a preço cheio. O CLIProxyAPI
(`internal/translator/common/cache_control.go`, `claude_openai_request.go`) faz o seguinte:

- preserva `cache_control` de parte e de mensagem vindo do cliente OpenAI-compatible;
- move para o bloco `tool_result` o que a Anthropic não aceita dentro de `tool_result.content`;
- coloca breakpoints automáticos quando o cliente não manda nenhum (fim do `system`, última
  ferramenta e última mensagem do usuário, até o limite de 4).

Proposta: breakpoints automáticos determinísticos (o `system`, as `tools` e a penúltima mensagem do
usuário) e passthrough do `cache_control` do cliente. Pede ADR curto, porque muda o corpo enviado
e o custo.

### 5. Continuidade do raciocínio no Codex (reasoning replay)

O azigate pede `include: ['reasoning.encrypted_content']` com `store: false`, mas não reenvia os
itens `reasoning` nos turnos seguintes. O cliente Chat Completions não sabe devolvê-los. O modelo
perde o raciocínio a cada chamada de ferramenta, o que piora a qualidade e o aproveitamento de
cache. O CLIProxyAPI (`codex_executor_reasoning.go`) guarda os itens cifrados por sessão e os
reinsere antes do `function_call` correspondente, ancorado pelo `call_id`.

Proposta: um cache em memória, com TTL e limite de tamanho, de `call_id` para os itens `reasoning`
cifrados. Ele ficaria isolado por credencial do gateway e pela `prompt_cache_key` do ADR-020.
Pede ADR, porque o Model Plane passa a guardar estado por conversa. O conteúdo é opaco e
cifrado pelo fornecedor, mas a regra de nunca registrá-lo em log continua valendo.

### 6. Raciocínio assinado no Claude

O texto de `thinking` vai para `reasoning_content`, mas a `signature` se perde. Em turnos com
ferramenta e thinking ligado, a Anthropic espera receber de volta os blocos `thinking`
assinados da última mensagem do assistente. O CLIProxyAPI tem um replay equivalente
(`claude_thinking_replay.go`), hoje ligado só para chave de API. Antes de implementar, validar
com `npm run experiment:*` se, com o token OAuth, a ausência dos blocos degrada a resposta ou
apenas desliga o thinking no turno.

### 7. Resultados de ferramenta ricos (os dois adaptadores)

`tool_result` (Claude) e `function_call_output` (Codex) só levam texto: imagens devolvidas por
ferramentas (capturas de tela, por exemplo) se perdem, e `is_error` não é enviado ao Claude. O
CLIProxyAPI converte o conteúdo em partes (`convertOpenAIToolResultContent`).

### 8. Saída estruturada no Claude

`response_format: json_schema` só é traduzido no Codex. O CLIProxyAPI traduz para
`output_config.format` no Claude, nos modelos que suportam, e nos demais cai para uma instrução
de sistema. Aceitar também `max_completion_tokens`, que é o nome atual do campo no OpenAI.

## P2: robustez

| # | Item | Referência no CLIProxyAPI |
|---|---|---|
| 9 | Normalizar o schema das ferramentas do Codex: simplificar `oneOf`/`anyOf` de constantes, vindos de servidores MCP, que a API recusa. | `helps/codex_tool_schema.go` |
| 10 | Nomes de ferramenta no Claude: aplicar limite de tamanho e caracteres (o Codex já tem `buildShortNameMap`). | `helps/claude_mcp_alias.go` (só a ideia de mapa reversível) |
| 11 | Ler os cabeçalhos de cota (`anthropic-ratelimit-unified-*`, `x-codex-*`) para devolver um `Retry-After` exato e distinguir limite por minuto de janela de 5 h ou 7 dias. Em janela longa, não tentar de novo. | `helps/claude_ratelimit.go`, `helps/codex_quota.go` |
| 12 | Mapear os `stop_reason` que faltam (`pause_turn`, `model_context_window_exceeded`). | tradutores Claude |
| 13 | Encurtar ou remover IDs de item longos demais no Codex. | `helps/codex_input_ids.go` |
| 14 | Compactar com gzip os corpos grandes enviados à Anthropic (opcional). | `helps/claude_request_gzip.go` |

## P3: decisões de arquitetura (só com ADR)

- **Várias contas com cooldown e afinidade de sessão.** É o forte do CLIProxyAPI
  (`sdk/cliproxy/auth/conductor_*`). No azigate, seria um pool de `TokenManager` por provedor,
  com afinidade pela `prompt_cache_key` para não perder o cache e cooldown pelos cabeçalhos do
  item 11. A regra "sem fallback entre provedores" continua; só se alternam contas do mesmo
  provedor. Antes, verificar se os termos de uso de cada assinatura permitem esse uso.
- **Transporte WebSocket do Codex** (`codex_websockets_*`): menos latência e sessão incremental.
  Se for adotado, entra depois do item 5.
- **Expor `/v1/messages` e `/v1/responses` nativos.** Hoje isso contraria a superfície fechada do
  Model Plane. Só faz sentido se algum cliente precisar, e nesse caso pede ADR próprio.

## O que não trazer

- **Disfarce de cliente:** cloaking, perfil de dispositivo, impressão digital, identidade e
  `user-agent` copiados do Claude Code, prefixo de system prompt "You are Claude Code".
  Servem para driblar os controles do fornecedor: há risco nos termos de uso e de bloqueio da
  conta, e isso contraria o ADR-018.
- Plugins, Management API, painel web e recarga de config sem reiniciar: aumentam a superfície
  sem ganho para o caso de uso.
- Os demais provedores (Gemini, Antigravity, Grok, Kimi, Meta, Devin) e o upstream configurável
  pelo operador: contrariam o registry fechado (ADR-002/005).

## Sequência sugerida

1. P0 (itens 1 a 3), em um PR com testes de regressão.
2. Item 4 (cache Claude) e item 5 (replay Codex), cada um com seu ADR e PR.
3. Itens 7 e 8, depois P2.
4. P3 só depois de decidir os ADRs.
