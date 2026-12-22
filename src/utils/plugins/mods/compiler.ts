import { createHash } from 'crypto'
import { readFile, realpath } from 'fs/promises'
import { dirname, extname, relative, resolve, sep } from 'path'
import ts from 'typescript'
import { isWithinDirectory } from '../pluginFiles.js'
import { modEventPatternError } from './contracts.js'
import { MOD_EXTENSIONS, resolveModFile, resolveNamedFile } from './modFiles.js'

const MAX_FILE_BYTES = 1024 * 1024
const MAX_TOTAL_BYTES = 16 * 1024 * 1024
const MAX_FILES = 1000

export type CompiledMod = {
  entry: string
  files: Record<string, { code: string; imports: Record<string, string> }>
  events: string[]
  calls: string[]
  /** The variable names its `$.env.get` / `$.env.set` calls spell. */
  env?: { reads: string[]; writes: string[] }
  /** The named values its `$.state` calls (and the library's `read` and
   * `update`) refer to by literal, each `{ plugin, key }`. */
  state?: { reads: StateName[]; writes: StateName[] }
  /** Its `Client` modules: the path under the plugin's folder a drawing
   * names, and the compiled file that path runs (in `files`). */
  clients?: Record<string, string>
  digest: string
}
type StateName = { plugin: string; key: string }
/** A file one of the module's files names, and which one that was: what the
 * compile cache checks still holds. */
export type ModLink = { kind: 'import' | 'client'; from: string; to: string }
type Compiled = {
  ast: ts.SourceFile
  imports: Record<string, string>
  /** The names the file assigns to after they are declared. */
  assigned: ts.Identifier[]
}

/** The values the claude-code library exports: the `$.state` helpers.
 * `read` and `update` take a hook's `$` as their first argument. */
const LIBRARY_VALUES = new Set(['atom', 'derive', 'memberOf', 'read', 'update'])
const STATE_TAKERS = new Set(['read', 'update'])

const sortedNames = (names: Map<string, StateName>): StateName[] =>
  [...names.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, name]) => name)

const COMPILER_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  jsx: ts.JsxEmit.React,
  jsxFactory: 'h',
  jsxFragmentFactory: 'Fragment',
  strict: true,
}

function transpile(path: string, source: string, module: ts.ModuleKind): string {
  const compiled = ts.transpileModule(source, {
    // TypeScript emits a .mjs or .mts file as an ES module whatever `module`
    // says, which the worker cannot load; a mod is an ES module whatever its
    // suffix, so such a file compiles as its .js or .ts twin.
    fileName: path.replace(/\.[mc]([jt])s$/i, '.$1s'),
    reportDiagnostics: true,
    compilerOptions: { ...COMPILER_OPTIONS, module },
  })
  const errors = compiled.diagnostics?.filter(d => d.category === ts.DiagnosticCategory.Error)
  if (errors?.length)
    throw new Error(`${path}: ${errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n')}`)
  return compiled.outputText
}

/** Every node below `root`, without recursive JavaScript calls: vendored code
 * can nest deeper than the stack. */
function* nodesOf(root: ts.Node): Generator<ts.Node> {
  const pending: ts.Node[] = [root]
  while (pending.length) {
    const node = pending.pop()!
    yield node
    const children: ts.Node[] = []
    ts.forEachChild(node, child => void children.push(child))
    for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]!)
  }
}

