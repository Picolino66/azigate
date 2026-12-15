import { realpathSync } from 'node:fs'
import { posix, win32, type PlatformPath } from 'node:path'
import { WorkerRpcError } from '../protocol/protocol.js'

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/iu
// Nomes curtos 8.3 (`PROGRA~1`, `GIT~1`) apontam para outro nome longo e burlariam regras por nome.
const WINDOWS_SHORT_NAME = /~[0-9]/u

function pathModule(platform: NodeJS.Platform): PlatformPath {
  return platform === 'win32' ? win32 : posix
}

function realpath(path: string, platform: NodeJS.Platform): string {
  // No Windows, o realpath nativo resolve junctions, nomes 8.3 e a grafia real (maiúsculas).
  return platform === 'win32' ? realpathSync.native(path) : realpathSync(path)
}

/** `candidate` é a própria raiz ou está dentro dela (sem diferenciar maiúsculas no Windows). */
export function withinRoot(root: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  const { sep } = pathModule(platform)
  const norm = platform === 'win32' ? (value: string) => value.toLowerCase() : (value: string) => value
  const base = norm(root)
  const target = norm(candidate)
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
}

/**
 * Componentes que o Windows reinterpreta e que permitiriam escapar de regras por nome (como a
 * proteção do `.git`): fluxos alternativos (`a:b`), ponto ou espaço final (`.git.` vira `.git`),
 * nomes de dispositivo (`NUL`, `COM1`) e nomes curtos 8.3. Devolve o motivo ou `undefined`.
 */
export function windowsPathProblem(input: string): string | undefined {
  for (const part of input.split(/[\\/]+/u)) {
    if (part === '' || part === '.' || part === '..') continue
    if (part.includes(':')) return 'path contém ":" (unidade ou fluxo alternativo)'
    if (/[. ]$/u.test(part)) return 'path contém componente terminado em ponto ou espaço'
    if (WINDOWS_RESERVED.test(part)) return 'path contém nome de dispositivo reservado do Windows'
    if (WINDOWS_SHORT_NAME.test(part)) return 'path contém nome curto 8.3 (~N)'
    if (/[<>"|?*]/u.test(part) || [...part].some((char) => char.charCodeAt(0) < 0x20)) return 'path contém caractere inválido no Windows'
  }
  return undefined
}

function outside(): WorkerRpcError {
  return new WorkerRpcError('path_outside_workspace', 'O caminho sai do workspace')
}

/**
 * Resolve um caminho relativo dentro da raiz (já em `realpath`) do workspace. Recusa
 * absolutos, `~` e bytes nulos; resolve symlinks do ancestral existente mais próximo e
 * exige que o resultado continue dentro da raiz (ADR-023). No Windows, também recusa os
 * componentes de `windowsPathProblem` (ADR-029).
 */
export function resolveInside(root: string, input: unknown, platform: NodeJS.Platform = process.platform): string {
  if (input === undefined) return root
  if (typeof input !== 'string' || input.length > 4096) {
    throw new WorkerRpcError('invalid_params', 'path deve ser texto')
  }
  if (input.includes('\0')) throw new WorkerRpcError('invalid_params', 'path contém byte nulo')
  const path = pathModule(platform)
  if (path.isAbsolute(input) || input.startsWith('~')) throw outside()
  if (platform === 'win32') {
    const problem = windowsPathProblem(input)
    if (problem) throw new WorkerRpcError('invalid_params', problem)
  }
  const candidate = path.resolve(root, input === '' ? '.' : input)
  if (!withinRoot(root, candidate, platform)) throw outside()

  let existing = candidate
  const missing: string[] = []
  let real: string | undefined
  while (real === undefined) {
    try {
      real = realpath(existing, platform)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || existing === root) throw outside()
      missing.unshift(path.basename(existing))
      existing = path.dirname(existing)
    }
  }
  const finalPath = missing.length > 0 ? path.join(real, ...missing) : real
  if (!withinRoot(root, finalPath, platform)) throw outside()
  return finalPath
}

/**
 * Resolve a entrada em si (sem seguir symlink no último componente): o diretório pai passa
 * pela jail e o nome final é mantido. Usado em remoção, para apagar o link e nunca o alvo.
 */
export function resolveEntry(root: string, input: string, platform: NodeJS.Platform = process.platform): string {
  const path = pathModule(platform)
  const parentInput = path.dirname(input)
  const name = path.basename(input)
  if (name === '' || name === '.' || name === '..') throw outside()
  if (platform === 'win32') {
    const problem = windowsPathProblem(input)
    if (problem) throw new WorkerRpcError('invalid_params', problem)
  }
  const parent = resolveInside(root, parentInput === '.' ? undefined : parentInput, platform)
  const entry = path.join(parent, name)
  const isRoot = platform === 'win32' ? entry.toLowerCase() === root.toLowerCase() : entry === root
  if (!withinRoot(root, entry, platform) || isRoot) throw outside()
  return entry
}

/** Caminho relativo à raiz, para respostas ao agente (nunca o path real da máquina B). */
export function toRelative(root: string, absolutePath: string, platform: NodeJS.Platform = process.platform): string {
  const path = pathModule(platform)
  const rel = path.relative(root, absolutePath)
  return rel === '' ? '.' : rel.split(path.sep).join('/')
}
