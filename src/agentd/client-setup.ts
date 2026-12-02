import { posix, win32 } from 'node:path'
import { WORKSPACE_ID_PATTERN } from '../agent-control/workspaces.js'
import { workerConnectUrl } from '../workspace/server/config.js'
import { WORKER_ID_PATTERN } from '../workspace/security/token.js'

// Gera, na máquina A, o trecho de shell que configura a máquina B de uma vez: workspace.json,
// workspace.token, agent.json e (opcional) agent.key em ~/.config/azigate, tudo 0600. Com
// `--platform windows`, gera PowerShell para %APPDATA%\azigate com ACL só do usuário (ADR-029).

export type ClientPlatform = 'posix' | 'windows'

export interface ClientSetupOptions {
  workerId: string
  /** ID → caminho absoluto na máquina B. */
  workspaces: Map<string, string>
  gateway: string
  days: number
  allowedCommands: string[] | undefined
  withAgentKey: boolean
  /** Sistema da máquina B; padrão `posix`. */
  platform?: ClientPlatform
}

export const CLIENT_SETUP_USAGE = `Uso (na máquina A):
  npm run -s client:setup -- --worker maquina-b --workspace meu-projeto=/caminho/na/maquina-b \\
    [--workspace outro=/caminho] [--gateway http://127.0.0.1:3100] [--exec npm,npx,node,git] \\
    [--days 90] [--with-agent-key] [--platform posix|windows]

  --platform windows gera um bloco de PowerShell (máquina B com Windows; caminhos C:\\…).`

const COMMAND_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/u
const DELIMITER = 'AZIGATE_EOF'

export function parseClientSetupArgs(argv: readonly string[]): ClientSetupOptions {
  let workerId: string | undefined
  const workspaces = new Map<string, string>()
  let gateway = 'http://127.0.0.1:3100'
  let days = 90
  let allowedCommands: string[] | undefined
  let withAgentKey = false
  let platform: ClientPlatform = 'posix'
  const rawWorkspaces: [string, string][] = []
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? ''
    if (flag === '--with-agent-key') {
      withAgentKey = true
      continue
    }
    const value = argv[index + 1]
    if (value === undefined) throw new Error(`Valor ausente para ${flag}\n${CLIENT_SETUP_USAGE}`)
    index += 1
    switch (flag) {
      case '--worker':
        workerId = value
        break
      case '--workspace': {
        const separator = value.indexOf('=')
        const id = separator > 0 ? value.slice(0, separator) : ''
        const path = separator > 0 ? value.slice(separator + 1) : ''
        if (!WORKSPACE_ID_PATTERN.test(id)) throw new Error(`--workspace: identificador inválido em "${value}" (use id=/caminho)`)
        rawWorkspaces.push([id, path])
        break
      }
      case '--platform':
        if (value !== 'posix' && value !== 'windows') throw new Error('--platform deve ser posix ou windows')
        platform = value
        break
      case '--gateway':
        gateway = value
        break
      case '--days':
        days = Number(value)
        break
      case '--exec':
        allowedCommands = value.split(',').map((item) => item.trim()).filter(Boolean)
        break
      default:
        throw new Error(`Argumento desconhecido: ${flag}\n${CLIENT_SETUP_USAGE}`)
    }
  }
  // O caminho é da máquina B: valida com as regras da plataforma dela, não da máquina A.
  const isAbsolute = (path: string): boolean => (platform === 'windows' ? win32.isAbsolute(path) : posix.isAbsolute(path))
  for (const [id, path] of rawWorkspaces) {
    const driveRelative = platform === 'windows' && !/^([A-Za-z]:[\\/]|\\\\)/u.test(path)
    if (!isAbsolute(path) || driveRelative || /[\r\n\0]/u.test(path)) {
      throw new Error(`--workspace ${id}: o caminho na máquina B precisa ser absoluto`)
    }
    workspaces.set(id, path)
  }
  if (!workerId || !WORKER_ID_PATTERN.test(workerId)) throw new Error(`Informe --worker <id> válido\n${CLIENT_SETUP_USAGE}`)
  if (workspaces.size === 0) throw new Error(`Informe ao menos um --workspace id=/caminho\n${CLIENT_SETUP_USAGE}`)
  if (!Number.isSafeInteger(days) || days < 1 || days > 3650) throw new Error('--days deve ficar entre 1 e 3650')
  if (allowedCommands && (allowedCommands.length === 0 || !allowedCommands.every((item) => COMMAND_PATTERN.test(item)))) {
    throw new Error('--exec deve listar nomes de programa separados por vírgula (ex.: npm,npx,node,git)')
  }
  // Valida a URL como o Workspace Server fará (wss:// fora de loopback).
  workerConnectUrl(gateway)
  return { workerId, workspaces, gateway, days, allowedCommands, withAgentKey, platform }
}

