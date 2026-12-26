/**
 * In-TUI Interactive Wizards (zero crude readline jumps!):
 *   - ConnectModelModal   : Arrow-key provider picker + masked key + live verify + Ollama/model list
 *   - ConnectStorageModal : Arrow-key S3/R2/OSS/COS/MinIO connector + live SigV4 test
 */
import { Box, Text, useInput, usePaste } from 'ink'
import { useState } from 'react'
import { discoverOllamaModels, type ProviderName, verifyModelConnection } from '../agent/model.js'
import {
  readUserConfig,
  removeStorageProfile,
  type StorageProfile,
  updateUserConfig,
  upsertStorageProfile,
} from '../state/files.js'
import { listSafeStorageProfiles, STORAGE_PRESETS, testStorageProfile } from '../storage/s3.js'

const MODEL_PROVIDERS: Array<{
  id: ProviderName
  label: string
  defaultModel: string
  defaultBaseUrl?: string
  needsKey: boolean
  isOllama?: boolean
  desc: string
}> = [
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    defaultModel: 'claude-sonnet-4-5',
    needsKey: true,
    desc: 'Best for deep S3/IAM 403 & lakehouse reasoning',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    defaultModel: 'gpt-4.1',
    needsKey: true,
    desc: 'GPT-4.1 / o3 / Codex',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    defaultModel: 'gemini-2.5-pro',
    needsKey: true,
    desc: 'Gemini 2.5 Pro / Flash',
  },
  {
    id: 'compatible',
    label: 'DeepSeek / OpenRouter / Custom OpenAI-compatible',
    defaultModel: 'deepseek-chat',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    needsKey: true,
    desc: 'Any OpenAI-compatible endpoint',
  },
  {
    id: 'compatible',
    label: 'Local Ollama (free, offline)',
    defaultModel: 'qwen2.5-coder:14b',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    needsKey: false,
    isOllama: true,
    desc: 'Auto-discovers models installed on this machine',
  },
]

