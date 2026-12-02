import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { buildClientSetupScript, parseClientSetupArgs } from '../src/agentd/client-setup.js'
import { writeFile, makeDirectory, deletePath } from '../src/workspace/filesystem/fs-ops.js'
import { killProcessTree, taskkillPath } from '../src/workspace/process/kill-tree.js'
import { workspaceEnv } from '../src/workspace/process/process-ops.js'
import { resolveWindowsCommand } from '../src/workspace/process/windows-command.js'
import { resolveEntry, resolveInside, windowsPathProblem, withinRoot } from '../src/workspace/security/jail.js'
import { azigateConfigDir, readPrivateFile } from '../src/workspace/security/local-files.js'
import { assertPrivateAcl, parseAclReport, type AclReport } from '../src/workspace/security/windows-acl.js'
import { WorkspaceServerProcess, minimalEnv, resolveServerLaunch, validateServerCommand } from '../src/vscode-extension/workspace-process.js'
import { tempDir } from './helpers/agents.js'

const USER = 'S-1-5-21-1111111111-2222222222-3333333333-1001'

function existsIn(paths: readonly string[]): (path: string) => boolean {
  const set = new Set(paths.map((path) => path.toLowerCase()))
  return (path) => set.has(path.toLowerCase())
}

describe('Windows — arquivos privados por ACL', () => {
  const report = (...rules: AclReport['rules']): AclReport => ({ user: USER, rules })

  it('aceita só o usuário, SYSTEM e Administradores', () => {
    expect(() => assertPrivateAcl(report({ sid: USER, type: 'Allow' }), 'da chave')).not.toThrow()
    expect(() =>
      assertPrivateAcl(report({ sid: USER, type: 'Allow' }, { sid: 'S-1-5-18', type: 'Allow' }, { sid: 'S-1-5-32-544', type: 'Allow' }), 'da chave'),
    ).not.toThrow()
    expect(() => assertPrivateAcl(report({ sid: USER, type: 'Allow' }, { sid: 'S-1-1-0', type: 'Deny' }), 'da chave')).not.toThrow()
  })

  it.each([
    ['Usuários', 'S-1-5-32-545'],
    ['Todos', 'S-1-1-0'],
    ['Usuários autenticados', 'S-1-5-11'],
    ['outra conta', 'S-1-5-21-1111111111-2222222222-3333333333-1002'],
  ])('recusa concessão a %s', (_name, sid) => {
    expect(() => assertPrivateAcl(report({ sid: USER, type: 'Allow' }, { sid, type: 'Allow' }), 'da chave')).toThrow(/só pelo seu usuário/u)
  })

  it('recusa ACL sem concessão ao próprio usuário', () => {
    expect(() => assertPrivateAcl(report({ sid: 'S-1-5-18', type: 'Allow' }), 'do token')).toThrow(/só pelo seu usuário/u)
  })

  it('interpreta a saída do PowerShell e falha fechado em formato inesperado', () => {
    expect(parseAclReport(JSON.stringify({ user: USER, rules: { sid: USER, type: 'Allow' } }))).toEqual(report({ sid: USER, type: 'Allow' }))
    expect(parseAclReport(JSON.stringify({ user: USER, rules: [{ sid: USER, type: 'Allow' }, { sid: 'S-1-5-18', type: 'Deny' }] })).rules).toHaveLength(2)
    expect(parseAclReport(JSON.stringify({ user: USER, rules: null })).rules).toEqual([])
    expect(() => parseAclReport('não é json')).toThrow(/interpretar/u)
    expect(() => parseAclReport(JSON.stringify({ user: 'ana', rules: [] }))).toThrow(/usuário atual/u)
    expect(() => parseAclReport(JSON.stringify({ user: USER, rules: [{ sid: USER, type: 'Talvez' }] }))).toThrow(/interpretar/u)
  })

  it('readPrivateFile usa a ACL no Windows, ignora o modo POSIX e remove BOM', () => {
    const file = join(tempDir('azwin-'), 'agent.key')
    writeFileSync(file, '\uFEFFchave-do-windows\r\n', { mode: 0o644 })
    const seen: string[] = []
    const readAcl = (path: string): AclReport => {
      seen.push(path)
      return report({ sid: USER, type: 'Allow' })
    }
    expect(readPrivateFile(file, 'da chave', { platform: 'win32', readAcl })).toBe('chave-do-windows')
    expect(seen).toEqual([file])
    expect(() => readPrivateFile(file, 'da chave', { platform: 'win32', readAcl: () => report({ sid: USER, type: 'Allow' }, { sid: 'S-1-1-0', type: 'Allow' }) })).toThrow(
      /só pelo seu usuário/u,
    )
    expect(() => readPrivateFile(file, 'da chave', { platform: 'linux' })).toThrow(/0600/u)
  })

  it('usa %APPDATA%\\azigate como pasta de configuração no Windows', () => {
    expect(azigateConfigDir({ APPDATA: 'C:\\Users\\ana\\AppData\\Roaming' }, 'win32')).toBe('C:\\Users\\ana\\AppData\\Roaming\\azigate')
    expect(azigateConfigDir({ USERPROFILE: 'C:\\Users\\ana' }, 'win32')).toBe('C:\\Users\\ana\\AppData\\Roaming\\azigate')
    expect(azigateConfigDir({ APPDATA: 'C:\\x', AZIGATE_CONFIG_DIR: 'D:\\cfg' }, 'win32')).toBe('D:\\cfg')
    expect(azigateConfigDir({ HOME: '/home/ana' }, 'linux')).toBe('/home/ana/.config/azigate')
  })
})

