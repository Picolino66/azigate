import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { win32 } from 'node:path'

export interface KillTreeOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  kill?: (pid: number, signal: NodeJS.Signals) => void
}

/** `taskkill.exe` por caminho absoluto, para não depender do PATH. */
export function taskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(env.SystemRoot ?? env.windir ?? 'C:\\Windows', 'System32', 'taskkill.exe')
}

/**
 * Encerra o processo e todos os descendentes. POSIX: sinal no grupo (o filho nasce com
 * `detached: true`). Windows: não há grupos nem sinais; `taskkill /T /F` encerra a árvore
 * (ADR-029). Se a árvore não puder ser alcançada, cai para o processo direto.
 */
export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals, options: KillTreeOptions = {}): void {
  const pid = child.pid
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    const spawn = options.spawn ?? nodeSpawn
    try {
      const killer = spawn(taskkillPath(options.env), ['/pid', String(pid), '/T', '/F'], {
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.on('error', () => child.kill(signal))
    } catch {
      child.kill(signal)
    }
    return
  }
  const kill = options.kill ?? ((target: number, sig: NodeJS.Signals) => process.kill(target, sig))
  try {
    kill(-pid, signal)
  } catch {
    child.kill(signal)
  }
}
