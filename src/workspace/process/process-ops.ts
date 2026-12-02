import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { minimalEnv } from '../../agents/core/process.js'
import { WorkerRpcError } from '../protocol/protocol.js'
import { resolveInside } from '../security/jail.js'
import { killProcessTree } from './kill-tree.js'
import { resolveWindowsCommand } from './windows-command.js'

export const OUTPUT_LIMIT_BYTES = 1024 * 1024
const MAX_PROCESSES = 4
const MAX_ARGS = 256
const MAX_ARG_BYTES = 32 * 1024
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const KILL_GRACE_MS = 2000

export interface ExecPolicy {
  enabled: boolean
  allowedCommands?: ReadonlySet<string>
}

type Params = Record<string, unknown>

export function validateArgv(value: unknown, policy: ExecPolicy): string[] {
  if (!policy.enabled) throw new WorkerRpcError('exec_disabled', 'Execução desabilitada neste worker')
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ARGS) {
    throw new WorkerRpcError('invalid_params', 'argv deve ser uma lista não vazia de textos')
  }
  for (const item of value) {
    if (typeof item !== 'string' || item.includes('\0') || Buffer.byteLength(item) > MAX_ARG_BYTES) {
      throw new WorkerRpcError('invalid_params', 'argv contém um argumento inválido')
    }
  }
  const argv = value as string[]
  const program = argv[0] ?? ''
  if (program.length === 0) throw new WorkerRpcError('invalid_params', 'argv[0] não pode ser vazio')
  if (policy.allowedCommands && !policy.allowedCommands.has(program)) {
    throw new WorkerRpcError('command_not_allowed', 'Programa fora da allowlist do worker')
  }
  return argv
}

/**
 * Variáveis sem segredo de que programas Windows precisam para funcionar (sem `SystemRoot`,
 * por exemplo, o Node e o Git falham ao iniciar). Só entram quando o worker roda no Windows.
 */
export const WINDOWS_ENV_ALLOWLIST = [
  'SystemRoot',
  'SystemDrive',
  'windir',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'USERNAME',
  'USERDOMAIN',
  'COMPUTERNAME',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'CommonProgramFiles',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
] as const

/** Ambiente dos processos do workspace: mínimo, sem segredos do worker. */
export function workspaceEnv(source: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  return minimalEnv(source, platform === 'win32' ? WINDOWS_ENV_ALLOWLIST : [], { CI: '1', GIT_TERMINAL_PROMPT: '0' })
}

/**
 * `spawn` sem shell nas duas plataformas. No Windows, o programa é resolvido por caminho
 * absoluto (`resolveWindowsCommand`) e o filho não abre janela nem ganha console próprio.
 */
export function spawnWorkspaceProgram(
  program: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; group: boolean },
): ChildProcessWithoutNullStreams {
  if (process.platform === 'win32') {
    const command = resolveWindowsCommand(program, args, { env: options.env, execPath: process.execPath })
    return spawn(command.file, command.args, { cwd: options.cwd, env: options.env, shell: false, windowsHide: true, stdio: 'pipe' })
  }
  return spawn(program, [...args], { cwd: options.cwd, env: options.env, shell: false, detached: options.group, stdio: 'pipe' })
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  killProcessTree(child, signal)
}

class BoundedOutput {
  private chunks: Buffer[] = []
  private size = 0
  truncated = false

  push(chunk: Buffer): void {
    if (this.size >= OUTPUT_LIMIT_BYTES) {
      this.truncated = true
      return
    }
    const room = OUTPUT_LIMIT_BYTES - this.size
    const piece = chunk.length > room ? chunk.subarray(0, room) : chunk
    if (piece.length < chunk.length) this.truncated = true
    this.chunks.push(piece)
    this.size += piece.length
  }

  text(): string {
    return Buffer.concat(this.chunks, this.size).toString('utf8')
  }
}

export async function shellExec(root: string, params: Params, policy: ExecPolicy): Promise<unknown> {
  const argv = validateArgv(params.argv, policy)
  const cwd = resolveInside(root, params.cwd)
  const rawTimeout = params.timeoutMs
  if (rawTimeout !== undefined && (typeof rawTimeout !== 'number' || !Number.isSafeInteger(rawTimeout) || rawTimeout < 1 || rawTimeout > MAX_TIMEOUT_MS)) {
    throw new WorkerRpcError('invalid_params', `timeoutMs deve ficar entre 1 e ${MAX_TIMEOUT_MS}`)
  }
  const timeoutMs = rawTimeout ?? DEFAULT_TIMEOUT_MS
  const stdin = params.stdin
  if (stdin !== undefined && typeof stdin !== 'string') throw new WorkerRpcError('invalid_params', 'stdin deve ser texto')
  const [program, ...args] = argv as [string, ...string[]]
  const child = spawnWorkspaceProgram(program, args, { cwd, env: workspaceEnv(), group: true })
  return new Promise((resolve, reject) => {
    const stdout = new BoundedOutput()
    const stderr = new BoundedOutput()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child, 'SIGTERM')
      setTimeout(() => killGroup(child, 'SIGKILL'), KILL_GRACE_MS).unref()
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
    child.stdin.on('error', () => undefined)
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      reject(
        error.code === 'ENOENT'
          ? new WorkerRpcError('not_found', 'Programa não encontrado')
          : new WorkerRpcError('io_error', 'Falha ao iniciar o programa'),
      )
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({
        exitCode: code,
        signal,
        stdout: stdout.text(),
        stderr: stderr.text(),
        timedOut,
        truncated: stdout.truncated || stderr.truncated,
      })
    })
    if (stdin !== undefined) child.stdin.end(stdin)
    else child.stdin.end()
  })
}