describe('Windows — jail do workspace', () => {
  it.each([
    ['.git.', /ponto ou espaço/u],
    ['src/arquivo ', /ponto ou espaço/u],
    ['.git::$INDEX_ALLOCATION/config', /":"/u],
    ['arquivo.txt:fluxo', /":"/u],
    ['D:segredo', /":"/u],
    ['NUL', /dispositivo/u],
    ['src\\com1.txt', /dispositivo/u],
    ['GIT~1\\config', /8\.3/u],
    ['a<b', /caractere inválido/u],
    ['a\u0001b', /caractere inválido/u],
  ])('recusa %j', (input, message) => {
    expect(windowsPathProblem(input)).toMatch(message)
    expect(() => resolveInside('C:\\projetos\\app', input, 'win32')).toThrow(message)
  })

  it('aceita nomes comuns', () => {
    for (const input of ['src\\app.ts', 'src/app.ts', '.github/workflows/ci.yml', 'docs/a.b.md', '..\\app\\x', '.', '']) {
      expect(windowsPathProblem(input)).toBeUndefined()
    }
  })

  it('recusa caminhos absolutos, de outra unidade e UNC', () => {
    for (const input of ['C:\\Windows\\win.ini', 'C:/Windows', '\\Windows', '\\\\servidor\\c$\\x', '~\\x']) {
      expect(() => resolveInside('C:\\projetos\\app', input, 'win32')).toThrow(/sai do workspace|":"/u)
    }
    expect(() => resolveInside('C:\\projetos\\app', '..\\app-irmao\\x', 'win32')).toThrow(/sai do workspace/u)
    expect(() => resolveEntry('C:\\projetos\\app', '..\\fora', 'win32')).toThrow(/sai do workspace/u)
  })

  it('compara a raiz sem diferenciar maiúsculas e sem confundir prefixos', () => {
    expect(withinRoot('C:\\Projetos\\App', 'c:\\projetos\\app\\src', 'win32')).toBe(true)
    expect(withinRoot('C:\\Projetos\\App', 'C:\\Projetos\\App', 'win32')).toBe(true)
    expect(withinRoot('C:\\Projetos\\App', 'C:\\Projetos\\AppIrmao\\x', 'win32')).toBe(false)
    expect(withinRoot('/srv/App', '/srv/app/x', 'linux')).toBe(false)
  })

  it('protege .git sem diferenciar maiúsculas em qualquer plataforma', async () => {
    const root = tempDir('azwin-root-')
    for (const path of ['.GIT/config', '.Git/hooks/pre-commit', 'pacote/.GiT/HEAD']) {
      await expect(writeFile(root, { path, content: 'x', createDirectories: true })).rejects.toMatchObject({ code: 'permission_denied' })
    }
    await expect(makeDirectory(root, { path: '.GIT/hooks' })).rejects.toMatchObject({ code: 'permission_denied' })
    await expect(deletePath(root, { path: '.GIT' })).rejects.toMatchObject({ code: 'permission_denied' })
    await expect(writeFile(root, { path: '.github/ci.yml', content: 'ok', createDirectories: true })).resolves.toEqual({ bytesWritten: 2 })
  })
})