/** The names a node assigns to: `x = 1`, `x++`, `[x] = y`, `for (x of y)`. */
function assignedNames(node: ts.Node): ts.Identifier[] {
  const namesIn = (target: ts.Node): ts.Identifier[] => {
    if (ts.isIdentifier(target)) return [target]
    if (ts.isPropertyAccessExpression(target)) return ts.isIdentifier(target.name) ? [target.name] : []
    if (ts.isParenthesizedExpression(target) || ts.isSpreadElement(target) || ts.isSpreadAssignment(target)) return namesIn(target.expression)
    if (ts.isArrayLiteralExpression(target)) return target.elements.flatMap(namesIn)
    if (ts.isObjectLiteralExpression(target)) return target.properties.flatMap(namesIn)
    if (ts.isShorthandPropertyAssignment(target)) return [target.name]
    if (ts.isPropertyAssignment(target)) return namesIn(target.initializer)
    return ts.isBinaryExpression(target) ? namesIn(target.left) : []
  }
  if (ts.isBinaryExpression(node)) {
    const { kind } = node.operatorToken
    return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment ? namesIn(node.left) : []
  }
  if (ts.isPostfixUnaryExpression(node)) return namesIn(node.operand)
  if (ts.isPrefixUnaryExpression(node))
    return node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken ? namesIn(node.operand) : []
  return (ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer) ? namesIn(node.initializer) : []
}

/** `Client`, by its own name or off what `$.ui.resolve(e)` gave (`elements.Client`). */
function isClient(node: ts.Expression | undefined): boolean {
  if (!node) return false
  if (ts.isIdentifier(node)) return node.text === 'Client'
  if (ts.isPropertyAccessExpression(node)) return node.name.text === 'Client'
  return ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'Client'
}

/** Parse and compile plugin-owned modules without evaluating any plugin code.
 * `links` receives every file the sources name. */