export interface ClientSetupSecrets {
  workspaceToken: string
  agentKey?: string
}

function heredoc(file: string, content: string): string {
  if (content.includes(DELIMITER)) throw new Error('Conteúdo inesperado no arquivo gerado')
  return `cat > "$dir/${file}" <<'${DELIMITER}'\n${content}\n${DELIMITER}`
}

function workspaceConfig(options: ClientSetupOptions): Record<string, unknown> {
  return {
    gateway: options.gateway,
    workerId: options.workerId,
    tokenFile: 'workspace.token',
    workspaces: Object.fromEntries([...options.workspaces].map(([id, path]) => [id, { path }])),
    exec: options.allowedCommands ? { enabled: true, allowedCommands: options.allowedCommands } : { enabled: false },
  }
}

/** Trecho para colar na máquina B: shell POSIX (umask 077) ou PowerShell no Windows. */
export function buildClientSetupScript(options: ClientSetupOptions, secrets: ClientSetupSecrets): string {
  return options.platform === 'windows' ? buildWindowsSetupScript(options, secrets) : buildPosixSetupScript(options, secrets)
}

function buildPosixSetupScript(options: ClientSetupOptions, secrets: ClientSetupSecrets): string {
  const parts = [
    '# Cole este bloco inteiro num terminal da máquina B.',
    '(',
    'umask 077',
    'dir="${AZIGATE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/azigate}"',
    'mkdir -p "$dir" && chmod 700 "$dir" || exit 1',
    heredoc('workspace.token', secrets.workspaceToken),
    heredoc('workspace.json', JSON.stringify(workspaceConfig(options), null, 2)),
    heredoc('agent.json', JSON.stringify({ url: options.gateway }, null, 2)),
  ]
  if (secrets.agentKey) parts.push(heredoc('agent.key', secrets.agentKey))
  parts.push(
    'chmod 600 "$dir"/workspace.token "$dir"/workspace.json "$dir"/agent.json' + (secrets.agentKey ? ' "$dir"/agent.key' : ''),
    'echo "azigate configurado em $dir"',
    ')',
  )
  return `${parts.join('\n')}\n`
}

/** Here-string literal do PowerShell: nada é interpolado; o conteúdo não pode fechar o bloco. */
function hereString(content: string): string {
  if (/(^|\n)'@/u.test(content) || content.includes('\r')) throw new Error('Conteúdo inesperado no arquivo gerado')
  return `@'\n${content}\n'@`
}

/**
 * PowerShell para a máquina B com Windows. Pasta `%APPDATA%\azigate` (ou `AZIGATE_CONFIG_DIR`)
 * sem herança de ACL e com acesso só do usuário atual (por SID, independente do idioma);
 * arquivos em UTF-8 sem BOM. `icacls` é verificado pelo código de saída.
 */
function buildWindowsSetupScript(options: ClientSetupOptions, secrets: ClientSetupSecrets): string {
  const write = (file: string, content: string): string => `Write-AzigateFile '${file}' ${hereString(content)}`
  const parts = [
    '# Cole este bloco inteiro no PowerShell da máquina B (Windows).',
    '& {',
    "$ErrorActionPreference = 'Stop'",
    "$dir = if ($env:AZIGATE_CONFIG_DIR) { $env:AZIGATE_CONFIG_DIR } else { Join-Path $env:APPDATA 'azigate' }",
    'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
    '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    'icacls $dir /inheritance:r /grant:r "*${sid}:(OI)(CI)F" | Out-Null',
    "if ($LASTEXITCODE -ne 0) { throw 'icacls falhou na pasta de configuração' }",
    'function Write-AzigateFile([string]$name, [string]$content) {',
    '  $path = Join-Path $dir $name',
    '  [System.IO.File]::WriteAllText($path, $content)',
    '  icacls $path /inheritance:r /grant:r "*${sid}:F" | Out-Null',
    '  if ($LASTEXITCODE -ne 0) { throw "icacls falhou em $name" }',
    '}',
    write('workspace.token', secrets.workspaceToken),
    write('workspace.json', JSON.stringify(workspaceConfig(options), null, 2)),
    write('agent.json', JSON.stringify({ url: options.gateway }, null, 2)),
  ]
  if (secrets.agentKey) parts.push(write('agent.key', secrets.agentKey))
  parts.push('Write-Host "azigate configurado em $dir"', '}')
  return `${parts.join('\n')}\n`
}
