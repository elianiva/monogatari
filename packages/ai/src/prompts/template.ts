import { Schema } from 'effect'

/**
 * A small renderer for the Go text/template actions in the prompt files. It
 * supports exactly the actions the prompts use: `{{.Field}}`, `{{if}}` and
 * `{{else}}`, `{{range}}` with `{{else}}`, the `eq`, `or`, `not`, `len` and `gt`
 * functions, and `{{end}}`.
 */

export class TemplateError extends Schema.TaggedError<
  TemplateError,
  { readonly brand: unique symbol }
>()('TemplateError', {
  message: Schema.String,
}) {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object'

/** Parses JSON text into an unknown value, which the caller decodes with a schema. */
export const parseUnknown = (text: string): unknown => JSON.parse(text)

export type TemplateData = Readonly<Record<string, unknown>>

type Node =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'action'; readonly action: Action }
  | { readonly kind: 'raw'; readonly text: string }
  | {
      readonly kind: 'if'
      readonly cond: Action
      readonly body: Array<Node>
      readonly otherwise: Array<Node>
    }
  | {
      readonly kind: 'range'
      readonly action: RangeAction
      readonly body: Array<Node>
      readonly otherwise: Array<Node>
    }

type Action =
  | { readonly kind: 'field'; readonly names: ReadonlyArray<string> }
  | { readonly kind: 'var'; readonly name: string }
  | {
      readonly kind: 'call'
      readonly fn: 'eq' | 'or' | 'not' | 'len' | 'gt'
      readonly args: ReadonlyArray<Action>
    }

type RangeAction = {
  readonly kind: 'range'
  readonly vars: ReadonlyArray<string>
  readonly subject: Action
}

const field = (name: string): Action => ({
  kind: 'field',
  names: name.split('.').filter((part) => part !== ''),
})

const isError = (value: unknown): value is TemplateError => value instanceof TemplateError
/** An argument of a function call: a literal, or a parenthesized call such as (eq .K "N5"). */
const parseArg = (arg: string, what: string): Action | TemplateError => {
  if (arg.startsWith('(') && arg.endsWith(')')) return parseExpr(arg.slice(1, -1), what)
  return lit(arg)
}

const lit = (name: string): Action | TemplateError =>
  name.startsWith('.') ||
  name.startsWith('$') ||
  name === 'true' ||
  name === 'false' ||
  /^-?\d+$/.test(name) ||
  /^[A-Za-z_]\w*$/.test(name) ||
  /^"[^"]*"$/.test(name)
    ? { kind: 'var', name }
    : new TemplateError({ message: `unsupported template argument ${JSON.stringify(name)}` })

