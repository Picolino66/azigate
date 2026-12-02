import { existsSync } from 'node:fs'
import { win32 } from 'node:path'
import { WorkerRpcError } from '../protocol/protocol.js'

export interface WindowsCommand {
  file: string
  args: string[]
}

export interface WindowsCommandOptions {
  env?: NodeJS.ProcessEnv
  /** Executável do Node que roda o Workspace Server (`process.execPath`). */
  execPath?: string
  exists?: (path: string) => boolean
}

// Executados direto pelo CreateProcess, sem shell.
const DIRECT_EXTENSIONS = ['.exe', '.com']
// `.cmd`/`.bat` só rodam via cmd.exe, cujo escape de argumentos é inseguro (BatBadBut).
const SCRIPT_EXTENSIONS = ['.cmd', '.bat']
// Shims do npm que podem rodar pelo `node.exe` + script JS, sem cmd.exe.
const NPM_SCRIPTS: Readonly<Record<string, string>> = { npm: 'npm-cli.js', npx: 'npx-cli.js' }

function notAllowed(program: string): WorkerRpcError {
  return new WorkerRpcError(
    'command_not_allowed',
    `"${program}" é um script .cmd/.bat; no Windows o worker só executa .exe/.com sem shell (npm e npx são exceção)`,
  )
}

/**
 * Resolve `argv[0]` no Windows como o CreateProcess faria, mas sem cmd.exe (ADR-029):
 * `.exe`/`.com` pelo PATH rodam direto; `npm`/`npx` rodam como `node.exe <npm-cli.js>`;
 * qualquer outro `.cmd`/`.bat` é recusado. A allowlist continua comparando o nome pedido.
 */
export function resolveWindowsCommand(program: string, args: readonly string[], options: WindowsCommandOptions = {}): WindowsCommand {
  const env = options.env ?? process.env
  const exists = options.exists ?? existsSync
  const extension = win32.extname(program).toLowerCase()
  const hasPath = program.includes('\\') || program.includes('/')

  if (hasPath) {
    if (DIRECT_EXTENSIONS.includes(extension) && exists(program)) return { file: program, args: [...args] }
    if (SCRIPT_EXTENSIONS.includes(extension) || exists(`${program}.cmd`) || exists(`${program}.bat`)) throw notAllowed(program)
    throw new WorkerRpcError('not_found', 'Programa não encontrado')
  }

  // Só diretórios absolutos do PATH. O CreateProcess procuraria antes na pasta atual (o
  // workspace), onde o agente pode ter criado um `git.exe`; aqui ela nunca é consultada.
  const dirs = (env.PATH ?? env.Path ?? '')
    .split(';')
    .map((dir) => dir.trim().replace(/^"(.*)"$/u, '$1'))
    .filter((dir) => dir !== '' && win32.isAbsolute(dir))
  const candidates = extension ? [''] : [...DIRECT_EXTENSIONS, ...SCRIPT_EXTENSIONS]
  for (const dir of dirs) {
    for (const suffix of candidates) {
      const full = win32.join(dir, `${program}${suffix}`)
      if (!exists(full)) continue
      const found = win32.extname(full).toLowerCase()
      if (DIRECT_EXTENSIONS.includes(found)) return { file: full, args: [...args] }
      const base = win32.basename(program, extension).toLowerCase()
      const script = NPM_SCRIPTS[base]
      if (SCRIPT_EXTENSIONS.includes(found) && script) return npmViaNode(script, args, dir, options.execPath, exists, program)
      throw notAllowed(program)
    }
  }
  throw new WorkerRpcError('not_found', 'Programa não encontrado')
}

function npmViaNode(
  script: string,
  args: readonly string[],
  shimDir: string,
  execPath: string | undefined,
  exists: (path: string) => boolean,
  program: string,
): WindowsCommand {
  // O instalador do Node põe node.exe e node_modules\npm na mesma pasta do npm.cmd.
  const nodeDirs = [shimDir, ...(execPath ? [win32.dirname(execPath)] : [])]
  for (const dir of nodeDirs) {
    const node = win32.join(dir, 'node.exe')
    const cli = win32.join(dir, 'node_modules', 'npm', 'bin', script)
    if (exists(node) && exists(cli)) return { file: node, args: [cli, ...args] }
  }
  throw notAllowed(program)
}
