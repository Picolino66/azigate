import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { killProcessTree, type KillTreeOptions } from '../workspace/process/kill-tree.js'
import { WINDOWS_ENV_ALLOWLIST } from '../workspace/process/process-ops.js'
import type { ServerStatus } from './protocol.js'

export const DEFAULT_SERVER_COMMAND = 'azigate-workspace'

const BARE_COMMAND = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const MAX_LOG_LINE = 2000
const STOP_GRACE_MS = 5000

// O Workspace Server lê a configuração de ~/.config/azigate (%APPDATA%\azigate no Windows);
// o resto do ambiente do editor (tokens, chaves de outras ferramentas) não é repassado.
const ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'AZIGATE_CONFIG_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTPS_PROXY',
  'NO_PROXY',
] as const

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

export interface WorkspaceProcessHooks {
  onStatus(status: ServerStatus, detail?: string): void
  onLog(line: string): void
}

export interface PlatformOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  exists?: (path: string) => boolean
}

/**
 * Programa do Workspace Server: nome simples resolvido pelo PATH ou caminho absoluto. Nada de
 * shell, argumentos ou valores começando com `-` (a configuração é de escopo `machine`).
 */
export function validateServerCommand(raw: string | undefined, platform: NodeJS.Platform = process.platform): string {
  const command = raw?.trim() || DEFAULT_SERVER_COMMAND
  if (command.startsWith('-')) throw new Error('O comando do Workspace Server não pode começar com "-"')
  if ((platform === 'win32' ? win32 : posix).isAbsolute(command)) return command
  if (!BARE_COMMAND.test(command)) {
    throw new Error('O comando do Workspace Server deve ser um nome de programa ou um caminho absoluto, sem argumentos')
  }
  return command
}

export function minimalEnv(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  const names: readonly string[] = platform === 'win32' ? [...ENV_ALLOWLIST, ...WINDOWS_ENV_ALLOWLIST] : ENV_ALLOWLIST
  for (const name of names) {
    const value = env[name]
    if (value !== undefined) result[name] = value
  }
  return result
}

export interface ServerLaunch {
  file: string
  args: string[]
}

function absoluteDirs(env: NodeJS.ProcessEnv): string[] {
  return (env.PATH ?? env.Path ?? '')
    .split(';')
    .map((dir) => dir.trim().replace(/^"(.*)"$/u, '$1'))
    .filter((dir) => dir !== '' && win32.isAbsolute(dir))
}

/**
 * Como iniciar o Workspace Server. POSIX: o próprio comando. Windows (ADR-029): `.exe` roda
 * direto; o `azigate-workspace.cmd` criado pelo `npm install -g` vira
 * `node.exe <prefixo>\node_modules\azigate-client\bin\azigate-workspace.mjs`, porque o Node
 * não executa `.cmd` sem shell; `.mjs`/`.js` absolutos rodam pelo `node.exe`.
 */
export function resolveServerLaunch(rawCommand: string | undefined, options: PlatformOptions = {}): ServerLaunch {
  const platform = options.platform ?? process.platform
  const command = validateServerCommand(rawCommand, platform)
  if (platform !== 'win32') return { file: command, args: [] }
  const env = options.env ?? process.env
  const exists = options.exists ?? existsSync
  const findNode = (preferredDir: string): string => {
    for (const dir of [preferredDir, ...absoluteDirs(env)]) {
      const node = win32.join(dir, 'node.exe')
      if (exists(node)) return node
    }
    throw new Error('node.exe não encontrado no PATH; instale o Node.js')
  }
  const fromShim = (shim: string): ServerLaunch => {
    const dir = win32.dirname(shim)
    const name = win32.basename(shim, win32.extname(shim)).toLowerCase()
    // Só o atalho do próprio Workspace Server; outro .cmd nunca vira `node <script>`.
    const script = win32.join(dir, 'node_modules', 'azigate-client', 'bin', `${DEFAULT_SERVER_COMMAND}.mjs`)
    if (name !== DEFAULT_SERVER_COMMAND || !exists(script)) throw new Error(`${shim} não é o atalho do azigate-client instalado pelo npm`)
    return { file: findNode(dir), args: [script] }
  }
  const extension = win32.extname(command).toLowerCase()
  if (win32.isAbsolute(command)) {
    if (extension === '.exe' || extension === '.com') return { file: command, args: [] }
    if (extension === '.cmd') return fromShim(command)
    if (extension === '.mjs' || extension === '.js') return { file: findNode(win32.dirname(command)), args: [command] }
    throw new Error('No Windows, o comando do Workspace Server deve ser .exe, o atalho .cmd do npm ou um script .mjs')
  }
  for (const dir of absoluteDirs(env)) {
    for (const suffix of ['.exe', '.com']) {
      const full = win32.join(dir, `${command}${suffix}`)
      if (exists(full)) return { file: full, args: [] }
    }
    const shim = win32.join(dir, `${command}.cmd`)
    if (exists(shim)) return fromShim(shim)
  }
  throw new Error(`"${command}" não encontrado; instale o azigate-client`)
}