export function ConnectModelModal(props: {
  isFirstRun?: boolean
  onDone: (spec: string) => void
  onCancel: () => void
}) {
  const [step, setStep] = useState<
    'provider' | 'baseUrl' | 'apiKey' | 'verifying' | 'verifyFailed' | 'model'
  >('provider')
  const [provIdx, setProvIdx] = useState(0)
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [modelInput, setModelInput] = useState('')
  const [discovered, setDiscovered] = useState<string[]>([])
  const [modelIdx, setModelIdx] = useState(0)
  const [status, setStatus] = useState<string>('')
  const [error, setError] = useState<string>('')

  const chosen = MODEL_PROVIDERS[provIdx]!

  const runVerify = async (urlVal: string, keyVal: string) => {
    setStep('verifying')
    setError('')
    setStatus('Testing live connection...')
    const effectiveBase = urlVal.trim() || chosen.defaultBaseUrl || undefined
    const effectiveKey = keyVal.trim() || readUserConfig().apiKeys?.[chosen.id] || ''
    const check = await verifyModelConnection({
      provider: chosen.id,
      apiKey: effectiveKey,
      baseUrl: effectiveBase,
    })
    if (check.ok) {
      const models =
        check.models.length > 0
          ? check.models
          : chosen.isOllama
            ? await discoverOllamaModels(effectiveBase)
            : [chosen.defaultModel]
      const list = models.includes(chosen.defaultModel)
        ? [chosen.defaultModel, ...models.filter((m) => m !== chosen.defaultModel)]
        : models
      setDiscovered(list.slice(0, 8))
      setModelIdx(0)
      setModelInput(list[0] || chosen.defaultModel)
      setStatus(`✓ Verified in ${check.latencyMs}ms`)
      setStep('model')
    } else {
      setError(`${check.error || 'Verification failed'}${check.hint ? ` — ${check.hint}` : ''}`)
      setDiscovered([chosen.defaultModel])
      setModelInput(chosen.defaultModel)
      setStep('verifyFailed')
    }
  }

  usePaste((text) => {
    const clean = text.replace(/[\r\n]/g, '').trim()
    if (step === 'baseUrl') setBaseUrl((v) => v + clean)
    else if (step === 'apiKey') setApiKey((v) => v + clean)
    else if (step === 'model') setModelInput((v) => v + clean)
  })

  useInput((ch, key) => {
    if (key.escape || (key.ctrl && ch === 'c')) {
      props.onCancel()
      return
    }
    if (key.ctrl && ch === 'b') {
      if (step === 'baseUrl') setStep('provider')
      else if (step === 'apiKey') setStep(chosen.id === 'compatible' ? 'baseUrl' : 'provider')
      else if (step === 'model') setStep(chosen.needsKey ? 'apiKey' : 'baseUrl')
      return
    }
    if (step === 'provider') {
      if (key.upArrow) setProvIdx((i) => (i > 0 ? i - 1 : MODEL_PROVIDERS.length - 1))
      else if (key.downArrow) setProvIdx((i) => (i + 1) % MODEL_PROVIDERS.length)
      else if (key.return) {
        const p = MODEL_PROVIDERS[provIdx]!
        setBaseUrl(p.defaultBaseUrl || '')
        setApiKey('')
        setError('')
        setStatus('')
        if (p.id === 'compatible') setStep('baseUrl')
        else setStep('apiKey')
      }
      return
    }
    if (step === 'baseUrl') {
      if (key.return) {
        if (chosen.needsKey) setStep('apiKey')
        else void runVerify(baseUrl, '')
      } else if (key.backspace || key.delete) setBaseUrl((v) => v.slice(0, -1))
      else if (!key.ctrl && !key.meta && ch) setBaseUrl((v) => v + ch)
      return
    }
    if (step === 'apiKey') {
      if (key.return) void runVerify(baseUrl, apiKey)
      else if (key.backspace || key.delete) setApiKey((v) => v.slice(0, -1))
      else if (!key.ctrl && !key.meta && ch) setApiKey((v) => v + ch)
      return
    }
    if (step === 'verifyFailed') {
      if (ch === 'r' || ch === 'R') {
        setStep(chosen.needsKey ? 'apiKey' : 'baseUrl')
      } else if (ch === 'y' || ch === 'Y' || key.return) {
        setStep('model')
      } else if (ch === 'n' || ch === 'N') {
        props.onCancel()
      }
      return
    }
    if (step === 'model') {
      if (key.upArrow && discovered.length > 0) {
        const next = modelIdx > 0 ? modelIdx - 1 : discovered.length - 1
        setModelIdx(next)
        setModelInput(discovered[next]!)
      } else if (key.downArrow && discovered.length > 0) {
        const next = (modelIdx + 1) % discovered.length
        setModelIdx(next)
        setModelInput(discovered[next]!)
      } else if (key.return) {
        const finalModel = modelInput.trim() || chosen.defaultModel
        const spec = `${chosen.id}/${finalModel}`
        const existingKey = readUserConfig().apiKeys?.[chosen.id]
        const finalKey = apiKey.trim() || existingKey
        updateUserConfig({
          provider: chosen.id,
          model: spec,
          baseUrl: baseUrl.trim() || undefined,
          ...(finalKey ? { apiKeys: { [chosen.id]: finalKey } } : {}),
        })
        props.onDone(spec)
      } else if (key.backspace || key.delete) setModelInput((v) => v.slice(0, -1))
      else if (!key.ctrl && !key.meta && ch) setModelInput((v) => v + ch)
    }
  })

  return (
    <Box flexDirection="column" borderStyle="double" borderColor="cyan" paddingX={2} paddingY={1}>
      <Text bold color="cyan">
        {props.isFirstRun ? 'Welcome to Storage Agent — Connect an AI Model' : 'Connect AI Model'}
      </Text>
      <Text color="gray">
        Keys isolated in ~/.sagent/secrets.json (chmod 600) · Ctrl+B back · Esc cancel
      </Text>
      <Text> </Text>

      {step === 'provider' ? (
        <Box flexDirection="column">
          <Text bold>Select provider (↑/↓ + Enter):</Text>
          {MODEL_PROVIDERS.map((p, i) => (
            <Text key={p.label} color={i === provIdx ? 'cyan' : undefined} bold={i === provIdx}>
              {i === provIdx ? '❯ ' : '  '}
              {p.label} <Text color="gray">— {p.desc}</Text>
            </Text>
          ))}
        </Box>
      ) : null}

      {step === 'baseUrl' ? (
        <Box flexDirection="column">
          <Text bold>{chosen.label} — Base URL (Enter to continue · Ctrl+B back):</Text>
          <Text color="cyan">
            ❯ {baseUrl}
            <Text color="gray">▋</Text>
          </Text>
        </Box>
      ) : null}

      {step === 'apiKey' ? (
        <Box flexDirection="column">
          <Text bold>
            Enter API key for {chosen.label}
            {readUserConfig().apiKeys?.[chosen.id] ? ' (Enter to keep saved key)' : ''} (Ctrl+B
            back):
          </Text>
          <Text color="cyan">
            ❯ {'•'.repeat(apiKey.length)}
            <Text color="gray">▋</Text>
          </Text>
        </Box>
      ) : null}

      {step === 'verifying' ? <Text color="yellow">⟳ {status}</Text> : null}

      {step === 'verifyFailed' ? (
        <Box flexDirection="column">
          <Text color="yellow">! {error}</Text>
          <Text bold>[r] Edit key/URL & retry · [y/Enter] Continue anyway · [n/Esc] Cancel</Text>
        </Box>
      ) : null}

      {step === 'model' ? (
        <Box flexDirection="column">
          {status ? <Text color="green">{status}</Text> : null}
          {error ? <Text color="yellow">! {error}</Text> : null}
          <Text bold>Pick or type Model ID (↑/↓ to pick, Enter to save, Ctrl+B back):</Text>
          {discovered.map((m, i) => (
            <Text key={m} color={i === modelIdx ? 'cyan' : 'gray'}>
              {i === modelIdx ? '❯ ' : '  '}
              {m}
            </Text>
          ))}
          <Box marginTop={1}>
            <Text color="cyan">
              Model❯ {modelInput}
              <Text color="gray">▋</Text>
            </Text>
          </Box>
        </Box>
      ) : null}
    </Box>
  )
}