export async function compileMod(root: string, entry: string, links: ModLink[] = []): Promise<CompiledMod> {
  const canonicalRoot = await realpath(root)
  const files: CompiledMod['files'] = Object.create(null)
  const scanned = new Map<string, Compiled>()
  const clients: Record<string, string> = Object.create(null)
  const hash = createHash('sha256')
  let totalBytes = 0

  const load = async (path: string): Promise<string> => {
    const canonical = await realpath(path)
    if (!isWithinDirectory(canonicalRoot, canonical)) throw new Error(`Mod import escapes plugin directory: ${path}`)
    if (!MOD_EXTENSIONS.includes(extname(canonical))) throw new Error(`Unsupported mod file extension: ${path}`)
    if (files[canonical]) return canonical
    if (Object.keys(files).length >= MAX_FILES) throw new Error(`Mod exceeds ${MAX_FILES} source files`)
    const source = await readFile(canonical, 'utf8')
    const bytes = Buffer.byteLength(source)
    if (bytes > MAX_FILE_BYTES) throw new Error(`${canonical} is over ${MAX_FILE_BYTES} bytes`)
    totalBytes += bytes
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error(`Mod exceeds ${MAX_TOTAL_BYTES} bytes of source`)
    hash.update(canonical).update('\0').update(source)
    const imports: Record<string, string> = Object.create(null)
    files[canonical] = { code: '', imports }

    // What the module is once compiled: types, casts and type-only imports
    // are gone, as they are for the engine that runs it.
    const emitted = transpile(canonical, source, ts.ModuleKind.ESNext)
    const ast = ts.createSourceFile(canonical.replace(/\.[^.]+$/, '$&.js'), emitted, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    const assigned: ts.Identifier[] = []
    scanned.set(canonical, { ast, imports, assigned })
    const fail = failer(canonical, ast)

    const specifiers = new Set<string>()
    const literals: Array<{ start: number; end: number; specifier: string; node: ts.Node }> = []
    for (const node of nodesOf(ast)) {
      assigned.push(...assignedNames(node))
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        const specifier = (node.moduleSpecifier as ts.StringLiteral).text
        if (specifier === 'claude-code') {
          const clause = ts.isImportDeclaration(node) ? node.importClause : undefined
          if (clause?.name) fail(node, 'claude-code has no default export; import its values by name')
          if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings))
            for (const item of clause.namedBindings.elements) {
              const name = (item.propertyName ?? item.name).text
              if (!LIBRARY_VALUES.has(name))
                fail(item, `claude-code has no value ${name}; its values are atom, derive, memberOf, read and update`)
            }
        } else if (!specifier.startsWith('./') && !specifier.startsWith('../'))
          fail(node, `cannot import "${specifier}": a hooks module imports its own files by relative path and "claude-code", nothing else`)
        specifiers.add(specifier)
      } else if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword)
          fail(node, 'a dynamic import() is not supported; import the file with a static relative import')
        // A Client's module: h(Client, { module: "./spinner.tsx" }), which a tag
        // compiles to, or Client({ module: "./spinner.tsx" }).
        const isTag = ts.isIdentifier(node.expression) && node.expression.text === 'h' && isClient(node.arguments[0])
        const props = isTag ? node.arguments[1] : isClient(node.expression) ? node.arguments[0] : undefined
        if (props && ts.isObjectLiteralExpression(props))
          for (const property of props.properties)
            if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
                property.name.text === 'module') {
              const value = property.initializer
              if (!ts.isStringLiteralLike(value))
                fail(node, `a Client's module is a string literal path relative to this file, like module="./spinner.tsx"`)
              const text = (value as ts.StringLiteral).text
              if (!text.startsWith('./') && !text.startsWith('../')) fail(node, `a Client's module is a path relative to this file: ${text}`)
              literals.push({ start: value.getStart(ast), end: value.end, specifier: text, node })
            }
      }
    }
    for (const specifier of specifiers) {
      if (specifier === 'claude-code') {
        imports[specifier] = 'claude-code'
        continue
      }
      const named = resolve(dirname(canonical), specifier)
      const target = await resolveModFile(named)
      if (!target) throw new Error(`Mod import not found: ${named}`)
      links.push({ kind: 'import', from: named, to: target })
      imports[specifier] = await load(target)
    }
    // A Client's path is rewritten to the one under the plugin's folder.
    let code = emitted
    for (const literal of literals.sort((a, b) => b.start - a.start)) {
      const named = resolve(dirname(canonical), literal.specifier)
      const real = await resolveNamedFile(named) ?? fail(literal.node, `a Client's module names no file: ${literal.specifier}`)
      if (!isWithinDirectory(canonicalRoot, real)) fail(literal.node, `a Client's module is outside the plugin: ${literal.specifier}`)
      links.push({ kind: 'client', from: named, to: real })
      const path = relative(canonicalRoot, real).split(sep).join('/')
      clients[path] = await load(real)
      code = code.slice(0, literal.start) + JSON.stringify(path) + code.slice(literal.end)
    }
    files[canonical]!.code = transpile(canonical.replace(/\.[^.]+$/, '.js'), code, ts.ModuleKind.CommonJS)
    return canonical
  }

  const canonicalEntry = await load(entry)
  const uses = scanUses(canonicalEntry, scanned)
  return {
    entry: canonicalEntry,
    files,
    events: [...uses.events],
    calls: [...uses.calls],
    ...(uses.envReads.size || uses.envWrites.size ? { env: { reads: [...uses.envReads].sort(), writes: [...uses.envWrites].sort() } } : {}),
    ...(uses.stateReads.size || uses.stateWrites.size
      ? { state: { reads: sortedNames(uses.stateReads), writes: sortedNames(uses.stateWrites) } }
      : {}),
    ...(Object.keys(clients).length ? { clients: { ...clients } } : {}),
    digest: hash.digest('hex'),
  }
}

const failer = (path: string, ast: ts.SourceFile) => (node: ts.Node, reason: string): never => {
  const start = node.getStart(ast)
  const { line } = ast.getLineAndCharacterOfPosition(start)
  const text = (ast.text.split('\n', line + 1)[line] ?? '').trim().slice(0, 100)
  throw new Error(`${path}, compiled line ${line + 1} \`${text}\`: ${reason}`)
}

type HelperFunction = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction

const isImportedName = (file: ts.SourceFile, name: string): boolean =>
  file.statements.some(statement => {
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined
    return bindings && ts.isNamedImports(bindings) && bindings.elements.some(item => item.name.text === name)
  })

/**
 * What a mod hooks and calls, read from its compiled source: the `$` a hook is
 * handed is followed by binding, under whatever name, into the top-level
 * functions of any of the plugin's files it is passed to. Vendored code with a
 * `$` of its own is not the engine's, and is left alone.
 */