describe('Windows — execução sem shell', () => {
  const env = { PATH: 'C:\\Windows\\System32;.;relativo\\bin;"C:\\Program Files\\Git\\cmd";C:\\Program Files\\nodejs\\' }

  it('resolve .exe pelo PATH em caminho absoluto e nunca pela pasta atual', () => {
    const exists = existsIn(['C:\\Program Files\\Git\\cmd\\git.exe', '.\\git.exe', 'git.exe', 'relativo\\bin\\git.exe'])
    expect(resolveWindowsCommand('git', ['status'], { env, exists })).toEqual({ file: 'C:\\Program Files\\Git\\cmd\\git.exe', args: ['status'] })
  })

  it('executa npm e npx como node.exe + script JS, sem cmd.exe', () => {
    const exists = existsIn([
      'C:\\Program Files\\nodejs\\npm.cmd',
      'C:\\Program Files\\nodejs\\npx.cmd',
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
      'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js',
    ])
    expect(resolveWindowsCommand('npm', ['test'], { env, exists })).toEqual({
      file: 'C:\\Program Files\\nodejs\\node.exe',
      args: ['C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js', 'test'],
    })
    expect(resolveWindowsCommand('npx', ['vitest'], { env, exists }).args[0]).toMatch(/npx-cli\.js$/u)
    expect(resolveWindowsCommand('npm.cmd', ['test'], { env, exists }).file).toBe('C:\\Program Files\\nodejs\\node.exe')
  })

  it('recusa outros .cmd/.bat e informa programa ausente', () => {
    const exists = existsIn(['C:\\Program Files\\nodejs\\yarn.cmd', 'C:\\ferramentas\\deploy.bat', 'C:\\Program Files\\nodejs\\npm.cmd'])
    expect(() => resolveWindowsCommand('yarn', [], { env, exists })).toThrow(expect.objectContaining({ code: 'command_not_allowed' }))
    expect(() => resolveWindowsCommand('C:\\ferramentas\\deploy.bat', [], { env, exists })).toThrow(expect.objectContaining({ code: 'command_not_allowed' }))
    // npm.cmd sem node.exe e npm-cli.js ao lado também é recusado.
    expect(() => resolveWindowsCommand('npm', [], { env, exists })).toThrow(expect.objectContaining({ code: 'command_not_allowed' }))
    expect(() => resolveWindowsCommand('inexistente', [], { env, exists })).toThrow(expect.objectContaining({ code: 'not_found' }))
    expect(resolveWindowsCommand('C:\\bin\\tool.exe', ['-v'], { env, exists: existsIn(['C:\\bin\\tool.exe']) })).toEqual({ file: 'C:\\bin\\tool.exe', args: ['-v'] })
  })

  it('repassa as variáveis do Windows sem segredos', () => {
    const source = { PATH: 'C:\\x', SystemRoot: 'C:\\Windows', PATHEXT: '.EXE', TEMP: 'C:\\t', AGENT_API_KEYS: 'x', GITHUB_TOKEN: 'y' }
    expect(workspaceEnv(source, 'win32')).toMatchObject({ PATH: 'C:\\x', SystemRoot: 'C:\\Windows', PATHEXT: '.EXE', TEMP: 'C:\\t', CI: '1' })
    expect(workspaceEnv(source, 'win32')).not.toHaveProperty('AGENT_API_KEYS')
    expect(workspaceEnv(source, 'win32')).not.toHaveProperty('GITHUB_TOKEN')
    expect(workspaceEnv(source, 'linux')).not.toHaveProperty('SystemRoot')
  })

  it('encerra a árvore com taskkill no Windows e o grupo no POSIX', () => {
    const calls: { command: string; args: readonly string[]; options: SpawnOptions }[] = []
    const killer = new EventEmitter()
    const child = { pid: 321, exitCode: null, signalCode: null, kill: () => true } as unknown as ChildProcess
    killProcessTree(child, 'SIGTERM', {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      spawn: (command, args, options) => {
        calls.push({ command, args, options })
        return killer as unknown as ChildProcess
      },
    })
    expect(calls).toEqual([{ command: 'C:\\Windows\\System32\\taskkill.exe', args: ['/pid', '321', '/T', '/F'], options: { shell: false, stdio: 'ignore', windowsHide: true } }])
    expect(taskkillPath({})).toBe('C:\\Windows\\System32\\taskkill.exe')

    const direct: string[] = []
    const fallback = { pid: 321, exitCode: null, signalCode: null, kill: (signal: string) => direct.push(signal) } as unknown as ChildProcess
    killProcessTree(fallback, 'SIGTERM', { platform: 'win32', spawn: () => { throw new Error('sem taskkill') } })
    expect(direct).toEqual(['SIGTERM'])

    const groups: [number, string][] = []
    killProcessTree(child, 'SIGKILL', { platform: 'linux', kill: (pid, signal) => groups.push([pid, signal]) })
    expect(groups).toEqual([[-321, 'SIGKILL']])
    const exited = { pid: 1, exitCode: 0, signalCode: null, kill: () => { throw new Error('não deveria') } } as unknown as ChildProcess
    expect(() => killProcessTree(exited, 'SIGTERM', { platform: 'linux', kill: () => { throw new Error('não deveria') } })).not.toThrow()
  })
})

