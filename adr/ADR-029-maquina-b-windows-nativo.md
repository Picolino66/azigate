# ADR-029 — Máquina B com Windows nativo

- Status: aceito
- Fase: F2–F5 (feature-evolution)
- Data: 13/11/2026
- Relaciona-se com: ADR-023 (jail e isolamento do workspace), ADR-025 (Workspace Server), ADR-028 (extensão VS Code)

## Contexto

A máquina do projeto (B) do operador roda Windows e não tem SSH liberado. O lado B (Workspace
Server `azigate-workspace`, cliente `azigate-agent`, `client:setup` e a extensão VS Code) foi
escrito para POSIX. No Windows ele não funcionava, e parte das proteções ficava ineficaz:

- segredos locais exigem modo `0600`, que não existe no Windows (a checagem sempre falharia);
- a jail usa `O_NOFOLLOW`, que não existe no Windows, e compara caminhos diferenciando
  maiúsculas. A proteção do `.git` seria burlada por `.GIT`, `.git.` (o Windows descarta ponto e
  espaço finais), fluxos alternativos (`.git::$INDEX_ALLOCATION`) e nomes curtos 8.3 (`GIT~1`);
- `process.kill(-pid)` não existe: encerrar um comando deixaria os processos-filho órfãos;
- `npm` e `npx` são `.cmd`, e o Node não executa `.cmd` sem shell (CVE-2024-27980). Ligar o
  shell reabriria injeção pelo escape inseguro de argumentos do `cmd.exe` (BatBadBut);
- o `spawn` sem shell no Windows procura o programa **primeiro na pasta atual** (o workspace).
  Um `git.exe` criado pelo agente ali seria executado no lugar do Git real;
- o `client:setup` gera shell POSIX, e a extensão iniciava o Workspace Server por um `.cmd`.

## Alternativas consideradas

1. **Exigir WSL2 na máquina B.** Não muda código, mas obriga o desenvolvedor a trabalhar
   dentro do WSL e torna o acesso a arquivos em `C:\` mais lento.
2. **Windows nativo com controles equivalentes** (escolhida). É mais código, mas cada controle
   POSIX ganha um equivalente explícito e testado.
3. **Windows nativo afrouxando controles** (aceitar arquivos sem checagem, usar `shell: true`).
   Descartada: contraria as invariantes do ADR-023.

Para segredos locais:

1. **Analisar a saída do `icacls`.** É frágil, porque os nomes das contas mudam com o idioma
   do Windows ("Administradores", "AUTORIDADE NT\SISTEMA").
2. **`Get-Acl` no PowerShell com SIDs** (escolhida). SIDs não dependem de idioma; o caminho vai
   por variável de ambiente, nunca interpolado no script.

## Decisão

- **Segredos locais:** no Windows, `readPrivateFile` exige ACL cujas regras `Allow` concedam
  acesso só ao usuário atual, a SYSTEM (`S-1-5-18`) e a Administradores (`S-1-5-32-544`), que
  já leem qualquer arquivo da máquina. Qualquer outra concessão, ou falha ao ler a ACL, recusa
  (fail-closed). A leitura usa o `powershell.exe` do sistema por caminho absoluto, com
  `-NoProfile -NonInteractive`.
- **Pasta de configuração:** `AZIGATE_CONFIG_DIR` → `XDG_CONFIG_HOME` → `%APPDATA%\azigate` no
  Windows (`~/.config/azigate` no POSIX). JSONs e segredos aceitam BOM UTF-8.
- **Jail no Windows:** `realpath` nativo (resolve junctions, nomes 8.3 e a grafia real),
  comparação de raiz sem diferenciar maiúsculas, e recusa de componentes com `:`, ponto ou
  espaço final, nomes de dispositivo (`NUL`, `COM1`…), nomes curtos `~N` e caracteres inválidos.
  Sem `O_NOFOLLOW`, leitura e escrita recusam symlink ou junction no último componente com
  `lstat` antes de abrir.
- **`.git` protegido sem diferenciar maiúsculas em todas as plataformas.** No macOS (APFS) o
  problema também existia.
- **Execução no Windows:** `argv[0]` é resolvido pelo `PATH` (só diretórios absolutos e nunca a
  pasta atual) para um `.exe`/`.com` em caminho absoluto. `npm`/`npx` rodam como
  `node.exe <npm-cli.js|npx-cli.js>` da instalação do Node. Qualquer outro `.cmd`/`.bat` é
  recusado com `command_not_allowed`. A allowlist continua comparando o nome pedido. O Git usa
  a mesma resolução.
- **Encerramento:** `taskkill.exe /T /F` por caminho absoluto encerra a árvore. Os filhos nascem
  com `windowsHide` e sem console próprio.
- **Ambiente:** no Windows, os processos do workspace e o Workspace Server iniciado pela extensão
  recebem também as variáveis sem segredo que programas Windows exigem (`SystemRoot`,
  `PATHEXT`, `TEMP`, `USERPROFILE`, `APPDATA`…).
- **`client:setup --platform windows`** gera PowerShell: pasta sem herança de ACL e com acesso
  só do SID do usuário, arquivos gravados com `WriteAllText` (UTF-8 sem BOM), `icacls`
  verificado pelo código de saída e conteúdo em here-strings literais (sem interpolação).
- **Extensão:** no Windows, o atalho `azigate-workspace.cmd` do `npm install -g` é trocado por
  `node.exe <prefixo>\node_modules\azigate-client\bin\azigate-workspace.mjs`. Também são aceitos
  `.exe` e `.mjs` absolutos. Nenhum outro `.cmd` vira `node <script>`. "Parar" usa
  `taskkill /T /F`.
- **Transporte:** sem SSH, a máquina B usa `https://`/`wss://` até o agentd (Nginx com TLS na
  máquina A). A regra de TLS fora de loopback não muda.

## Trade-offs

- Nomes de arquivo legítimos com `~N` (por exemplo, `arquivo~1.txt`) ficam inacessíveis ao
  agente no Windows.
- Programas distribuídos só como `.cmd` (como `yarn` e `pnpm` sem shim `.exe`) não podem ser
  executados pelo agente no Windows.
- A checagem de ACL chama o PowerShell, o que custa algumas centenas de milissegundos na
  inicialização do Workspace Server e do cliente.
- Sem `O_NOFOLLOW`, a checagem de link antes de abrir deixa uma janela de corrida (TOCTOU)
  maior que no POSIX.

## Consequências

- Nova seção de risco residual no threat model para o Windows.
- Os testes automáticos rodam no Linux com plataforma e sistema de arquivos injetados. Os
  scripts PowerShell foram validados no `pwsh` (parser e execução com `icacls` e SID
  simulados). A validação em uma máquina Windows real fica registrada como gate pendente.
