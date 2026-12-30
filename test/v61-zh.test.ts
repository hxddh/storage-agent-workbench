/** Every sentence the server can show in the workbench has a Chinese translation. */
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { toChinese } from '../web/src/zh.js'

const FILES = [
  ...[
    'apply',
    'config',
    'freeze',
    'intent',
    'jobs',
    'kernel',
    'resolve',
    'plan',
    'risk',
    'store',
  ].map((f) => `change/${f}`),
  ...[
    'audit',
    'checkup',
    'cors',
    'inventory',
    'lakehouse',
    'preview',
    'rule-impact',
    'search',
    'space',
    'sql',
    'tabular',
  ].map((f) => `engine/${f}`),
  ...['bos', 'cos', 'errors', 'monitoring', 'oss', 'registry', 's3', 'sandbox', 'shared'].map(
    (f) => `drivers/${f}`,
  ),
  'agent/loop',
  'agent/model',
  'storage/presigned',
  'web/http',
  'web/server',
]
/** Answers to a client that is not the workbench, and wrapped text that is not shown there. */
const NOT_SHOWN =
  /^(\S+ (is required|must be .*)|Malformed URL|The client went away|Session deleted|Shutting down|Unauthorized|Invalid token|Not found|Method not allowed|not a JSON object)$/

/** What a gap in a sentence may hold: a counted noun, a word that varies, or a number. */
function fill(node: ts.Expression): string {
  const word = ts.isConditionalExpression(node) ? node.whenTrue : undefined
  if (word && ts.isStringLiteral(word) && /^\w+$/.test(word.text)) return word.text
  const noun = ts.isCallExpression(node) && node.expression.getText() === 'plural'
  return noun ? `7 ${(node.arguments[1] as ts.StringLiteral).text}s` : '7'
}

/** Error texts, notes and labelled texts, with 7 in place of what is filled in. */
function sentences(file: string): string[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(new URL(`../src/${file}.ts`, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
  const out: string[] = []
  const collect = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text)
    else if (ts.isTemplateExpression(node)) {
      out.push(
        node.head.text +
          node.templateSpans.map((s) => fill(s.expression) + s.literal.text).join(''),
      )
    } else if (ts.isConditionalExpression(node)) {
      collect(node.whenTrue)
      collect(node.whenFalse)
    } else if (ts.isBinaryExpression(node)) collect(node.right)
    else if (ts.isPropertyAccessExpression(node) || ts.isCallExpression(node)) {
      collect(node.expression)
    } else if (ts.isArrayLiteralExpression(node)) node.elements.forEach(collect)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && /Error$/.test(node.expression.getText())) {
      node.arguments?.forEach(collect)
    } else if (
      ts.isCallExpression(node) &&
      /\b(notes|warnings|reasons|problems)\.push$|\.(warn|problem)$/.test(node.expression.getText())
    ) {
      node.arguments.forEach(collect)
    } else if (
      ts.isPropertyAssignment(node) &&
      /^(message|fix|detail|title|diagnosis|reason|remediation|warnings)$/.test(
        node.name.getText(),
      ) &&
      // Titles of changes are built in the web code from the change itself.
      !(node.name.getText() === 'title' && file.startsWith('change/'))
    ) {
      collect(node.initializer)
    } else if (ts.isReturnStatement(node) && node.expression && file === 'agent/model') {
      collect(node.expression)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...new Set(out)].filter((s) => /[A-Za-z]{2,} [A-Za-z(]/.test(s) && !NOT_SHOWN.test(s))
}

describe('Chinese texts', () => {
  it.each(FILES)('cover %s', (file) => {
    const found = sentences(file)
    const missing = found.filter((s) => !/[\u4e00-\u9fff]/.test(toChinese(s)))
    expect(missing.join('\n')).toBe('')
  })

  it('keep names and numbers, and translate what they contain', () => {
    expect(toChinese('Rule "r": objects in the WHOLE bucket expire after 7 days.')).toBe(
      '规则 "r"：整个桶里的对象在 7 天后自动删除。',
    )
    expect(toChinese('Access denied: socket hang up It is unknown whether it was written.')).toBe(
      '没有权限：socket hang up 不确定是否已写入。',
    )
    expect(
      toChinese(
        'Rule "r" moves objects to GLACIER after 30 days: request fee $0.03 per 1,000 objects; the total is not known. This covers the whole bucket.',
      ),
    ).toBe(
      '规则 "r" 会在 30 天后把对象转为 GLACIER：请求费为每 1,000 个对象 $0.03；总费用未知。这会影响整个桶。',
    )
    expect(toChinese('Only the first 5 rows were read. Scan aborted')).toBe(
      '只读了前 5 行。扫描已停止',
    )
    expect(toChinese('b: not checked: policy, acl.')).toBe('b：没有检查：桶策略、ACL。')
    expect(toChinese('A provider error with $1 in it')).toBe('A provider error with $1 in it')
  })
})