describe('Windows — client:setup em PowerShell', () => {
  const options = (path: string): ReturnType<typeof parseClientSetupArgs> =>
    parseClientSetupArgs(['--worker', 'maquina-b', '--workspace', `meu-projeto=${path}`, '--gateway', 'https://agentes.exemplo.com', '--exec', 'npm,git', '--platform', 'windows', '--with-agent-key'])

  it('valida caminhos com as regras do Windows', () => {
    expect([...options('C:\\Users\\ana\\projetos\\meu projeto').workspaces]).toEqual([['meu-projeto', 'C:\\Users\\ana\\projetos\\meu projeto']])
    expect([...options('\\\\servidor\\compartilhado\\app').workspaces][0]?.[1]).toBe('\\\\servidor\\compartilhado\\app')
    expect(options('D:/codigo/app').platform).toBe('windows')
    for (const path of ['relativo', '\\sem-unidade', 'D:sem-barra', '/home/ana/app']) {
      expect(() => options(path)).toThrow(/absoluto/u)
    }
    expect(() => parseClientSetupArgs(['--worker', 'b', '--workspace', 'p=/x', '--platform', 'mac'])).toThrow(/--platform/u)
    expect(parseClientSetupArgs(['--worker', 'b', '--workspace', 'p=/x']).platform).toBe('posix')
  })

  it('gera PowerShell com ACL por SID, UTF-8 sem BOM e here-strings literais', () => {
    const token = 'eyJ0b2tlbiI6Im1hcXVpbmEtYiJ9.assinatura_falsa'
    const script = buildClientSetupScript(options('C:\\Users\\ana\\app'), { workspaceToken: token, agentKey: 'chave-falsa' })
    expect(script).toContain("Join-Path $env:APPDATA 'azigate'")
    expect(script).toContain('[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value')
    expect(script).toContain('icacls $dir /inheritance:r /grant:r "*${sid}:(OI)(CI)F"')
    expect(script).toContain('[System.IO.File]::WriteAllText($path, $content)')
    expect(script).toContain("if ($LASTEXITCODE -ne 0)")
    expect(script).not.toMatch(/chmod|umask|cat >/u)
    expect(script.split(token)).toHaveLength(2)
    expect(script).toContain("Write-AzigateFile 'agent.key' @'\nchave-falsa\n'@")
    const json = /Write-AzigateFile 'workspace\.json' @'\n([\s\S]*?)\n'@/u.exec(script)?.[1] ?? ''
    expect(JSON.parse(json)).toMatchObject({ workspaces: { 'meu-projeto': { path: 'C:\\Users\\ana\\app' } }, exec: { enabled: true, allowedCommands: ['npm', 'git'] } })
    expect(buildClientSetupScript(options('C:\\x'), { workspaceToken: token })).not.toContain('agent.key')
  })

  it('recusa conteúdo que fecharia a here-string', () => {
    expect(() => buildClientSetupScript(options('C:\\x'), { workspaceToken: "abc\n'@\nRemove-Item" })).toThrow(/inesperado/u)
  })
})

