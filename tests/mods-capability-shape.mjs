// Checks how the hooks code uses the mods API, as the plugin directory's MOD_CAPABILITY_USE_NOT_PLAIN policy reads it:
// - each call on the capability object is written `$.noun.method(...)` (a value such as `$.plugin.root` is read
//   on its own into a declaration), as a statement, a declaration's value, a
//   return value or an assignment's value (optionally awaited), not inside another expression;
// - `$` and `on` are passed only as one whole argument to a function declared at the top of the same file;
// - `$` is never aliased, destructured or indexed, and `on` is bound only as a parameter;
// - the function `$` or `on` is passed to takes it as a parameter of the same name, so its uses are checked too;
// - a name `$` or `on` is passed to is not bound a second time anywhere in the file;
// - each registration `on('event', hook)` starts a line of its own.
// `claude plugin validate` does not run this check; the directory runs it on the hooks module and what it imports.
//
// usage: node tests/mods-capability-shape.mjs <typescript module path> <file>...
// Prints one line per finding (file:line: message) and exits 1 when there is any.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const [tsPath, ...files] = process.argv.slice(2)
const ts = createRequire(import.meta.url)(tsPath)
const findings = []
// Values on the capability object that are not methods.
const VALUES = new Set(['plugin.root'])

for (const file of files) {
  const text = readFileSync(file, 'utf8')
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const report = (node, message) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
    findings.push(`${file}:${line + 1}: ${message}`)
  }

  // Functions declared at the top of this file.
  const topLevel = new Set()
  const declared = new Map()
  // the one declaration each such function has; a second one (another `var`, another function) is reported below
  const declaredAt = new Map()
  const declare = (name, at, value) => { topLevel.add(name); if (!declaredAt.has(name)) { declaredAt.set(name, at); declared.set(name, value) } }
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) declare(statement.name.text, statement, statement)
    // a function value, possibly in parentheses or a type wrapper; any later write to the name is reported below
    if (ts.isVariableStatement(statement)) {
      for (const one of statement.declarationList.declarations) {
        let value = one.initializer
        while (value && (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isTypeAssertionExpression(value) || ts.isNonNullExpression(value) || ts.isExpressionWithTypeArguments(value))) value = value.expression
        if (ts.isIdentifier(one.name) && value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))) declare(one.name.text, one, value)
      }
    }
  }

  // Helpers the host itself provides (imported from 'claude-code', such as read and update) may be given `$`.
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && statement.moduleSpecifier.text === 'claude-code') {
      for (const one of statement.importClause?.namedBindings?.elements ?? []) { topLevel.add(one.name.text); if (!declaredAt.has(one.name.text)) declaredAt.set(one.name.text, one) }
    }
  }

  // Where a capability call may stand: on its own, as a value that is declared, returned or assigned, optionally awaited.
  const plainPlace = node => {
    const parent = node.parent
    if (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent)) return plainPlace(parent)
    if (ts.isExpressionStatement(parent) || ts.isReturnStatement(parent)) return true
    if (ts.isVariableDeclaration(parent)) return parent.initializer === node
    if (ts.isArrowFunction(parent)) return parent.body === node
    if (ts.isBinaryExpression(parent)) return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === node && ts.isExpressionStatement(parent.parent)
    return false
  }
  const kind = node => ts.SyntaxKind[node.kind]
  const passedTo = new Set()

  const checkPassed = (node, name) => {
    const call = node.parent
    if (!ts.isIdentifier(call.expression)) return report(node, `\`${name}\` is passed to a method or an expression, not to a function of this file`)
    const callee = call.expression.text
    passedTo.add(callee)
    if (!topLevel.has(callee)) return report(node, `\`${name}\` is passed to ${callee}, which is not a function declared at the top of this file`)
    // The function receives it under the same name, so its own uses are checked by these rules too.
    const fn = declared.get(callee)
    const position = call.arguments.indexOf(node)
    if (fn && call.arguments.slice(0, position).some(ts.isSpreadElement)) return report(node, `\`${name}\` follows a spread argument, so the parameter of ${callee} that receives it is unknown`)
    const param = fn?.parameters.filter(one => !(ts.isIdentifier(one.name) && one.name.text === 'this'))[position]
    if (fn && !(param && !param.dotDotDotToken && ts.isIdentifier(param.name) && param.name.text === name)) report(node, `${callee} does not take \`${name}\` as a parameter named \`${name}\``)
  }

  // A property or member called `$` or `on` is a name, not the capability or the registration function.
  const isPropertyName = node => {
    const parent = node.parent
    if (ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent)) return parent.name === node || parent.right === node
    if (ts.isBindingElement(parent)) return parent.propertyName === node
    // the outside name of an import or export alias: `import { on as x }`, `export { x as on }`
    if (ts.isImportSpecifier(parent)) return parent.propertyName === node
    // a re-export from another module (`export { on } from './x'`, `export * as on from './x'`) has no local name at all
    if (ts.isExportSpecifier(parent)) return parent.parent.parent.moduleSpecifier !== undefined || (parent.propertyName !== undefined && parent.name === node)
    if (ts.isNamespaceExport(parent)) return true
    if (ts.isJsxAttribute(parent)) return true
    return (ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) || ts.isPropertyDeclaration(parent) || ts.isMethodDeclaration(parent) || ts.isMethodSignature(parent) || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent) || ts.isEnumMember(parent) || ts.isNamedTupleMember(parent)) && parent.name === node
  }

  // Types are erased: a name in a type (`typeof on`, `{ [on in keyof E]: E[on] }`) is not a use. A class in `extends` is a value.
  const inType = node => {
    for (let at = node.parent; at && !ts.isSourceFile(at); at = at.parent) {
      // in a heritage clause only a class's `extends` is a value; `implements` and an interface's `extends` are types
      if (ts.isExpressionWithTypeArguments(at) && ts.isHeritageClause(at.parent)) return !(at.parent.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(at.parent.parent))
      if ((ts.isTypeNode(at) && !ts.isExpressionWithTypeArguments(at)) || ts.isTypeParameterDeclaration(at) || ts.isTypeAliasDeclaration(at) || ts.isInterfaceDeclaration(at)) return true
      if ((ts.isImportSpecifier(at) || ts.isExportSpecifier(at) || ts.isImportClause(at) || ts.isExportDeclaration(at) || ts.isImportEqualsDeclaration(at)) && at.isTypeOnly) return true // `import type`, `export type`
    }
    return false
  }

  const visit = node => {
    if (ts.isIdentifier(node) && (node.text === '$' || node.text === 'on') && (isPropertyName(node) || inType(node))) return ts.forEachChild(node, visit)
    if (ts.isIdentifier(node) && node.text === '$') {
      const parent = node.parent
      if ((ts.isParameter(parent) && parent.name === node) || (ts.isTypeReferenceNode(parent))) {
        // the binding itself
      } else if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        const method = parent.parent
        const call = method.parent
        if (parent.questionDotToken || (ts.isPropertyAccessExpression(method) && method.questionDotToken) || (ts.isCallExpression(call) && call.questionDotToken)) {
          report(node, '`$` is used with an optional chain, not as `$.noun.method(...)`')
        } else if (!(ts.isPropertyAccessExpression(method) && method.expression === parent && ts.isCallExpression(call) && call.expression === method)) {
          // A value the host exposes (not a method), such as `$.plugin.root`, is read on its own into a declaration.
          const read = ts.isPropertyAccessExpression(method) && method.expression === parent ? method : null
          const value = read && VALUES.has(`${parent.name.text}.${read.name.text}`)
          if (!(value && ts.isVariableDeclaration(read.parent) && read.parent.initializer === read)) report(node, '`$` is used without calling `$.noun.method(...)`')
        } else if (!plainPlace(call)) {
          report(node, `\`$.${parent.name.text}.${method.name.text}(...)\` is inside a ${kind(call.parent)}, not written plainly`)
        }
      } else if (ts.isCallExpression(parent) && parent.arguments.includes(node)) {
        checkPassed(node, '$')
      } else if (ts.isVariableDeclaration(parent) || ts.isBindingElement(parent) || ts.isShorthandPropertyAssignment(parent)) {
        report(node, '`$` is bound or aliased')
      } else {
        report(node, `\`$\` is used in a ${kind(parent)}`)
      }
    }
    if (ts.isIdentifier(node) && node.text === 'on') {
      const parent = node.parent
      if (ts.isParameter(parent) && parent.name === node) {
        // the registration parameter
      } else if (ts.isVariableDeclaration(parent) || ts.isBindingElement(parent) || ts.isFunctionDeclaration(parent) || ts.isImportSpecifier(parent)) {
        report(node, '`on` is bound by something other than the registration parameter')
      } else if (ts.isCallExpression(parent) && parent.expression === node) {
        if (parent.questionDotToken) report(node, "a registration is written `on?.(...)`, not `on('event', hook)`")
        const lineStart = text.lastIndexOf('\n', node.getStart(source)) + 1
        if (text.slice(lineStart, node.getStart(source)).trim() !== '') report(node, "a registration `on('event', hook)` does not start a line of its own")
        const end = parent.parent.getEnd()
        const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text)
        scanner.resetTokenState(end)
        const closing = [ts.SyntaxKind.CloseBraceToken, ts.SyntaxKind.CloseParenToken, ts.SyntaxKind.CloseBracketToken, ts.SyntaxKind.SemicolonToken, ts.SyntaxKind.CommaToken]
        const line = source.getLineAndCharacterOfPosition(end).line
        let next = scanner.scan()
        // closing punctuation may follow on the same line; anything after it is other code
        while (closing.includes(next) && source.getLineAndCharacterOfPosition(scanner.getTokenStart()).line === line) next = scanner.scan()
        const sameLine = next !== ts.SyntaxKind.EndOfFileToken && source.getLineAndCharacterOfPosition(scanner.getTokenStart()).line === line
        if (sameLine) report(node, "a registration `on('event', hook)` shares its line with other code")
        if (!ts.isExpressionStatement(parent.parent)) report(node, `a registration \`on(...)\` is inside a ${kind(parent.parent)}`)
      } else if (ts.isCallExpression(parent) && parent.arguments.includes(node)) {
        checkPassed(node, 'on')
      } else if (!ts.isShorthandPropertyAssignment(parent)) {
        report(node, `\`on\` is used in a ${kind(parent)}`)
      } else {
        report(node, '`on` is passed inside an object')
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)

  // Whether an identifier is written: the target of any assignment, of a destructuring assignment, of for-of/in, or of ++/--.
  const isWritten = id => {
    let node = id
    for (;;) {
      const parent = node.parent
      if (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true
      if ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === node) return true
      if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) && (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)) return true
      // inside a destructuring target: keep climbing through the pattern
      if (ts.isShorthandPropertyAssignment(parent) && parent.objectAssignmentInitializer === node) return false // `{ x = work }` reads work as a default
      if (ts.isShorthandPropertyAssignment(parent) || ts.isArrayLiteralExpression(parent) || ts.isParenthesizedExpression(parent) || ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent) || ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent) || ts.isNonNullExpression(parent) || ts.isSatisfiesExpression(parent)) { node = parent; continue }
      if (ts.isPropertyAssignment(parent) && parent.initializer === node) { node = parent; continue }
      if (ts.isObjectLiteralExpression(parent)) { node = parent; continue }
      return false
    }
  }

  // A name `$` or `on` is passed to must have one binding in the file: the top-level function itself.
  const bindings = node => {
    // Types and signatures are erased, so a parameter in a type, an overload, an abstract method or a `declare` is not a binding.
    if ((ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (ts.isFunctionLike(node) && !ts.isArrowFunction(node) && !node.body) return
    if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(one => one.kind === ts.SyntaxKind.DeclareKeyword)) return
    const named = (name, at) => {
      if (passedTo.has(name.text) && declaredAt.get(name.text) !== at) {
        report(name, `\`${name.text}\`, which \`$\` or \`on\` is passed to, is bound a second time here`)
      }
    }
    // every kind of runtime binding: variables, parameters, functions, classes, enums, namespaces and imports (type-only ones are erased)
    const binds = ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isImportClause(node) || ts.isImportSpecifier(node) || ts.isNamespaceImport(node)
    if (binds && node.name && ts.isIdentifier(node.name) && !inType(node.name)) named(node.name, node)
    if (ts.isIdentifier(node) && passedTo.has(node.text) && isWritten(node)) report(node, `\`${node.text}\`, which \`$\` or \`on\` is passed to, is reassigned here`)
    ts.forEachChild(node, bindings)
  }
  bindings(source)
}

for (const one of findings) console.log(one)
process.exit(findings.length > 0 ? 1 : 0)
