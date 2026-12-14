# ADR-030 — Cache de prompt no Claude e replay local de raciocínio nos model adapters

- Status: aceito
- Fase: F7 (evolução contínua)
- Data: 14/12/2026
- Relaciona-se com: ADR-001, ADR-016, ADR-017, ADR-018, ADR-019, ADR-020
- Origem: [comparação com o CLIProxyAPI](../tasks/cliproxyapi-gap-analysis.md)

## Contexto

A comparação dos adaptadores `claude-cli-*` e `codex-cli-*` com o CLIProxyAPI mostrou duas
perdas que afetam todo agente que usa o gateway:

1. **Claude sem cache de prompt.** O gateway não enviava `cache_control` e descartava o do
   cliente. Cada turno de um agente reprocessava o histórico inteiro a preço cheio, com mais
   latência, enquanto o Codex já tinha cache implícito ajudado pela `prompt_cache_key`
   (ADR-020).
2. **Raciocínio perdido entre turnos.** O Codex devolve itens `reasoning` cifrados
   (`include: ["reasoning.encrypted_content"]`, `store: false`) e o Claude devolve blocos
   `thinking` assinados. O formato Chat Completions não tem onde o cliente devolver esses
   itens. A cada chamada de ferramenta, o modelo recomeçava o raciocínio do zero: piora a
   qualidade das tarefas longas e o aproveitamento de cache. Com thinking ligado, a Messages
   API espera os blocos assinados de volta no turno do `tool_use`.

O ADR-020 recusou estado de sessão no gateway porque não havia necessidade que o
justificasse: a `prompt_cache_key` podia ser derivada por função pura. Aqui não há
alternativa sem estado. O conteúdo cifrado não cabe no `call_id`, limitado a 64
caracteres, e os clientes não devolvem campos desconhecidos de forma confiável.

## Opções consideradas

- **Não fazer nada:** mantém custo e perda de qualidade medidos.
- **Exigir que o cliente devolva o raciocínio** (por exemplo, em `reasoning_content`): os
  agentes OpenAI-compatible não fazem isso de forma uniforme, e o texto do resumo não é o
  item cifrado que o fornecedor aceita.
- **Persistir o raciocínio em disco ou num backend compartilhado:** contraria o
  ADR-001 e o caráter efêmero do Model Plane, e cria um dado sensível em repouso.
- **Guarda local em memória, limitada e com escopo:** opção escolhida.

## Decisão

### Cache de prompt (Claude)

`translateOpenAiToAnthropic` aplica uma política determinística:

- `cache_control` enviado pelo cliente (`{ "type": "ephemeral" }`) é preservado nas partes,
  nas mensagens, no sistema e nas ferramentas. Ele é movido para o bloco `tool_result`, que a
  API aceita, e campos como `ttl` são descartados, porque dependem de beta. Acima do limite de
  4 marcas, ficam as mais ao fim.
- Sem marca do cliente, o gateway marca automaticamente a última ferramenta, o último bloco
  de sistema e o último bloco da conversa que aceite marcação. Cada turno grava o prefixo
  que o turno seguinte lê.
- `CLAUDE_PROMPT_CACHE=false` desliga as marcas automáticas.

O `usage` passa a somar `input_tokens`, `cache_read_input_tokens` e
`cache_creation_input_tokens` em `prompt_tokens`, e expõe a leitura do cache em
`prompt_tokens_details.cached_tokens`, como o Codex já fazia.

### Replay de raciocínio (Codex e Claude)

`ReasoningReplayStore` (`src/providers/reasoning-replay.ts`):

- **O que guarda:** os itens `reasoning` cifrados do Codex (só `encrypted_content`, sem
  resumo) e os blocos `thinking`/`redacted_thinking` assinados do Claude. Só guarda os de
  respostas concluídas com evento terminal de sucesso e com pelo menos uma tool call.
- **Chave:** credencial do gateway, provedor, modelo e `call_id`. Uma credencial nunca
  recebe o raciocínio de outra, e trocar de modelo não reenvia assinaturas inválidas.
- **Limites:** memória do processo, TTL (`REASONING_REPLAY_TTL_SECONDS`, padrão 3600) e
  teto em bytes (`REASONING_REPLAY_MAX_BYTES`, padrão 64 MiB; `0` desliga), com descarte do
  menos usado.
- **Reinserção:** quando o histórico traz um assistant com `tool_calls` cujo `call_id` está
  guardado, o tradutor insere os itens antes do primeiro `function_call` (Codex) ou antes
  do primeiro `tool_use` (Claude). No Claude, só com thinking ligado na requisição atual.
- Nenhum conteúdo guardado é registrado em log, métrica ou resposta de erro.

## Consequências

- O Model Plane passa a ter estado por conversa, ainda local, efêmero e limitado, como o
  cache de modelos e o rate limit. Com várias réplicas, o replay só funciona quando o
  mesmo processo atende os turnos seguintes; sem isso, o comportamento cai para o de antes,
  sem erro.
- Reiniciar o processo apaga o replay, e o turno seguinte segue sem o raciocínio anterior.
- A memória do processo passa a conter raciocínio do modelo: cifrado no Codex, legível no
  thinking do Claude. O threat model registra esse dado e os controles: escopo por
  credencial, TTL, teto, nunca em log e nunca em disco.
- As marcas automáticas de cache mudam o corpo enviado à Anthropic. Os testes de forma do
  corpo desligam a política e testes próprios a cobrem.

## Não adotado

As técnicas de disfarce do cliente oficial que o CLIProxyAPI usa (cloaking, perfil de
dispositivo, impressão digital, `user-agent` e system prompt copiados do Claude Code)
continuam fora do gateway, como já registrava o adendo do ADR-018.
