// Normalização do JSON Schema dos parâmetros de ferramentas antes do envio ao Codex.
// Servidores MCP costumam declarar enums como `oneOf`/`anyOf` de ramos `{ const,
// description }`; a Responses API recusa ou degrada essa forma. Ela vira `enum`, e as
// descrições dos ramos passam para a descrição do campo, sem perder informação.

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const CONST_BRANCH_KEYS = new Set(['const', 'description', 'title', 'type'])
const MAX_DEPTH = 64

function isConstBranch(value: unknown): value is Record<string, unknown> & { const: unknown } {
  return isRecord(value) && 'const' in value && Object.keys(value).every((key) => CONST_BRANCH_KEYS.has(key))
}

function constUnionToEnum(node: Record<string, unknown>, key: 'oneOf' | 'anyOf'): Record<string, unknown> | undefined {
  const branches = node[key]
  if (!Array.isArray(branches) || branches.length === 0 || !branches.every(isConstBranch)) return undefined
  const values = branches.map((branch) => branch.const)
  const types = new Set(values.map((value) => (value === null ? 'null' : typeof value)))
  if (types.size !== 1 || !['string', 'number', 'boolean'].includes([...types][0] ?? '')) return undefined

  const branchNotes = branches
    .map((branch) => {
      const note = typeof branch.description === 'string' ? branch.description : typeof branch.title === 'string' ? branch.title : ''
      return note.length > 0 ? `- ${String(branch.const)}: ${note}` : ''
    })
    .filter((line) => line.length > 0)
  const baseDescription = typeof node.description === 'string' ? node.description : ''
  const description = [baseDescription, ...branchNotes].filter((line) => line.length > 0).join('\n')

  const rest = { ...node }
  delete rest[key]
  const valueType = [...types][0]
  return {
    ...rest,
    ...(rest.type === undefined && valueType !== undefined ? { type: valueType } : {}),
    enum: values,
    ...(description.length > 0 ? { description } : {}),
  }
}

function normalizeNode(value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) return value
  if (Array.isArray(value)) return value.map((item) => normalizeNode(item, depth + 1))
  if (!isRecord(value)) return value

  let node: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    // `const`, `enum` e `default` são dados, não schema: ficam intactos.
    node[key] = key === 'const' || key === 'enum' || key === 'default' || key === 'examples'
      ? child
      : normalizeNode(child, depth + 1)
  }
  for (const key of ['oneOf', 'anyOf'] as const) {
    const collapsed = constUnionToEnum(node, key)
    if (collapsed) node = collapsed
  }
  return node
}

export function normalizeToolSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const normalized = normalizeNode(schema, 0)
  return isRecord(normalized) ? normalized : schema
}