function scanUses(entry: string, scanned: ReadonlyMap<string, Compiled>) {
  const uses = {
    events: new Set<string>(), calls: new Set<string>(),
    envReads: new Set<string>(), envWrites: new Set<string>(),
    stateReads: new Map<string, StateName>(), stateWrites: new Map<string, StateName>(),
  }
  const byName = new Map([...scanned].map(([path, file]) => [file.ast.fileName, { path, ...file }]))
  const nameOf = new Map([...scanned].map(([path, { ast }]) => [path, ast.fileName]))
  const host: ts.CompilerHost = {
    getSourceFile: name => byName.get(name)?.ast,
    getDefaultLibFileName: () => '',
    writeFile() {},
    getCurrentDirectory: () => dirname(entry),
    getDirectories: () => [],
    fileExists: name => byName.has(name),
    readFile: () => undefined,
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    resolveModuleNameLiterals: (literals, from) =>
      literals.map(({ text }) => {
        const target = nameOf.get(byName.get(from)?.imports[text] ?? '')
        return { resolvedModule: target ? { resolvedFileName: target, extension: ts.Extension.Js } : undefined }
      }),
  }
  const checker = ts.createProgram([...byName.keys()], { noLib: true, allowJs: true, target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext }, host).getTypeChecker()
  const failIn = (node: ts.Node, reason: string): never => {
    const file = byName.get(node.getSourceFile().fileName)!
    return failer(file.path, file.ast)(node, reason)
  }
  const symbolOf = (node: ts.Node): ts.Symbol | undefined => {
    const symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node)
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
  }

  // Each identifier's uses, by the binding it names, across the files.
  const references = new Map<ts.Symbol, ts.Identifier[]>()
  const library = new Map<ts.Symbol, string>()
  for (const { ast } of byName.values()) {
    for (const statement of ast.statements)
      if (ts.isImportDeclaration(statement) && (statement.moduleSpecifier as ts.StringLiteral).text === 'claude-code') {
        const bindings = statement.importClause?.namedBindings
        if (bindings && ts.isNamespaceImport(bindings)) library.set(checker.getSymbolAtLocation(bindings.name)!, '*')
        else if (bindings)
          for (const item of bindings.elements) library.set(checker.getSymbolAtLocation(item.name)!, (item.propertyName ?? item.name).text)
      }
  }
  const nodesIn = (scope: ts.Node) => {
    // Only the functions `$` or `on` reaches are read, not whole vendored files.
    for (const node of nodesOf(scope)) {
      if (!ts.isIdentifier(node) || (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) continue
      const symbol = symbolOf(node)
      if (!symbol) continue
      const list = references.get(symbol) ?? []
      if (!list.length) references.set(symbol, list)
      if (!list.includes(node)) list.push(node)
    }
  }
  /** The local library value an expression names: `read`, or `cc.read`. */
  const libraryValue = (node: ts.Expression): string | undefined => {
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node)
      const value = symbol && library.get(symbol)
      return value === '*' ? undefined : value
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const symbol = checker.getSymbolAtLocation(node.expression)
      return symbol && library.get(symbol) === '*' ? node.name.text : undefined
    }
    return undefined
  }
  const unwrap = (node: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(node)) node = node.expression
    return node
  }
  /** The function an expression is, or a top-level one it names, in any file. */
  const functionOf = (expression: ts.Expression): HelperFunction | undefined => {
    const node = unwrap(expression)
    if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return node
    if (!ts.isIdentifier(node)) return undefined
    const declaration = symbolOf(node)?.valueDeclaration
    if (!declaration) return undefined
    // The name a function expression calls itself by is always that function.
    if (ts.isFunctionExpression(declaration)) return declaration
    if (ts.isFunctionDeclaration(declaration)) return declaration.body && ts.isSourceFile(declaration.parent) ? declaration : undefined
    if (ts.isVariableDeclaration(declaration) && declaration.initializer && declaration.parent.flags & ts.NodeFlags.Const &&
        ts.isSourceFile(declaration.parent.parent.parent)) {
      const value = unwrap(declaration.initializer)
      if (ts.isFunctionExpression(value) || ts.isArrowFunction(value)) return value
    }
    return undefined
  }
  const constantOf = (node: ts.Expression): ts.Expression | undefined => {
    if (!ts.isIdentifier(node)) return undefined
    const declaration = symbolOf(node)?.valueDeclaration
    return declaration && ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const ? declaration.initializer : undefined
  }
  const stateNames = (expression: ts.Expression, depth = 0): StateName[] => {
    if (depth > 16) return []
    const node = unwrap(expression)
    if (ts.isObjectLiteralExpression(node)) {
      const text = (name: string) => {
        for (const property of node.properties)
          if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === name)
            return ts.isStringLiteralLike(property.initializer) ? property.initializer.text : undefined
        return undefined
      }
      const plugin = text('plugin'), key = text('key')
      return plugin && key ? [{ plugin, key }] : []
    }
    const constant = constantOf(node)
    if (constant) return stateNames(constant, depth + 1)
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'ref') return stateNames(node.expression, depth + 1)
    if (ts.isCallExpression(node)) {
      const helper = libraryValue(node.expression), [first] = node.arguments
      if ((helper === 'atom' || helper === 'memberOf') && first) return stateNames(first, depth + 1)
      if (helper === 'derive' && first && ts.isArrayLiteralExpression(unwrap(first)))
        return (unwrap(first) as ts.ArrayLiteralExpression).elements.flatMap(item => stateNames(item, depth + 1))
    }
    return []
  }
  const noteState = (into: Map<string, StateName>, source: ts.Expression | undefined) => {
    if (source) for (const name of stateNames(source)) into.set(JSON.stringify([name.plugin, name.key]), name)
  }

  /** Whether a declared function's name is given another value somewhere: by
   * the time it is called it may not be the one read here. */
  const isReassigned = (fn: HelperFunction): boolean => {
    if (!ts.isFunctionDeclaration(fn) || !fn.name) return false
    const { text } = fn.name, symbol = checker.getSymbolAtLocation(fn.name)
    return [...byName.values()].some(({ ast, assigned }) => {
      const imported = ast !== fn.getSourceFile() && ast.statements.some(ts.isImportDeclaration)
      return assigned.some(name => (name.text === text || (imported && isImportedName(ast, name.text))) && symbolOf(name) === symbol)
    })
  }

  type Holder = { symbol: ts.Symbol; holds: '$' | 'on' }
  const pending: Holder[] = [], seen = new Map<ts.Symbol, '$' | 'on'>()
  const entered = new Set<HelperFunction>()
  const enter = (fn: HelperFunction, index: number, holds: '$' | 'on', at: ts.Node) => {
    const parameter = fn.parameters[index]
    if (!parameter) return
    if (isReassigned(fn)) failIn(at, `the function handed ${holds}, ${(fn as ts.FunctionDeclaration).name!.text}, is assigned to elsewhere`)
    if (parameter.dotDotDotToken || !ts.isIdentifier(parameter.name))
      failIn(at, `${holds} must be a parameter of its own, not destructured or a rest parameter`)
    const symbol = checker.getSymbolAtLocation(parameter.name)!
    if (seen.has(symbol)) return
    seen.set(symbol, holds)
    if (!entered.has(fn)) {
      entered.add(fn)
      nodesIn(fn)
      // `arguments` would read the parameter under another name.
      if (!ts.isArrowFunction(fn))
        for (const node of nodesOf(fn.body!))
          if (ts.isIdentifier(node) && node.text === 'arguments' && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node))
            failIn(node, 'a function handed $ uses its parameter directly, not arguments')
    }
    pending.push({ symbol, holds })
  }

  const register = (() => {
    const file = scanned.get(entry)!
    const module = checker.getSymbolAtLocation(file.ast)
    const exported = module && checker.getExportsOfModule(module).find(item => item.name === 'register')
    if (!exported) throw new Error(`${entry}: no export named register (export function register(on, options) {...})`)
    const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
    const declaration = symbol.valueDeclaration
    if (declaration && ts.isFunctionDeclaration(declaration) && declaration.body) return declaration
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
      const value = unwrap(declaration.initializer)
      if (ts.isFunctionExpression(value) || ts.isArrowFunction(value)) return value
    }
    throw new Error(`${entry}: register is not a function written in the plugin`)
  })()
  enter(register, 0, 'on', register)

  const handled = (call: ts.CallExpression, hook: ts.Expression | undefined) => {
    if (!hook) return
    const fn = functionOf(hook)
    if (!fn) failIn(call, 'the hook passed to on() is not a function written in the plugin')
    enter(fn!, 0, '$', call)
  }
  while (pending.length) {
    const { symbol, holds } = pending.pop()!
    for (const node of references.get(symbol) ?? []) {
      const parent = node.parent
      if (ts.isParameter(parent) && parent.name === node) continue
      // Handed on to another of the plugin's functions, under any name.
      if (ts.isCallExpression(parent) && parent.expression !== node) {
        const index = parent.arguments.indexOf(node)
        if (holds === '$' && index === 0) {
          const helper = libraryValue(parent.expression)
          if (helper && STATE_TAKERS.has(helper)) {
            uses.calls.add('state.get')
            noteState(uses.stateReads, parent.arguments[1])
            if (helper === 'update') {
              uses.calls.add('state.set')
              noteState(uses.stateWrites, parent.arguments[1])
            }
            continue
          }
        }
        const fn = functionOf(parent.expression)
        if (!fn || parent.arguments.slice(0, index).some(ts.isSpreadElement))
          failIn(node, `${holds} itself is passed to something other than a top-level function of the plugin; it is always spelled ${holds === '$' ? '$.noun.method(...)' : "on('event', hook)"}`)
        enter(fn!, index, holds, node)
        continue
      }
      if (holds === 'on') {
        if (!ts.isCallExpression(parent) || parent.expression !== node)
          failIn(node, "on itself is used as a value; it is always spelled on('event', hook)")
        const call = parent as ts.CallExpression, [event] = call.arguments
        if (!event || !ts.isStringLiteralLike(event)) failIn(call, 'the event name passed to on() is not a string literal')
        const name = (event as ts.StringLiteral).text
        const refusal = modEventPatternError(name)
        if (refusal) failIn(call, refusal)
        uses.events.add(name)
        handled(call, call.arguments.at(-1) === event ? undefined : call.arguments.at(-1))
        // on(...).catch(handler): its first parameter is $ too.
        if (ts.isPropertyAccessExpression(call.parent) && call.parent.name.text === 'catch' && ts.isCallExpression(call.parent.parent))
          handled(call, call.parent.parent.arguments[0])
        continue
      }
      const noun = ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent : undefined
      if (!noun) {
        failIn(node, '$ itself is bound, returned or read; it is always spelled $.noun.method(...)')
        continue
      }
      if (noun.name.text === 'plugin') continue
      const method = ts.isPropertyAccessExpression(noun.parent) && noun.parent.expression === noun ? noun.parent : undefined
      const call = method && ts.isCallExpression(method.parent) && method.parent.expression === method ? method.parent : undefined
      if (!call) failIn(node, `$.${noun.name.text} is used as a value; it is always spelled $.noun.method(...)`)
      const name = `${noun.name.text}.${method!.name.text}`
      uses.calls.add(name)
      const [first] = call!.arguments
      if ((name === 'env.get' || name === 'env.set') && first && ts.isStringLiteralLike(first)) (name === 'env.get' ? uses.envReads : uses.envWrites).add(first.text)
      if (name === 'state.get') noteState(uses.stateReads, first)
      if (name === 'state.set') noteState(uses.stateWrites, first)
    }
  }
  return uses
}