export function ConnectStorageModal(props: {
  onDone: (profileName: string, summary: string) => void
  onCancel: () => void
}) {
  const [savedList, setSavedList] = useState(() =>
    listSafeStorageProfiles().filter((p) => p.source === 'sagent-config'),
  )
  const [step, setStep] = useState<
    | 'manage'
    | 'provider'
    | 'name'
    | 'endpoint'
    | 'region'
    | 'bucket'
    | 'ak'
    | 'sk'
    | 'testing'
    | 'confirm'
  >(() =>
    listSafeStorageProfiles().some((p) => p.source === 'sagent-config') ? 'manage' : 'provider',
  )
  const [manageIdx, setManageIdx] = useState(0)
  const [provIdx, setProvIdx] = useState(0)
  const [name, setName] = useState('')
  const [endpoint, setEndpoint] = useState('')
  const [region, setRegion] = useState('')
  const [bucket, setBucket] = useState('')
  const [ak, setAk] = useState('')
  const [sk, setSk] = useState('')
  const [testMsg, setTestMsg] = useState('')
  const [testOk, setTestOk] = useState(false)

  const preset = STORAGE_PRESETS[provIdx]!

  const buildProfile = (): StorageProfile => ({
    name: name.trim() || preset.id,
    provider: preset.id,
    region: region.trim() || preset.defaultRegion,
    ...(endpoint.trim() ? { endpoint: endpoint.trim() } : {}),
    accessKeyId: ak.trim(),
    secretAccessKey: sk.trim(),
    forcePathStyle: preset.forcePathStyle,
    ...(bucket.trim() ? { defaultBucket: bucket.trim() } : {}),
  })

  const runLiveTest = async () => {
    setStep('testing')
    const prof = buildProfile()
    const res = await testStorageProfile(prof)
    if (res.ok) {
      const detail = res.buckets
        ? `${res.buckets.length} bucket(s) found`
        : `bucket "${res.checkedBucket}" reachable`
      setTestOk(true)
      setTestMsg(`✓ Verified in ${res.latencyMs}ms (${detail})`)
      upsertStorageProfile(prof, true)
      props.onDone(prof.name, `${prof.provider} · ${detail}`)
    } else {
      setTestOk(false)
      setTestMsg(`${res.error || 'Connection failed'}${res.hint ? ` — ${res.hint}` : ''}`)
      setStep('confirm')
    }
  }

  usePaste((text) => {
    const clean = text.replace(/[\r\n]/g, '').trim()
    if (step === 'name') setName((v) => v + clean)
    else if (step === 'endpoint') setEndpoint((v) => v + clean)
    else if (step === 'region') setRegion((v) => v + clean)
    else if (step === 'bucket') setBucket((v) => v + clean)
    else if (step === 'ak') setAk((v) => v + clean)
    else if (step === 'sk') setSk((v) => v + clean)
  })

  useInput((ch, key) => {
    if (key.escape || (key.ctrl && ch === 'c')) {
      props.onCancel()
      return
    }
    if (key.ctrl && ch === 'b') {
      if (step === 'provider' && savedList.length > 0) setStep('manage')
      else if (step === 'name') setStep('provider')
      else if (step === 'endpoint') setStep('name')
      else if (step === 'region') setStep('endpoint')
      else if (step === 'bucket') setStep('region')
      else if (step === 'ak') setStep('bucket')
      else if (step === 'sk') setStep('ak')
      return
    }

    if (step === 'manage') {
      const total = savedList.length + 1
      if (key.upArrow) setManageIdx((i) => (i > 0 ? i - 1 : total - 1))
      else if (key.downArrow) setManageIdx((i) => (i + 1) % total)
      else if ((ch === 'd' || ch === 'D') && manageIdx < savedList.length) {
        const target = savedList[manageIdx]!
        removeStorageProfile(target.name)
        const next = listSafeStorageProfiles().filter((p) => p.source === 'sagent-config')
        setSavedList(next)
        setManageIdx(Math.max(0, Math.min(manageIdx, next.length)))
        if (next.length === 0) setStep('provider')
      } else if (key.return) {
        if (manageIdx >= savedList.length) {
          setStep('provider')
        } else {
          const picked = savedList[manageIdx]!
          updateUserConfig({ defaultStorageProfile: picked.name })
          props.onDone(picked.name, `${picked.provider} (set as default)`)
        }
      }
      return
    }

    if (step === 'provider') {
      if (key.upArrow) setProvIdx((i) => (i > 0 ? i - 1 : STORAGE_PRESETS.length - 1))
      else if (key.downArrow) setProvIdx((i) => (i + 1) % STORAGE_PRESETS.length)
      else if (key.return) {
        const p = STORAGE_PRESETS[provIdx]!
        setName(p.id)
        setRegion(p.defaultRegion)
        setEndpoint('')
        setStep('name')
      }
      return
    }
    if (step === 'confirm') {
      if (ch === 'r' || ch === 'R') {
        setStep('sk')
      } else if (ch === 'y' || ch === 'Y' || key.return) {
        const prof = buildProfile()
        upsertStorageProfile(prof, true)
        props.onDone(prof.name, `${prof.provider} (saved unverified)`)
      } else if (ch === 'n' || ch === 'N') {
        props.onCancel()
      }
      return
    }

    const editField = (setVal: (fn: (v: string) => string) => void, onNext: () => void) => {
      if (key.return) onNext()
      else if (key.backspace || key.delete) setVal((v) => v.slice(0, -1))
      else if (!key.ctrl && !key.meta && ch) setVal((v) => v + ch)
    }

    if (step === 'name') editField(setName, () => setStep('endpoint'))
    else if (step === 'endpoint') editField(setEndpoint, () => setStep('region'))
    else if (step === 'region') editField(setRegion, () => setStep('bucket'))
    else if (step === 'bucket') editField(setBucket, () => setStep('ak'))
    else if (step === 'ak') editField(setAk, () => setStep('sk'))
    else if (step === 'sk') editField(setSk, () => void runLiveTest())
  })

  return (
    <Box flexDirection="column" borderStyle="double" borderColor="green" paddingX={2} paddingY={1}>
      <Text bold color="green">
        Connect Object Storage (Zero-CLI Built-In SigV4)
      </Text>
      <Text color="gray">
        Secrets isolated in ~/.sagent/secrets.json (chmod 600) · Ctrl+B back · Esc cancel
      </Text>
      <Text> </Text>

      {step === 'manage' ? (
        <Box flexDirection="column">
          <Text bold>Saved profiles (↑/↓ · Enter = set default · d = remove):</Text>
          {savedList.map((p, i) => (
            <Text key={p.name} color={i === manageIdx ? 'green' : undefined} bold={i === manageIdx}>
              {i === manageIdx ? '❯ ' : '  '}
              {p.isDefault ? '★ ' : '  '}
              {p.name}{' '}
              <Text color="gray">
                [{p.provider} / {p.region}]
              </Text>
            </Text>
          ))}
          <Text
            color={manageIdx === savedList.length ? 'cyan' : undefined}
            bold={manageIdx === savedList.length}
          >
            {manageIdx === savedList.length ? '❯ ' : '  '}+ Add new storage profile
          </Text>
        </Box>
      ) : null}

      {step === 'provider' ? (
        <Box flexDirection="column">
          <Text bold>Select storage provider (↑/↓ + Enter):</Text>
          {STORAGE_PRESETS.map((p, i) => (
            <Text key={p.id} color={i === provIdx ? 'green' : undefined} bold={i === provIdx}>
              {i === provIdx ? '❯ ' : '  '}
              {p.label} <Text color="gray">— {p.endpointHint}</Text>
            </Text>
          ))}
        </Box>
      ) : null}

      {step === 'name' ? (
        <Box flexDirection="column">
          <Text bold>Profile name (e.g. prod-r2, oss-hz) · Ctrl+B back:</Text>
          <Text color="green">❯ {name}▋</Text>
        </Box>
      ) : null}

      {step === 'endpoint' ? (
        <Box flexDirection="column">
          <Text bold>Endpoint URL ({preset.endpointHint}) · Ctrl+B back:</Text>
          <Text color="green">❯ {endpoint}▋</Text>
        </Box>
      ) : null}

      {step === 'region' ? (
        <Box flexDirection="column">
          <Text bold>Region (default {preset.defaultRegion}) · Ctrl+B back:</Text>
          <Text color="green">❯ {region}▋</Text>
        </Box>
      ) : null}

      {step === 'bucket' ? (
        <Box flexDirection="column">
          <Text bold>Default bucket (optional — Enter to list all) · Ctrl+B back:</Text>
          <Text color="green">❯ {bucket}▋</Text>
        </Box>
      ) : null}

      {step === 'ak' ? (
        <Box flexDirection="column">
          <Text bold>Access Key ID · Ctrl+B back:</Text>
          <Text color="green">❯ {ak}▋</Text>
        </Box>
      ) : null}

      {step === 'sk' ? (
        <Box flexDirection="column">
          <Text bold>Secret Access Key · Ctrl+B back:</Text>
          <Text color="green">❯ {'•'.repeat(sk.length)}▋</Text>
        </Box>
      ) : null}

      {step === 'testing' ? <Text color="yellow">⟳ Testing live SigV4 connection...</Text> : null}

      {step === 'confirm' ? (
        <Box flexDirection="column">
          <Text color={testOk ? 'green' : 'yellow'}>! {testMsg}</Text>
          <Text bold>[r] Edit & retry · [y/Enter] Save anyway · [n/Esc] Cancel</Text>
        </Box>
      ) : null}
    </Box>
  )
}
