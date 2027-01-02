#!/usr/bin/env node
/**
 * PR-first two-stage release pipeline for Storage Agent.
 *
 * Stage 1 (`pnpm release:pr <X.Y.Z> [--dry-run] [--no-push]`):
 *   - Never commits directly to `main`; creates `release/vX.Y.Z` when on `main`.
 *   - Syncs version across package.json, tauri.conf.json, Cargo.toml and Cargo.lock.
 *   - Runs all local gates: check:version, lint, build, typecheck, unit/API tests, Playwright E2E.
 *   - Commits on the release branch, pushes to origin, and opens a Pull Request to `main`
 *     so GitHub Actions CI and Codex automated review run before merge.
 *
 * Stage 2 (`pnpm release:tag <X.Y.Z> [--dry-run] [--no-push] [--skip-ci-check]`):
 *   - Run AFTER the release PR has been reviewed and merged into `main`.
 *   - Verifies clean working tree on `main`, synced with `origin/main`, all versions match `X.Y.Z`,
 *     tag `vX.Y.Z` does not exist, and GitHub Actions `CI` passed on `HEAD`.
 *   - Creates annotated tag `vX.Y.Z` and pushes ONLY the tag to trigger `.github/workflows/release.yml`.
 *   - Without a checkout: run the Release workflow on `main` with "publish". It tags after all builds pass.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const args = process.argv.slice(2)
const mode = args[0]
const rest = args.slice(1)
const version = rest.find((a) => !a.startsWith('-'))
const dryRun = rest.includes('--dry-run')
const noPush = rest.includes('--no-push')
const skipCiCheck = rest.includes('--skip-ci-check')

function printUsage() {
  console.error(`Storage Agent PR-first Release Pipeline

Usage:
  1. Prepare release PR (triggers CI + Codex review):
     pnpm release:pr <X.Y.Z> [--dry-run] [--no-push]

  2. Tag & publish AFTER the release PR is merged into main:
     pnpm release:tag <X.Y.Z> [--dry-run] [--no-push] [--skip-ci-check]

Example:
  pnpm release:pr 58.1.0
  # ... wait for CI & Codex review, merge PR into main, git checkout main && git pull ...
  pnpm release:tag 58.1.0`)
}

if ((mode !== 'pr' && mode !== 'tag') || !version || !/^\d+\.\d+\.\d+$/.test(version)) {
  printUsage()
  process.exit(1)
}

const tagName = `v${version}`
const versionFiles = [
  'package.json',
  'apps/desktop/src-tauri/tauri.conf.json',
  'apps/desktop/src-tauri/Cargo.toml',
  'apps/desktop/src-tauri/Cargo.lock',
]

function run(cmd, cmdArgs) {
  console.log(`\n$ ${cmd} ${cmdArgs.join(' ')}`)
  const res = spawnSync(cmd, cmdArgs, { cwd: root, stdio: 'inherit' })
  if (res.status !== 0) {
    const err = new Error(`Release aborted: command failed (${cmd} ${cmdArgs.join(' ')})`)
    err.exitCode = res.status || 1
    throw err
  }
}

function capture(cmd, cmdArgs, allowFailure = false) {
  try {
    return execFileSync(cmd, cmdArgs, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (err) {
    if (allowFailure) return ''
    throw err
  }
}

function assertTagAvailable() {
  const localTag = capture('git', ['tag', '-l', tagName])
  if (localTag === tagName) {
    console.error(`Tag ${tagName} already exists locally. Bump to a newer semver.`)
    process.exit(1)
  }
  const remoteTag = capture('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tagName}`], true)
  if (remoteTag) {
    console.error(`Tag ${tagName} already exists on origin. Bump to a newer semver.`)
    process.exit(1)
  }
}

function updateJsonVersion(relPath, nextVer) {
  const full = resolve(root, relPath)
  const raw = readFileSync(full, 'utf8')
  const updated = raw.replace(/("version"\s*:\s*)"[^"]+"/, `$1"${nextVer}"`)
  if (updated !== raw) writeFileSync(full, updated)
}

function updateCargoVersion(relPath, nextVer) {
  const full = resolve(root, relPath)
  const raw = readFileSync(full, 'utf8')
  const updated = raw.replace(/^(version\s*=\s*)"[^"]+"/m, `$1"${nextVer}"`)
  if (updated !== raw) writeFileSync(full, updated)
}

function updateLockVersion(relPath, nextVer) {
  const full = resolve(root, relPath)
  const raw = readFileSync(full, 'utf8')
  const updated = raw.replace(/(name = "storage-agent-desktop"\r?\nversion = )"[^"]+"/, `$1"${nextVer}"`)
  if (updated !== raw) writeFileSync(full, updated)
}

function runPrStage() {
  assertTagAvailable()

  const currentBranch = capture('git', ['branch', '--show-current'])
  if (!currentBranch) {
    console.error('Detached HEAD is not supported. Checkout main or a feature branch first.')
    process.exit(1)
  }

  let targetBranch = currentBranch
  if (currentBranch === 'main' && !dryRun) {
    targetBranch = `release/${tagName}`
    const branchExists = capture('git', ['branch', '--list', targetBranch])
    if (branchExists) {
      console.error(`Branch ${targetBranch} already exists. Checkout it first or delete the stale branch.`)
      process.exit(1)
    }
    run('git', ['checkout', '-b', targetBranch])
  }

  const originals = dryRun
    ? new Map(versionFiles.map((f) => [f, readFileSync(resolve(root, f), 'utf8')]))
    : null

  try {
    console.log(`Preparing Storage Agent release PR for ${tagName} on branch ${dryRun ? currentBranch : targetBranch}...`)
    updateJsonVersion('package.json', version)
    updateJsonVersion('apps/desktop/src-tauri/tauri.conf.json', version)
    updateCargoVersion('apps/desktop/src-tauri/Cargo.toml', version)
    updateLockVersion('apps/desktop/src-tauri/Cargo.lock', version)

    // Full local quality gate before any commit or PR is created
    run('node', ['scripts/check-version-sync.mjs'])
    run('pnpm', ['check'])
    run('pnpm', ['test'])
    run('pnpm', ['test:e2e'])
  } finally {
    if (dryRun && originals) {
      for (const [relPath, content] of originals) {
        writeFileSync(resolve(root, relPath), content)
      }
      // Restore generated embedded assets to original version
      capture('node', ['scripts/embed-assets.mjs'], true)
    }
  }

  if (dryRun) {
    console.log(`\nDry-run passed! All automated checks & E2E tests succeeded for ${tagName} (working tree restored).`)
    return
  }

  const releaseStageFiles = [...versionFiles, 'src/generated/assets.ts', 'CHANGELOG.md']
  const existingStageFiles = releaseStageFiles.filter((f) => {
    try {
      readFileSync(resolve(root, f))
      return true
    } catch {
      return false
    }
  })
  run('git', ['add', '--', ...existingStageFiles])
  const status = capture('git', ['diff', '--cached', '--name-only'])
  if (status) {
    run('git', ['commit', '-m', `release: ${tagName}`])
  }

  if (noPush) {
    console.log(`\nRelease branch ${targetBranch} committed locally. Push and open a PR when ready.`)
    return
  }

  run('git', ['push', '-u', 'origin', targetBranch])

  const existingPrJson = capture(
    'gh',
    ['pr', 'list', '--head', targetBranch, '--state', 'open', '--json', 'url'],
    true,
  )
  let prUrl = ''
  if (existingPrJson) {
    try {
      const parsed = JSON.parse(existingPrJson)
      if (Array.isArray(parsed) && parsed[0]?.url) prUrl = parsed[0].url
    } catch {
      // ignore parse failure and create PR
    }
  }

  if (prUrl) {
    console.log(`\nUpdated existing release PR: ${prUrl}`)
  } else {
    const prBody = [
      `## Release ${tagName}`,
      '',
      '### Local Automated Gates Passed',
      '- [x] `pnpm check:version` (package.json, tauri.conf.json, Cargo.toml, Cargo.lock)',
      '- [x] `pnpm lint` + `pnpm build` + `pnpm typecheck`',
      '- [x] `pnpm test` (Vitest unit/API + static `/api/*` route contract guard)',
      '- [x] `pnpm test:e2e` (Playwright headless Chromium E2E)',
      '',
      '### Merge & Publish Checklist',
      '- [ ] GitHub Actions `CI` green',
      '- [ ] Codex automated code review addressed',
      `- [ ] Merge PR into \`main\`, then run \`git checkout main && git pull && pnpm release:tag ${version}\``,
    ].join('\n')

    prUrl = capture('gh', [
      'pr',
      'create',
      '--base',
      'main',
      '--head',
      targetBranch,
      '--title',
      `release: ${tagName}`,
      '--body',
      prBody,
    ])
    console.log(`\nOpened release PR: ${prUrl}`)
  }

  console.log(`\nNext steps:`)
  console.log(`  1. Wait for GitHub Actions CI and Codex review on the PR.`)
  console.log(`  2. Merge the PR into main.`)
  console.log(`  3. Run: git checkout main && git pull && pnpm release:tag ${version}`)
}

function runTagStage() {
  const currentBranch = capture('git', ['branch', '--show-current'])
  if (currentBranch !== 'main') {
    console.error(`Release tag must be cut from 'main' (currently on '${currentBranch || 'detached HEAD'}').`)
    process.exit(1)
  }

  const dirty = capture('git', ['status', '--porcelain'])
  if (dirty) {
    console.error('Working tree is not clean. Commit or stash changes before tagging a release.')
    process.exit(1)
  }

  run('git', ['fetch', 'origin', 'main', '--tags'])
  const localSha = capture('git', ['rev-parse', 'HEAD'])
  const remoteSha = capture('git', ['rev-parse', 'origin/main'])
  if (localSha !== remoteSha) {
    console.error(`Local main (${localSha.slice(0, 7)}) !== origin/main (${remoteSha.slice(0, 7)}).`)
    console.error('Merge your release PR into main and run `git pull --ff-only` first.')
    process.exit(1)
  }

  assertTagAvailable()
  run('node', ['scripts/check-version-sync.mjs', '--tag', tagName])

  if (!skipCiCheck) {
    const ciJson = capture(
      'gh',
      ['run', 'list', '--workflow', 'ci.yml', '--commit', localSha, '--json', 'status,conclusion,url'],
      true,
    )
    let passed = false
    let latestInfo = 'no CI run found for HEAD'
    if (ciJson) {
      try {
        const runs = JSON.parse(ciJson)
        if (Array.isArray(runs) && runs.length > 0) {
          passed = runs.some((r) => r.status === 'completed' && r.conclusion === 'success')
          latestInfo = `${runs[0].status}/${runs[0].conclusion || 'pending'} (${runs[0].url})`
        }
      } catch {
        // handled below
      }
    }
    if (!passed) {
      console.error(`CI gate failed for main@${localSha.slice(0, 7)}: ${latestInfo}`)
      console.error('Wait for CI to turn green on main (or pass --skip-ci-check to override).')
      process.exit(1)
    }
    console.log(`GitHub Actions CI verified green on main@${localSha.slice(0, 7)}.`)
  }

  if (dryRun) {
    console.log(`\nDry-run passed! main@${localSha.slice(0, 7)} is clean, synced to ${tagName}, and CI-verified.`)
    return
  }

  run('git', ['tag', '-a', tagName, '-m', `Storage Agent ${tagName}`])

  if (noPush) {
    console.log(`\nTag ${tagName} created locally. Run \`git push origin ${tagName}\` to trigger GitHub Release.`)
    return
  }

  run('git', ['push', 'origin', tagName])
  console.log(`\nTag ${tagName} pushed! GitHub Actions Release workflow is now building & publishing all artifacts.`)
}

try {
  if (mode === 'pr') {
    runPrStage()
  } else {
    runTagStage()
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(typeof err?.exitCode === 'number' ? err.exitCode : 1)
}
