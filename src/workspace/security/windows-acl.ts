import { execFileSync } from 'node:child_process'
import { win32 } from 'node:path'

/**
 * No Windows não existe o modo `0600`: o equivalente é uma ACL que só concede acesso ao
 * próprio usuário (ADR-029). SYSTEM e Administradores já leem qualquer arquivo da máquina,
 * então também são aceitos; qualquer outra concessão (Usuários, Todos, outra conta) recusa.
 */
export const WINDOWS_TRUSTED_SIDS: ReadonlySet<string> = new Set([
  'S-1-5-18', // LocalSystem
  'S-1-5-32-544', // BUILTIN\Administradores
])

export interface AclRule {
  sid: string
  type: 'Allow' | 'Deny'
}

export interface AclReport {
  /** SID do usuário que executa o processo. */
  user: string
  rules: AclRule[]
}

export type AclReader = (path: string) => AclReport

// O caminho entra por variável de ambiente, nunca interpolado no script (sem injeção).
// A saída usa SIDs, que não mudam com o idioma do Windows (ao contrário dos nomes das contas).
const ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$acl = Get-Acl -LiteralPath $env:AZIGATE_ACL_TARGET',
  '$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  '$rules = @($acl.Access | ForEach-Object { @{ sid = $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value; type = [string]$_.AccessControlType } })',
  '@{ user = $user; rules = $rules } | ConvertTo-Json -Compress -Depth 4',
].join('; ')

function powershellPath(env: NodeJS.ProcessEnv): string {
  return win32.join(env.SystemRoot ?? env.windir ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

export function parseAclReport(raw: string): AclReport {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('Não foi possível interpretar a ACL do arquivo')
  }
  const record = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  const user = record.user
  // ConvertTo-Json devolve objeto em vez de lista quando há uma única regra.
  const list = Array.isArray(record.rules) ? record.rules : record.rules === undefined || record.rules === null ? [] : [record.rules]
  if (typeof user !== 'string' || !user.startsWith('S-1-')) throw new Error('Não foi possível identificar o usuário atual do Windows')
  const rules = list.map((item): AclRule => {
    const rule = typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : {}
    if (typeof rule.sid !== 'string' || (rule.type !== 'Allow' && rule.type !== 'Deny')) {
      throw new Error('Não foi possível interpretar a ACL do arquivo')
    }
    return { sid: rule.sid, type: rule.type }
  })
  return { user, rules }
}

/** Lê a ACL com o PowerShell do sistema (caminho absoluto, sem shell e sem perfil). */
export const readWindowsAcl: AclReader = (path) => {
  let output: string
  try {
    output = execFileSync(powershellPath(process.env), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ACL_SCRIPT], {
      encoding: 'utf8',
      env: { ...process.env, AZIGATE_ACL_TARGET: path },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20_000,
      windowsHide: true,
    })
  } catch {
    throw new Error('Não foi possível verificar a ACL do arquivo (PowerShell indisponível?)')
  }
  return parseAclReport(output.trim())
}

/** Recusa (fail-closed) se alguma regra Allow conceder acesso a outra identidade. */
export function assertPrivateAcl(report: AclReport, label: string): void {
  const foreign = report.rules.filter((rule) => rule.type === 'Allow' && rule.sid !== report.user && !WINDOWS_TRUSTED_SIDS.has(rule.sid))
  if (foreign.length > 0 || !report.rules.some((rule) => rule.type === 'Allow' && rule.sid === report.user)) {
    throw new Error(`O arquivo ${label} precisa ser acessível só pelo seu usuário (icacls <arquivo> /inheritance:r /grant:r "%USERNAME%:F")`)
  }
}