describe('Windows — extensão inicia o Workspace Server sem cmd.exe', () => {
  const env = { PATH: 'C:\\Windows\\System32;C:\\Users\\ana\\AppData\\Roaming\\npm;C:\\Program Files\\nodejs' }
  const npmPrefix = 'C:\\Users\\ana\\AppData\\Roaming\\npm'
  const shimFiles = [`${npmPrefix}\\azigate-workspace.cmd`, `${npmPrefix}\\node_modules\\azigate-client\\bin\\azigate-workspace.mjs`, 'C:\\Program Files\\nodejs\\node.exe']

  it('troca o atalho .cmd do npm por node.exe + script do azigate-client', () => {
    expect(resolveServerLaunch(undefined, { platform: 'win32', env, exists: existsIn(shimFiles) })).toEqual({
      file: 'C:\\Program Files\\nodejs\\node.exe',
      args: [`${npmPrefix}\\node_modules\\azigate-client\\bin\\azigate-workspace.mjs`],
    })
    expect(resolveServerLaunch(`${npmPrefix}\\azigate-workspace.cmd`, { platform: 'win32', env, exists: existsIn(shimFiles) }).file).toBe(
      'C:\\Program Files\\nodejs\\node.exe',
    )
  })

  it('aceita .exe e .mjs, recusa outros atalhos e informa ausência', () => {
    expect(resolveServerLaunch('C:\\azigate\\azigate-workspace.exe', { platform: 'win32', env, exists: () => false })).toEqual({ file: 'C:\\azigate\\azigate-workspace.exe', args: [] })
    expect(resolveServerLaunch('D:\\azigate\\server.mjs', { platform: 'win32', env, exists: existsIn(['C:\\Program Files\\nodejs\\node.exe']) })).toEqual({
      file: 'C:\\Program Files\\nodejs\\node.exe',
      args: ['D:\\azigate\\server.mjs'],
    })
    expect(() => resolveServerLaunch('C:\\outro\\ferramenta.cmd', { platform: 'win32', env, exists: () => true })).toThrow(/não é o atalho do azigate-client/u)
    expect(() => resolveServerLaunch('C:\\outro\\ferramenta.bat', { platform: 'win32', env, exists: () => true })).toThrow(/\.exe, o atalho \.cmd/u)
    expect(() => resolveServerLaunch(undefined, { platform: 'win32', env, exists: () => false })).toThrow(/não encontrado/u)
    expect(() => resolveServerLaunch('D:\\x.mjs', { platform: 'win32', env: { PATH: '' }, exists: () => false })).toThrow(/node\.exe/u)
    expect(resolveServerLaunch(undefined, { platform: 'linux' })).toEqual({ file: 'azigate-workspace', args: [] })
    expect(validateServerCommand('C:\\azigate\\x.exe', 'win32')).toBe('C:\\azigate\\x.exe')
    expect(() => validateServerCommand('C:\\azigate\\x.exe', 'linux')).toThrow()
  })

  it('repassa ao servidor as variáveis do Windows e para com taskkill', () => {
    expect(minimalEnv({ SystemRoot: 'C:\\Windows', APPDATA: 'C:\\a', SEGREDO: 'x' }, 'win32')).toEqual({ SystemRoot: 'C:\\Windows', APPDATA: 'C:\\a' })
    expect(minimalEnv({ SystemRoot: 'C:\\Windows', PATH: '/bin' }, 'linux')).toEqual({ PATH: '/bin' })

    const calls: { command: string; args: readonly string[] }[] = []
    const child = Object.assign(new EventEmitter(), { pid: 77, exitCode: null, signalCode: null, stdout: null, stderr: null, kill: () => true })
    const statuses: string[] = []
    const server = new WorkspaceServerProcess(
      { onStatus: (status) => statuses.push(status), onLog: () => undefined },
      (command, args) => {
        calls.push({ command, args })
        return (calls.length === 1 ? child : new EventEmitter()) as unknown as ChildProcess
      },
      { ...env, SystemRoot: 'C:\\Windows' },
      { platform: 'win32', exists: existsIn(shimFiles) },
    )
    server.start(undefined)
    child.emit('spawn')
    server.stop()
    expect(calls).toEqual([
      { command: 'C:\\Program Files\\nodejs\\node.exe', args: [`${npmPrefix}\\node_modules\\azigate-client\\bin\\azigate-workspace.mjs`] },
      { command: 'C:\\Windows\\System32\\taskkill.exe', args: ['/pid', '77', '/T', '/F'] },
    ])
    child.emit('exit', 1, null)
    expect(statuses).toEqual(['starting', 'running', 'stopped'])
  })
})
