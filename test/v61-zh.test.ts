/** Every sentence the server can show in the workbench has a Chinese translation. */
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { parseGoal } from '../src/goals/input.js'
import { goalText } from '../src/goals/scope.js'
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
    'select',
    'plan',
    'risk',
    'store',
  ].map((f) => `change/${f}`),
  ...[
    'audit',
    'checkup',
    'cors',
    'dated-folders',
    'inventory',
    'lakehouse',
    'preview',
    'rule-impact',
    'search',
    'space',
    'sql',
    'tabular',
  ].map((f) => `engine/${f}`),
  ...[
    'bos',
    'cos',
    'errors',
    'limits',
    'monitoring',
    'oss',
    'proxy',
    'registry',
    's3',
    'sandbox',
    'shared',
  ].map((f) => `drivers/${f}`),
  ...['evaluate', 'guard', 'input', 'news', 'overview', 'remedy', 'seen', 'unmanaged'].map(
    (f) => `goals/${f}`,
  ),
  'state/ambient',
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
  // Helpers of the goals: a number of days, and " under a folder", which can be empty.
  const helper = ts.isCallExpression(node) ? node.expression.getText() : ''
  if (helper === 'days') return '7 days'
  if (helper === 'under') return ''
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
      /\b(notes|warnings|reasons|problems|unknown)\.push$|\.(warn|problem)$|^(skip|unsupported|invalid)$/.test(
        node.expression.getText(),
      )
    ) {
      node.arguments.forEach(collect)
    } else if (
      ts.isPropertyAssignment(node) &&
      /^(message|fix|detail|title|diagnosis|reason|remediation|warnings|none|late|unknown)$/.test(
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
  // These two are the start of a sentence.
  const whole = file === 'goals/evaluate' ? out.map((s) => s.replace(/[^.]$/, '$&.')) : out
  return [...new Set(whole)].filter((s) => /[A-Za-z]{2,} [A-Za-z(]/.test(s) && !NOT_SHOWN.test(s))
}

describe('Chinese texts', () => {
  it.each(FILES)('cover %s', (file) => {
    const found = sentences(file)
    const missing = found.filter((s) => !/[\u4e00-\u9fff]/.test(toChinese(s)))
    expect(missing.join('\n')).toBe('')
  })

  it('say a goal in one sentence', () => {
    const goal = (input: object) => toChinese(goalText(parseGoal(input)))
    expect(goal({ kind: 'private' })).toBe('不公开：所有桶')
    expect(
      goal({
        kind: 'retention',
        deleteAfterDays: 30,
        keepDays: 7,
        connections: ['prod'],
        buckets: ['app-*', 'web'],
        prefixes: ['logs/', 'tmp/'],
      }),
    ).toBe('至少保留 7 天；30 天后删除：prod 的 app-*、web，目录 logs/、tmp/')
    expect(
      goal({
        kind: 'private',
        exceptions: [
          { bucket: 'site', reason: 'public: on purpose' },
          { bucket: 'b', prefix: 'img/', reason: '官网' },
        ],
      }),
    ).toBe('不公开：所有桶，例外：site (public: on purpose), b/img/ (官网)')
    expect(goal({ kind: 'cleanup', uploadsDays: 7, oldVersionsDays: 1 })).toBe(
      '未完成的上传 7 天后清理；旧版本 1 天后清理：所有桶',
    )
    expect(goal({ kind: 'capacity', maxBytes: 1024 ** 4, maxGrowthBytes: 1024 ** 3 })).toBe(
      '最多 1 TiB；30 天内最多增长 1 GiB：所有桶',
    )
    expect(goal({ kind: 'tiering', afterDays: 90, to: 'archive', buckets: ['b'] })).toBe(
      '90 天后转为归档：b',
    )
    expect(
      toChinese(
        'This breaks the goal "Not public: all buckets". The bucket ACL is public-read. Change the goal first, or add an exception to it.',
      ),
    ).toBe('这违反目标“不公开：所有桶”。桶的 ACL 是 public-read。请先修改目标，或给它加一个例外。')
    expect(
      toChinese('No rule deletes the objects under "a/". No rule deletes the objects under "b/".'),
    ).toBe('"a/" 下没有规则会删除对象。"b/" 下没有规则会删除对象。')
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
    expect(toChinese('New goal: Kept for at least 7 days; Deleted after 30 days: b')).toMatch(
      /至少保留 7 天.*30 天后删除/,
    )
    expect(toChinese('At most 5 TiB; At most 500 GiB of growth in 30 days')).toMatch(
      /5 TiB.*500 GiB/,
    )
    const two = toChinese(
      'No rule deletes the objects. The bucket keeps old versions, and no rule deletes them.',
    )
    expect(two).not.toMatch(/[a-z]{3}/)
    const rules = 'Rule "r": old versions in the WHOLE bucket are deleted after 30 days.'
    expect(toChinese(`${rules} ${rules}`)).not.toMatch(/[a-z]{3}/)
    expect(toChinese('b: not checked: policy, acl.')).toBe('b：没有检查：桶策略、ACL。')
    expect(toChinese('A provider error with $1 in it')).toBe('A provider error with $1 in it')
  })
})
