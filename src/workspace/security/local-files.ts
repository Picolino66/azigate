import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, win32 } from 'node:path'
import { assertPrivateAcl, readWindowsAcl, type AclReader } from './windows-acl.js'

/**
 * Pasta de configuração local da máquina do projeto (B): `AZIGATE_CONFIG_DIR`, senão
 * `$XDG_CONFIG_HOME/azigate`, senão `%APPDATA%\azigate` no Windows ou `~/.config/azigate`.
 * Usada pelo Workspace Server, pelo `azigate-agent` e pela extensão para funcionarem sem
 * flags depois do `client:setup`.
 */
export function azigateConfigDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const explicit = env.AZIGATE_CONFIG_DIR?.trim()
  if (explicit) return explicit
  const xdg = env.XDG_CONFIG_HOME?.trim()
  if (xdg) return join(xdg, 'azigate')
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim()
    return appData ? win32.join(appData, 'azigate') : win32.join(env.USERPROFILE?.trim() || homedir(), 'AppData', 'Roaming', 'azigate')
  }
  return join(env.HOME?.trim() || homedir(), '.config', 'azigate')
}

export interface PrivateFileOptions {
  platform?: NodeJS.Platform
  readAcl?: AclReader
}

/**
 * Segredo em arquivo: não pode ser legível por grupo ou outros usuários (como uma chave SSH).
 * POSIX exige modo sem bits de grupo/outros; Windows exige ACL só do usuário (ADR-029).
 */
export function readPrivateFile(path: string, label: string, options: PrivateFileOptions = {}): string {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    statSync(path)
    assertPrivateAcl((options.readAcl ?? readWindowsAcl)(path), label)
  } else {
    const info = statSync(path)
    if ((info.mode & 0o077) !== 0) throw new Error(`O arquivo ${label} precisa ter permissão 0600`)
  }
  const value = readFileSync(path, 'utf8').replace(/^\uFEFF/u, '').trim()
  if (!value) throw new Error(`O arquivo ${label} está vazio`)
  return value
}
