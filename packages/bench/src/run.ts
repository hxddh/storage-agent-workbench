import { runStorageBench } from './suite'

const report = await runStorageBench()
console.log('\n=== storage-bench v2 ===\n')
for (const r of report.results) {
  const icon = r.passed ? 'PASS' : 'FAIL'
  console.log(`[${icon}] (${r.pillar}) ${r.name} — ${r.ms}ms\n       ${r.detail}`)
}
console.log(
  `\nSummary: ${report.passed}/${report.results.length} passed, ${report.failed} failed.\n`,
)
if (report.failed > 0) process.exit(1)
