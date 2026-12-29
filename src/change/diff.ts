/** Line-level unified diff of two JSON values. */
export function unifiedDiff(beforeObj: unknown, afterObj: unknown, context = 3): string {
  const aLines = (
    beforeObj === null || beforeObj === undefined ? '(none)' : JSON.stringify(beforeObj, null, 2)
  ).split('\n')
  const bLines = (
    afterObj === null || afterObj === undefined ? '(none)' : JSON.stringify(afterObj, null, 2)
  ).split('\n')
  const n = aLines.length
  const m = bLines.length

  // Guard DP memory on gigantic documents (>600 lines): trim shared prefix/suffix first
  let start = 0
  while (start < n && start < m && aLines[start] === bLines[start]) start++
  let endA = n
  let endB = m
  while (endA > start && endB > start && aLines[endA - 1] === bLines[endB - 1]) {
    endA--
    endB--
  }

  type Op = { type: 'ctx' | 'del' | 'add'; line: string; oldLn: number; newLn: number }
  const ops: Op[] = []
  for (let i = 0; i < start; i++) {
    ops.push({ type: 'ctx', line: aLines[i]!, oldLn: i + 1, newLn: i + 1 })
  }

  const midA = aLines.slice(start, endA)
  const midB = bLines.slice(start, endB)
  if (midA.length * midB.length <= 250_000) {
    const la = midA.length
    const lb = midB.length
    const dp = Array.from({ length: la + 1 }, () => new Uint32Array(lb + 1))
    for (let i = la - 1; i >= 0; i--) {
      for (let j = lb - 1; j >= 0; j--) {
        dp[i]![j] =
          midA[i] === midB[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < la || j < lb) {
      if (i < la && j < lb && midA[i] === midB[j]) {
        ops.push({ type: 'ctx', line: midA[i]!, oldLn: start + i + 1, newLn: start + j + 1 })
        i++
        j++
      } else if (i < la && (j >= lb || dp[i + 1]![j]! >= dp[i]![j + 1]!)) {
        ops.push({ type: 'del', line: midA[i]!, oldLn: start + i + 1, newLn: start + j + 1 })
        i++
      } else if (j < lb) {
        ops.push({ type: 'add', line: midB[j]!, oldLn: start + i + 1, newLn: start + j + 1 })
        j++
      }
    }
  } else {
    for (let i = 0; i < midA.length; i++) {
      ops.push({ type: 'del', line: midA[i]!, oldLn: start + i + 1, newLn: start + 1 })
    }
    for (let j = 0; j < midB.length; j++) {
      ops.push({ type: 'add', line: midB[j]!, oldLn: start + 1, newLn: start + j + 1 })
    }
  }

  for (let i = endA, j = endB; i < n; i++, j++) {
    ops.push({ type: 'ctx', line: aLines[i]!, oldLn: i + 1, newLn: j + 1 })
  }

  const changedIdx = ops.map((op, idx) => (op.type !== 'ctx' ? idx : -1)).filter((idx) => idx >= 0)
  if (changedIdx.length === 0) return '(no changes)'

  // Group into unified hunks with +/- context lines
  const ranges: Array<[number, number]> = []
  for (const idx of changedIdx) {
    const lo = Math.max(0, idx - context)
    const hi = Math.min(ops.length - 1, idx + context)
    const prev = ranges[ranges.length - 1]
    if (prev && lo <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], hi)
    } else {
      ranges.push([lo, hi])
    }
  }

  const out: string[] = []
  for (const [lo, hi] of ranges) {
    const slice = ops.slice(lo, hi + 1)
    const oldStart = slice[0]!.oldLn
    const newStart = slice[0]!.newLn
    const oldCount = slice.filter((o) => o.type !== 'add').length
    const newCount = slice.filter((o) => o.type !== 'del').length
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (const o of slice) {
      out.push(`${o.type === 'add' ? '+' : o.type === 'del' ? '-' : ' '} ${o.line}`)
    }
  }
  return out.join('\n')
}