interface ManagedProcessEntry {
  child: ChildProcess
  output: Buffer[]
  /** Posição absoluta do primeiro byte ainda guardado em `output`. */
  base: number
  size: number
  exitCode: number | null
  running: boolean
}

/** Processos de longa duração por workspace, com saída combinada em buffer circular. */
export class ProcessRegistry {
  private readonly processes = new Map<string, ManagedProcessEntry>()

  constructor(private readonly policy: ExecPolicy) {}

  start(root: string, params: Params): unknown {
    const argv = validateArgv(params.argv, this.policy)
    const cwd = resolveInside(root, params.cwd)
    const running = [...this.processes.values()].filter((entry) => entry.running).length
    if (running >= MAX_PROCESSES) throw new WorkerRpcError('process_limit', 'Limite de processos simultâneos atingido')
    const [program, ...args] = argv as [string, ...string[]]
    const child = spawnWorkspaceProgram(program, args, { cwd, env: workspaceEnv(), group: true })
    const id = `proc_${randomBytes(8).toString('hex')}`
    const entry: ManagedProcessEntry = { child, output: [], base: 0, size: 0, exitCode: null, running: true }
    const append = (chunk: Buffer): void => {
      entry.output.push(chunk)
      entry.size += chunk.length
      while (entry.size > OUTPUT_LIMIT_BYTES && entry.output.length > 1) {
        const removed = entry.output.shift()
        if (removed) {
          entry.size -= removed.length
          entry.base += removed.length
        }
      }
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.stdin?.on('error', () => undefined)
    child.on('error', () => {
      entry.running = false
    })
    child.on('close', (code) => {
      entry.running = false
      entry.exitCode = code
    })
    this.processes.set(id, entry)
    return { processId: id }
  }

  stdin(params: Params): unknown {
    const entry = this.entry(params.processId)
    const data = params.data
    if (data !== undefined && typeof data !== 'string') throw new WorkerRpcError('invalid_params', 'data deve ser texto')
    if (!entry.running || !entry.child.stdin || entry.child.stdin.destroyed) {
      throw new WorkerRpcError('conflict', 'O processo não aceita mais entrada')
    }
    if (data) entry.child.stdin.write(data)
    if (params.close === true) entry.child.stdin.end()
    return { written: data ? Buffer.byteLength(data) : 0 }
  }

  output(params: Params): unknown {
    const entry = this.entry(params.processId)
    const rawCursor = params.cursor
    if (rawCursor !== undefined && (typeof rawCursor !== 'number' || !Number.isSafeInteger(rawCursor) || rawCursor < 0)) {
      throw new WorkerRpcError('invalid_params', 'cursor inválido')
    }
    const cursor = Math.max(rawCursor ?? 0, entry.base)
    const all = Buffer.concat(entry.output, entry.size)
    const chunk = all.subarray(Math.min(cursor - entry.base, all.length))
    return {
      output: chunk.toString('utf8'),
      cursor: entry.base + all.length,
      running: entry.running,
      exitCode: entry.exitCode,
    }
  }

  kill(params: Params): unknown {
    const entry = this.entry(params.processId)
    const signal = params.signal ?? 'SIGTERM'
    if (signal !== 'SIGTERM' && signal !== 'SIGKILL' && signal !== 'SIGINT') {
      throw new WorkerRpcError('invalid_params', 'signal deve ser SIGTERM, SIGKILL ou SIGINT')
    }
    if (!entry.running) return { killed: false }
    killGroup(entry.child, signal)
    return { killed: true }
  }

  killAll(): void {
    for (const entry of this.processes.values()) if (entry.running) killGroup(entry.child, 'SIGKILL')
  }

  private entry(processId: unknown): ManagedProcessEntry {
    const entry = typeof processId === 'string' ? this.processes.get(processId) : undefined
    if (!entry) throw new WorkerRpcError('process_not_found', 'Processo não encontrado')
    return entry
  }
}