/**
 * Inicia e para o `azigate-workspace` local, sem shell e sem argumentos: ele usa o
 * `workspace.json` do `client:setup`. A saída vai linha a linha para o canal de log local.
 */
export class WorkspaceServerProcess {
  private child: ChildProcess | undefined
  private killTimer: NodeJS.Timeout | undefined
  private stopping = false

  private readonly platform: NodeJS.Platform

  constructor(
    private readonly hooks: WorkspaceProcessHooks,
    private readonly spawn: SpawnFn = nodeSpawn,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly platformOptions: PlatformOptions & { kill?: KillTreeOptions['kill'] } = {},
  ) {
    this.platform = platformOptions.platform ?? process.platform
  }

  get running(): boolean {
    return this.child !== undefined
  }

  start(rawCommand: string | undefined): void {
    if (this.child) return
    let launch: ServerLaunch
    try {
      launch = resolveServerLaunch(rawCommand, { ...this.platformOptions, platform: this.platform, env: this.env })
    } catch (error) {
      this.hooks.onStatus('failed', error instanceof Error ? error.message : 'comando inválido')
      return
    }
    const command = launch.file
    this.stopping = false
    this.hooks.onStatus('starting')
    let child: ChildProcess
    try {
      child = this.spawn(launch.file, launch.args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: minimalEnv(this.env, this.platform),
        detached: this.platform !== 'win32',
        windowsHide: true,
      })
    } catch (error) {
      this.hooks.onStatus('failed', error instanceof Error ? error.message : 'falha ao iniciar')
      return
    }
    this.child = child
    this.pipe(child.stdout)
    this.pipe(child.stderr)
    child.once('spawn', () => {
      if (this.child === child) this.hooks.onStatus('running')
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (this.child !== child) return
      this.child = undefined
      const detail = error.code === 'ENOENT' ? `"${command}" não encontrado; instale o azigate-client` : error.message
      this.hooks.onStatus('failed', detail)
    })
    child.once('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = undefined
      if (this.killTimer) clearTimeout(this.killTimer)
      if (this.stopping) this.hooks.onStatus('stopped')
      else this.hooks.onStatus('failed', `encerrou (${signal ?? `código ${code ?? '?'}`})`)
    })
  }

  /**
   * POSIX: SIGTERM no grupo de processos e SIGKILL depois de 5 s. Windows: `taskkill /T /F`
   * encerra o servidor e os programas que ele iniciou (ADR-029).
   */
  stop(): void {
    const child = this.child
    if (!child) return
    this.stopping = true
    this.signal(child, 'SIGTERM')
    if (this.platform === 'win32') return
    this.killTimer = setTimeout(() => this.signal(child, 'SIGKILL'), STOP_GRACE_MS)
    this.killTimer.unref()
  }

  private signal(child: ChildProcess, signal: NodeJS.Signals): void {
    try {
      killProcessTree(child, signal, {
        platform: this.platform,
        env: this.env,
        spawn: this.spawn,
        ...(this.platformOptions.kill ? { kill: this.platformOptions.kill } : {}),
      })
    } catch {
      // processo já encerrado
    }
  }

  private pipe(stream: NodeJS.ReadableStream | null | undefined): void {
    if (!stream) return
    let buffer = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index !== -1) {
        this.emit(buffer.slice(0, index))
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
      }
      if (buffer.length > MAX_LOG_LINE) {
        this.emit(buffer)
        buffer = ''
      }
    })
    stream.on('end', () => {
      if (buffer) this.emit(buffer)
      buffer = ''
    })
  }

  private emit(line: string): void {
    const text = line.replace(/\r$/u, '')
    if (text) this.hooks.onLog(text.length > MAX_LOG_LINE ? `${text.slice(0, MAX_LOG_LINE)}…` : text)
  }
}