/** Splits an action into words, keeping parenthesized groups together. */
const splitWords = (expr: string): Array<string> => {
  const out: Array<string> = []
  let cur = ''
  let depth = 0
  for (const ch of expr) {
    if (ch === '(') depth++
    if (ch === ')') depth = Math.max(0, depth - 1)
    if (/\s/.test(ch) && depth === 0) {
      if (cur !== '') out.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur !== '') out.push(cur)
  return out
}

const parseExpr = (expr: string, what: string): Action | TemplateError => {
  const parts = splitWords(expr.trim())
  const [head, ...rest] = parts
  if (head === undefined || head === '') {
    return new TemplateError({ message: `${what}: empty action` })
  }
  if (head === 'eq' || head === 'or' || head === 'not' || head === 'len' || head === 'gt') {
    const fn = head
    const args: Array<Action> = []
    for (const arg of rest) {
      const parsed = parseArg(arg, what)
      if (isError(parsed)) return parsed
      args.push(parsed)
    }
    return { kind: 'call', fn, args }
  }
  if (rest.length > 0) {
    return new TemplateError({ message: `${what}: unsupported action {{${expr}}}` })
  }
  if (head.startsWith('.')) return field(head.slice(1))
  if (head === 'true' || head === 'false') return { kind: 'var', name: head }
  if (/^-?\d+$/.test(head)) return { kind: 'var', name: head }
  return { kind: 'var', name: head }
}

type Token =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tag'; readonly inner: string }

const tokenize = (source: string, name: string): ReadonlyArray<Token> | TemplateError => {
  const tokens: Array<Token> = []
  let rest = source
  while (rest.length > 0) {
    const open = rest.indexOf('{{')
    if (open < 0) {
      tokens.push({ kind: 'text', text: rest })
      break
    }
    if (open > 0) tokens.push({ kind: 'text', text: rest.slice(0, open) })
    const close = rest.indexOf('}}', open + 2)
    if (close < 0) return new TemplateError({ message: `${name}: unclosed action` })
    tokens.push({ kind: 'tag', inner: rest.slice(open + 2, close).trim() })
    rest = rest.slice(close + 2)
  }
  return tokens
}

const parseRange = (inner: string, name: string): RangeAction | TemplateError => {
  // range $i, $o := .Orders | range .Lines | range $i, $o := .Items
  const rest = inner.slice('range'.length).trim()
  const assign = rest.indexOf(':=')
  if (assign < 0) {
    const subject = parseExpr(rest, name)
    if (isError(subject)) return subject
    return { kind: 'range', vars: [], subject }
  }
  const vars = rest
    .slice(0, assign)
    .split(',')
    .map((v) => v.trim())
  const subject = parseExpr(rest.slice(assign + 2), name)
  if (isError(subject)) return subject
  if (vars.some((v) => !v.startsWith('$'))) {
    return new TemplateError({ message: `${name}: bad range variables in {{${inner}}}` })
  }
  return { kind: 'range', vars, subject }
}

const parseBlock = (
  tokens: ReadonlyArray<Token>,
  start: number,
  stopAtElse: boolean,
  name: string,
):
  | { readonly nodes: Array<Node>; readonly next: number; readonly stop: 'end' | 'else' | 'eof' }
  | TemplateError => {
  const nodes: Array<Node> = []
  let i = start
  while (i < tokens.length) {
    const token = tokens[i]
    if (token === undefined) break
    if (token.kind === 'text') {
      nodes.push({ kind: 'text', text: token.text })
      i++
      continue
    }
    const inner = token.inner
    if (inner === 'end') return { nodes, next: i + 1, stop: 'end' }
    if (inner === 'else') {
      if (stopAtElse) return { nodes, next: i + 1, stop: 'else' }
      return new TemplateError({ message: `${name}: unexpected {{else}}` })
    }
    if (inner.startsWith('if ')) {
      const cond = parseExpr(inner.slice(3), name)
      if (isError(cond)) return cond
      const then = parseBlock(tokens, i + 1, true, name)
      if (isError(then)) return then
      let otherwise: Array<Node> = []
      let next = then.next
      if (then.stop === 'else') {
        const alt = parseBlock(tokens, then.next, false, name)
        if (isError(alt)) return alt
        otherwise = alt.nodes
        next = alt.next
      } else if (then.stop !== 'end') {
        return new TemplateError({ message: `${name}: unclosed {{if}}` })
      }
      nodes.push({ kind: 'if', cond, body: then.nodes, otherwise })
      i = next
      continue
    }
    if (inner.startsWith('range ')) {
      const action = parseRange(inner, name)
      if (action instanceof TemplateError) return action
      const body = parseBlock(tokens, i + 1, true, name)
      if (isError(body)) return body
      let otherwise: Array<Node> = []
      let next = body.next
      if (body.stop === 'else') {
        const alt = parseBlock(tokens, body.next, false, name)
        if (isError(alt)) return alt
        otherwise = alt.nodes
        next = alt.next
      } else if (body.stop !== 'end') {
        return new TemplateError({ message: `${name}: unclosed {{range}}` })
      }
      nodes.push({ kind: 'range', action, body: body.nodes, otherwise })
      i = next
      continue
    }
    const action = parseExpr(inner, name)
    if (isError(action)) {
      // Anything that is not a template action is literal text, as Go's template would refuse it.
      nodes.push({ kind: 'raw', text: `{{${inner}}}` })
      i++
      continue
    }
    nodes.push({ kind: 'action', action })
    i++
  }
  if (stopAtElse) return new TemplateError({ message: `${name}: unclosed block` })
  return { nodes, next: i, stop: 'eof' }
}

const parse = (source: string, name: string): ReadonlyArray<Node> | TemplateError => {
  const tokens = tokenize(source, name)
  if (isError(tokens)) return tokens
  const block = parseBlock(tokens, 0, false, name)
  if (isError(block)) return block
  if (block.stop !== 'eof')
    return new TemplateError({ message: `${name}: unexpected {{${block.stop}}}` })
  return block.nodes
}

const lookup = (data: unknown, name: string): unknown => {
  if (name === 'true') return true
  if (name === 'false') return false
  if (/^"[^"]*"$/.test(name)) return name.slice(1, -1)
  if (/^-?\d+$/.test(name)) return Number(name)
  return isRecord(data) && Object.prototype.hasOwnProperty.call(data, name) ? data[name] : undefined
}

const truthy = (value: unknown): boolean => {
  if (value === undefined || value === null || value === false) return false
  if (value === '') return false
  if (typeof value === 'number') return value !== 0
  if (Array.isArray(value)) return value.length > 0
  return true
}

const show = (value: unknown): string => {
  if (value === undefined || value === null) return '<no value>'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(show).join(' ')}]`
  return JSON.stringify(value) ?? ''
}

type Scope = {
  /** The dot: the template data, or the current item inside a range, which may be a string. */
  readonly data: unknown
  readonly vars: Readonly<Record<string, unknown>>
}

const resolve = (scope: Scope, action: Action): unknown => {
  if (action.kind === 'var' && action.name.startsWith('.'))
    return resolve(scope, field(action.name.slice(1)))
  switch (action.kind) {
    case 'var': {
      if (action.name === '$') return scope.vars.$ ?? scope.data
      if (Object.prototype.hasOwnProperty.call(scope.vars, action.name))
        return scope.vars[action.name]
      if (action.name.startsWith('$')) return undefined
      return lookup(scope.data, action.name)
    }
    case 'field': {
      let value: unknown = scope.data
      for (const part of action.names) {
        if (value === undefined || value === null || typeof value !== 'object') return undefined
        const record: Record<string, unknown> = { ...value }
        value = record[part] ?? record[part.charAt(0).toLowerCase() + part.slice(1)]
      }
      return value
    }
    case 'call':
      return call(scope, action.fn, action.args)
  }
}

const call = (
  scope: Scope,
  fn: 'eq' | 'or' | 'not' | 'len' | 'gt',
  args: ReadonlyArray<Action>,
): unknown => {
  const values = args.map((a) => resolve(scope, a))
  switch (fn) {
    case 'eq':
      return values.length >= 2 && values.every((v) => v === values[0])
    case 'or':
      return values.some(truthy)
    case 'not':
      return !truthy(values[0])
    case 'len': {
      const v = values[0]
      return Array.isArray(v) || typeof v === 'string' ? v.length : 0
    }
    case 'gt': {
      const [a, b] = values
      return typeof a === 'number' && typeof b === 'number' && a > b
    }
  }
}

const renderNodes = (nodes: ReadonlyArray<Node>, scope: Scope): string => {
  let out = ''
  for (const node of nodes) {
    switch (node.kind) {
      case 'text':
        out += node.text
        break
      case 'action':
        out += show(resolve(scope, node.action))
        break
      case 'raw':
        out += node.text
        break
      case 'if':
        out += renderNodes(truthy(resolve(scope, node.cond)) ? node.body : node.otherwise, scope)
        break
      case 'range': {
        const items = resolve(scope, node.action.subject)
        if (!Array.isArray(items) || items.length === 0) {
          out += renderNodes(node.otherwise, scope)
          break
        }
        items.forEach((item, index) => {
          const vars: Record<string, unknown> = { ...scope.vars }
          if (node.action.vars.length === 1) {
            vars[node.action.vars[0] ?? ''] = item
          } else if (node.action.vars.length === 2) {
            vars[node.action.vars[0] ?? ''] = index
            vars[node.action.vars[1] ?? ''] = item
          }
          // Inside a range the dot is the item, while $ still reaches the outer data.
          const itemScope: Scope = {
            data: item,
            vars: { ...vars, $: scope.data },
          }
          out += renderNodes(node.body, itemScope)
        })
        break
      }
    }
  }
  return out
}

/** Renders a prompt template. The failure is a value so callers in Effects can fail with it. */
export const renderTemplate = (
  source: string,
  data: TemplateData,
  name: string,
): string | TemplateError => {
  const nodes = parse(source, name)
  if (isError(nodes)) return nodes
  return renderNodes(nodes, { data, vars: {} })
}
