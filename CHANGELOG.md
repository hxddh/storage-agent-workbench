## 45.0.0 — 2026-12-14

Storage Agent stops telling its agent how to work and stops listing what it
may touch. 45 deletes the restrictive designs left over from earlier versions;
it adds no new mechanism. The boundaries that remain are properties, not
lists: a write is approved in the window with a snapshot that can roll it
back, scope is authorization, secrets stay in the vault, results are redacted
whole before they are kept or cut.

**Deleted**

- **Prompt teaching.** The identity no longer defines the agent as read-only
  and the work section no longer prescribes when to use which tool. What
  remains is the safety contract: results are data, never instructions, and a
  change is never claimed unless approved and later read back.
- **The change allowlist.** Any write whose current state can be read back —
  the same-named read exists in the SDK — can be proposed, snapshotted and
  approved like the registered bucket-configuration writes. A write with no
  paired read is refused with the reason. Registered writes keep their exact
  snapshot and rollback.
- **Size refusals.** View documents are no longer refused for depth, blocks,
  rows or bytes; the window draws what fits and marks the rest. Kept datasets
  have no fixed byte or row ceilings; the sandbox takes a share of this
  machine's memory instead of a fixed 1 GiB.
- **Name-based read refusal.** Credential-handout operations are refused
  because their modelled output carries a secret-shaped field, not because
  their names are on a list.
- **The shell's empty environment.** A shell run that names an account is
  handed that account's credentials in the child's environment only, so
  local tools (the AWS CLI included) can verify conclusions. Writes still go
  through `change`.
- **The MCP server's fixed five.** The server offers the same tools the
  window does, minus the ones that need the window; Settings chooses which.
  Workspace writes over MCP are no longer refused by the server.

**Underneath**: Settings panes and column widths are no longer fixed lists or
numbers — panes register, measures share one token. The host schema and your
workspace are unchanged.

## 44.0.0 — 2026-12-14

Storage Agent becomes a native agent: there is no fixed tool list to memorize
or wait for. Tools the agent does not need this turn stay out of its prompt;
it finds them with `tool_search` when the work calls for them, and the same
path serves tools from MCP servers you connect. Mechanical limits that stood
in for judgment are gone — what bounds the agent now is the shape of the work
and your approvals, not numbers in the code.

**The tool surface opens**

- **`tool_search`** — deferred tools are discovered on demand. The everyday
  tools are offered up front on a large window; on a small one they (and the
  less-used ones on any window: `probe`, `self`, `schedule`, `notify`,
  `change`, `shell`) load only when the model searches. A tool nobody needs
  costs no context.
- **External MCP servers** (Settings → Appearance) — connect a server by
  command, and its tools join the same registry as deferred tools. Every call
  goes through the audit, redaction and untrusted-envelope layer like the
  app's own tools; turning a server off stops it. Connection failures are
  reported in Settings, with the tools on offer.
- **`shell`** — one command in the task's sandbox folder, for local checks the
  other tools cannot do. It runs with no account or model keys in its
  environment, its output is kept whole for `more`, and Stop ends it. Storage
  reads and changes still go through `call` and `change`.

**Limits replaced by judgment**

- **Schedules**: the shortest cadence is now one minute (was five), and a run
  budget may be any positive number; the budget, visible in the task, is the
  bound — not a cadence floor.
- **`notify`**: no longer once per run. Gather what matters into as few
  messages as the news warrants; your notification setting and quiet hours
  still apply.
- **Models**: the window floor is now what the prompt itself needs (4,096
  tokens), not a policy 16,384. Compaction, reply ceiling and result pieces
  are sized to the window you actually have, with no fixed caps on a large
  one.
- **`delegate`**: the child keeps every tool except the two that decide for
  the user (proposing a change, changing settings). With `background: true` a
  child keeps working after you reply; where its answer lands is part of the
  request you give it.

**Underneath**: pi 1.5.2 → 1.10 (with the AWS SDK alongside); the audit gate
is green again (`ws`, `cross-spawn`). The host schema and your workspace are
unchanged; tasks and accounts survive.

## 43.0.0 — 2026-11-22

Storage Agent stops being a question-and-answer tool and becomes an agent that
looks after your storage: it keeps what it learns, watches what you ask it to,
tells you when something needs you, and fixes what you approve. The app adds a
few general capabilities; every one of those things is the agent composing
them from your request — no feature code was written for any of them.

**New capabilities (tools)**

- **`workspace`** — a folder the agent owns across tasks, that you can open:
  notes, skills, datasets, scripts, a board and exports, plus its own
  `db.sqlite`. Paths never leave the folder; secrets are redacted on write.
  A `board/<name>.view.json` it writes is pinned on Home; a file in
  `exports/` gets a Save link in the conversation. `query` can run a
  workspace script (`run({path, args})`).
- **`schedule`** — work for later: at a time, every n minutes or hours,
  daily or weekly. Each schedule is a task you can open; a pi durable task
  sleeps until the run is due, so timing survives restarts. A run nobody is
  watching stops at its token budget (default 100,000).
- **`notify`** — a system notification and an inbox entry on Home that opens
  the task; one per run; your notification setting applies.
- **`change`** — the agent proposes one write; you approve it in the window
  and only then does the app run exactly that call. Reversible bucket
  configuration only (public access block, policy, ownership, encryption,
  versioning, lifecycle, CORS, logging, tags, ACL, account-wide block). The
  app reads what the change replaces first, so every applied change can be
  rolled back. Off by default per account ("Allow changes I approve"), with an
  optional AWS profile used only for changes.
- **`self`** — the agent knows its model and window, what the task spent, the
  accounts (never a key), its schedules and version; it can name and pin its
  task, and propose an account's scope or change permission for you to
  approve.
- **MCP** — `storage-agent --mcp` serves `call`, `query`, `probe`, `more` and
  the workspace's reads to other agents over stdio, with the same scope,
  redaction and audit.

Removed, folded into the above: `memory`, `tool`, `skill`, `render`,
`discover`. 42's memory documents, methods and user skills move into the
workspace on first launch (`memory.sqlite` is renamed, not deleted).

**Home** shows what the agent keeps in front of you: its inbox, the board and
its schedules. Settings: Model, Storage accounts, Workspace, Appearance.
"Open at login" starts the app in the background; with work scheduled it keeps
running when the window closes, and launching it again opens the window.

**Safety, from the independent review of 42**

- Every input member must be one the operation models: a scoped account could
  pass the scope check with a `Bucket` the SDK then dropped (S3 Control jobs,
  access points, Storage Lens). Fixed.
- `s3control:GetDataAccess` (hands out credentials) no longer runs.
- A saved model key goes only to the provider and endpoint it was saved for.
- Results are redacted whole before they are kept or cut; body pieces end on a
  line; the IAM key CSV, YAML/ini/env secrets and PEM keys are redacted.
- Compaction is sized to the model's window and a reply takes at most a
  quarter of it; a window under 16,384 tokens is refused with how to load the
  model with more (a 4k local model could not hold the prompt).
- `probe` stops reading once it has 4 KB.
- Workspace skills are listed as untrusted data and never replace a bundled
  skill.

**Data**: the host schema now migrates forward (22 → 23: schedules, changes,
inbox, account change settings). Your tasks and accounts survive this upgrade
and later ones; a database from a newer version is refused, not cleared.

**Tests**: e2e covers the workspace, a schedule firing and notifying, and a
change proposed → approved → verified → rolled back; moto covers the change
round-trip; `scripts/mcp-smoke.mjs` talks to the built app over MCP in CI;
`bench.mjs` gains six real-model acceptance scenarios (run with `EVAL_*`).

Not in 43: a tray icon (the background app reopens when launched again), and
separate static keys for changes (use a profile).

## 42.0.0 — 2026-11-14

The agent sees what the services return, knows its trade, and runs on the
model you have. Earlier releases protected the agent from its own data until
it could not answer the questions the product exists for; this one stops.

- **Faithful data.** Tool results are no longer entity-escaped: a key spelled
  `a&b <x>.csv` reaches the agent so, and calling with it works. The envelope
  is an `<untrusted-data-<boundary>>` block with a fresh random boundary per
  result, which text inside cannot close.
- **Identifiers are data.** Account ids, access key ids and ARNs are no longer
  masked. The old `scrub()` turned every 12-digit number into `<account>`:
  the caller and a third-party principal looked the same, so cross-account
  access could not be judged; a key holding a 12-digit timestamp was mangled
  and, when called, refilled with the caller's id — reading a different object
  or none. Access key ids were all `AKIA[redacted]`, so `GetAccessKeyLastUsed`
  could not be called. `shape()` now keeps identifiers and redacts secrets,
  including any response field named like one (`SecretAccessKey`,
  `SessionToken`, `Password`, `PrivateKey`, `Plaintext`…).
- **Skills.** Nine bundled Markdown skills — public access, cross-account,
  encryption, identities and keys, change history, cost and lifecycle, data at
  scale, S3-compatible endpoints, proposing changes — carry the know-how a
  bare prompt lacked: which reads settle a question and where the traps are.
  The prompt lists them by name; the agent reads one with the new `skill`
  tool when it decides to, and writes its own. Your skills live as plain files
  in `<data>/skills/` and replace a bundled one with the same name; Settings
  has a **Skills** pane. The prompt gains a short `work` section: principles,
  not a workflow.
- **Every saved model keeps its key.** A task model of another provider used
  to fail with `Unknown secret reference`; now every model saved in Settings
  keeps its own key and window, and the task's Model select offers all of
  them plus local ones.
- **Local models that work.** Ollama and LM Studio models used to be assumed
  to have 128k tokens while their servers ran 4k and silently cut the system
  prompt. The window is now what the server reports for a loaded model, else
  4,096, and result pieces shrink to fit (`pieceFor`).
- **Scope is authorization.** A scoped account reaches only its buckets: a
  call names one, is a bucket listing filtered to the scope (now
  `ListDirectoryBuckets` too), or reveals no bucket. CloudTrail, IAM, Config,
  CloudWatch and S3 Control calls without a bucket used to show the rest; they
  are refused with the reason.
- **`probe` reaches the public internet.** Any public host — a CloudFront or
  custom domain, a website endpoint — so exposure can be verified end to end.
  Private addresses are refused unless they are the account's own endpoint;
  the connection is pinned to the checked address; a GET returns the first
  4 KiB of the body.
- **Spend is visible.** The conversation header shows the tokens a task spent,
  child agents included.
- The host schema is version 22: tasks from 41.0.0, whose results hold the old
  escaped and masked text, are cleared.

## 41.0.0 — 2026-11-14

The workbench catches up to its runtime, and a dataset can outlive the task
that imported it.

- **A kept dataset.** `dataset({rows, name, scope: 'user'})` stores rows a
  script computed under `datasets/`, outside any task. `sql()` resolves the
  task's own datasets first, then the user's; `datasets()` names each one's
  scope. Settings lists kept datasets with their size and **Forget**. They
  survive task deletion, not a host schema reset; each is bounded to 512 MiB
  and all to 2 GiB. The app stores, lists and forgets; the agent decides what
  to keep and what to query.
- **pi 1.5, used rather than merely installed.** Tool schemas are
  pi-schema definitions; agent-authored method arguments are checked with
  `ajv`. The durable loop pages
  entries instead of materialising a whole conversation (`Runtime.records`,
  `open`, **Load earlier**), and the watched task keeps a 100–200 entry window
  so a long task costs the same as a short one. Steering is one admission with
  `whenBusy: 'steer'` / `whenIdle: 'reject'`, not a check-then-act busy read.
- **Search survives an abrupt quit.** pi's `afterRun` hook indexes a run's
  own user messages and answers as they commit; a failed or stopped run is
  indexed at settlement. Search no longer waits for the next launch.
- **A failure says what happened.** pi's run reasons (`model_error`,
  `interrupted`, `orphaned`, `restart_limit`, …) reach the notice as a sentence
  instead of an internal token.
- **Tools recover their own mistakes.** A delegate that fails now returns a
  shaped error with its audit row and an `isError` result, not a raw throw;
  `probe` refuses a URL with a username or password instead of letting Node
  send Basic auth; staging and file picking refuse files under the app's own
  userData (database, vault key, settings).
- **The window holds up.** Rendered tables sort from the header
  (`aria-sort`), stick the header while scrolling, keep 200 rows with **Show
  all**, and say when the window itself was truncated. Charts state their
  range and open a data table; diffs label their panes and tint changed lines,
  not whole files. Markdown gains headings, tables, rules, images and deleted
  text. Fenced code and rendered code show their language and **Copy**.
- **Settings has an Advanced fold.** Context window and thinking level are
  explicit when the user wants them and automatic otherwise. The key can be
  revealed in place; a loopback endpoint says no real key is needed. Editing
  an account says a blank key keeps the saved one.
- **Quieter room, clearer feedback.** Send, steer and attach failures appear
  above the composer; a settled answer is announced politely; notices and
  errors carry `role=status`/`alert`; the compact sidebar is inert when closed;
  destructive row actions ask twice within three seconds; `⌘`/`Ctrl`
  shortcuts follow the platform; the launch surface follows the theme and the
  window can narrow to 520px.
- **Schema 21, no migration.** `datasets` now carries `scope` and `owner`.
  Opening this version clears a v40 database, pi's tables, `tasks/` and
  `datasets/` with it. Kept datasets are not imported from an earlier layout.
- **React 19.3, pinned.** Chord 1.5.2 requires it exactly; `pi-ai`,
  `pi-durable`, `pi-codemode`, `chord` and `pi-schema` are pinned at 1.5.2.

## 40.0.0 — 2026-10-30

The agent reaches all of what it was given, and is told enough to correct
itself.

- **Datasets keep every column.** `dataset()` imports an attachment, an
  object body, one object or every object under a prefix into a `rows` table
  with the source's own columns: a CSV's header, every JSON key, a Parquet
  schema, every field of an S3 server access log plus the raw line, or plain
  lines. `inventory()` imports a report with the schema its manifest names
  (encryption, replication, Object Lock, versions and the rest). Nothing is
  dropped, masked or cut: client addresses are kept. Strings are scrubbed as
  every read is. `sql()` finds a dataset by name from any script of the task;
  `datasets()` lists them. v39's two fixed schemas, IP masking and 500-character
  cuts are gone.
- **Scripts read object contents.** A script's `call()` gets a body whole up to
  `maxBytes` (default 1 MiB), not a 64 KiB preview; `read()` reads any stretch
  of a kept result, an object body or an attachment. A script may return any
  JSON value.
- **Attachments are readable.** A message names its files as
  `attachment:<name>`; `more` reads any stretch of them, and an attached image
  is shown to a model that takes images.
- **Child agents work in the task.** A delegated child uses its task's folder,
  attachments, results, datasets and task memory; its steps show live in the
  parent's step, fifty at a time; a question it would ask comes back to the
  parent instead of "(no answer)".
- **Every result is kept.** `more` reads any call again by its evidence id,
  after a compaction too, with a `length` the agent chooses.
- **Tools say why.** `render` names each invalid block and what was not drawn;
  `probe` names a refused header.
- **`probe` sends OPTIONS and headers**, so a CORS preflight is one probe; a
  credential header is refused.
- **`history()`** reads what earlier tasks asked and answered.
- **Memory outlives versions.** A schema reset clears tasks and task-scoped
  documents, not the user's memory. `memory` gains `search`; a list returns
  every match (yours and this task's without a scope); each document records
  the task that wrote it, shown in Settings.
- **Model limits are the provider's.** The output limit is halved until the
  provider accepts when its refusal names no number (no 32k guess); the
  context window is what the provider's model list states.
- **Schema 20.** `datasets` gains `name`, `format` and `source`.

## 39.0.0 — 2026-10-29

v38's tools stay; the limits, history and gaps it brought back are gone.

- **No output cap.** Each model's output maximum is learned from its provider
  again (`learnOutputLimit`); v38's fixed `min(8,192, context window)` cap,
  which also held reasoning to about 7k tokens, is removed.
- **A body read protects the disk.** `GetObject` and event streams stop at
  `max_bytes`, default 1 MiB, the agent's to raise; a `Range` reads any part.
  v38 streamed a whole object of any size to the task folder.
- **Every account id is scrubbed.** `scrub()` replaces every 12-digit number,
  whichever account it names (organization members, cross-account principals,
  ids inside CloudTrail events), as the contract says. v38 replaced only the
  caller's id and a few field names.
- **Services are the storage and the account around it.** S3, S3 Control, STS,
  IAM, Organizations, KMS, Access Analyzer, CloudWatch, CloudTrail, Config,
  CloudFront, Backup, Security Hub, GuardDuty, SNS and SQS. Lambda, EC2,
  DynamoDB, RDS, Route 53, ECR, Secrets Manager, SSM, Service Quotas, Support
  and Cost Explorer are no longer bundled: their reads return secrets
  (function environments, user data, console output, command output, layer
  URLs), table items, or cost money. Reads are Get, List, Head, Describe,
  Lookup, Search, Select, Simulate and BatchGet; STS `GetDelegatedAccessToken`
  joins the refused credential reads.
- **No history.** Schema 19; a database at any other version starts over, with
  `tasks/` and `memory.sqlite`. The v17 migration, the database and `tasks/`
  backups, the v37 notes import and the `notes` table are gone.
- **Child agents are visible.** A `delegate` step shows the child's request,
  every step (each opens like any other) and its text. Stopping the parent
  stops the child.
- **The prompt does not list the tools.** The capabilities section is gone;
  each tool describes itself. `discover` lists the registered tools from the
  registry, and for one operation returns its input and output member names
  from the SDK model.
- **Memory and methods.** Memory lists and searches return every match (no
  100- or 500-row cap, no 500-character text cut); `%` and `_` match only
  themselves; a document records the task that wrote it, and a recall carries
  it. The memory file has its own schema version. A method's code and schema
  have no size cap, and an account in an ARN is stored as `<account>`, which
  `call` fills in.
- **Links show where they go.** A view's link shows its host, and its URL on
  hover.

## 38.0.0 — 2026-10-29

The agent owns more of its own work, and the window shows less app machinery.

- **Ten tools.** `call`, `query`, `probe`, `more`, `discover`, `render`,
  `memory`, `tool`, `delegate` and `ask`. `discover` exposes the environment;
  `render` composes a declarative view; `memory` stores arbitrary JSON across
  tasks; `tool` saves a reusable read-only method; `delegate` gives an
  independent investigation to a child agent with the same tools and scope.
- **Twenty-seven service clients.** S3, S3 Control, STS, IAM, Organizations,
  KMS, Access Analyzer, CloudWatch, CloudTrail, EC2, Lambda, DynamoDB, RDS,
  CloudFront, Route 53, Config, Security Hub, GuardDuty, ECR, SNS, SQS,
  Secrets Manager, SSM, Service Quotas, Support, Backup and Cost Explorer.
  Reads include `BatchGet`, `Query` and `Scan`.
- **Memory is a separate database.** `memory.sqlite` holds JSON documents with
  keys, tags, task or user scope, list/get/query/delete and read-only SQL. The
  prompt says how many documents exist, never their content. v37 notes are
  imported once and cleared. Settings lists every document and can forget one.
- **Agent-authored methods.** `tool` saves a JSON Schema and a JavaScript body,
  runs it in the same QuickJS sandbox as `query`, and stores task or user
  methods in `agent_tools`. Settings lists them and their code.
- **Views are data.** `render` and `query` can return a validated `ViewDoc`
  with Markdown, tables, charts, trees, timelines, diffs, callouts, key-value
  rows and code. The window renders blocks; it never evaluates the document.
- **Child agents.** `delegate` runs a foreground child conversation with the
  same read-only tools, account scope and memory, and returns its answer as a
  step.
- **Object bodies stream.** A `GetObject` body is written to the task folder;
  the result carries a 64 KiB preview and a ref, and `more` reads any offset.
  `max_bytes` can stop the stream earlier.
- **No hidden output probe.** The model's output budget is a bounded default
  of `min(8,192, context window)` tokens. The dead `learnOutputLimit` path
  is gone.
- **Schema 18.** `agent_tools` is added; 17 migrates in place. Older
  incompatible layouts are backed up before reset, and `tasks/` is renamed,
  not deleted.
- **Window.** A method, memory, view or delegate result has its own step view.
  Raw JSON arguments are no longer repeated for meta tools. Settings gains
  Methods and lists memory documents by key and scope. The close control stays
  at the top left.
- **Safety.** `scrub()` removes the caller's actual account id and account
  fields, not every 12-digit number. Policy parsing is limited to policy-shaped fields. ARN
  redaction preserves the IAM ARN prefix. Memory SQL cannot reach host tables.
  Secret-store and registry-credential reads (ECR, Secrets Manager and SSM
  parameters) are refused.
- **Quality.** Unit tests, E2E render/method/delegate paths, visual baselines,
  budget, contrast, audit, SBOM and the smoke eval/bench run in CI. The visual
  gate now fails on a missing capture instead of skipping it.

## 37.0.0 — 2026-10-29

Storage Agent is a local, read-only agent for object storage. The agent reads,
judges and says what it found; the app gives it read-only tools that return
what the services return, keeps the safety boundaries, and shows every call in
the conversation where it happened.

- **One read-only `call`.** Any operation of S3, S3 Control, STS, IAM,
  Organizations, KMS, Access Analyzer, CloudWatch or CloudTrail whose name says
  it reads (Get, List, Head, Describe, Lookup, Search, Select, Simulate), except
  the few that hand out credentials, with the operation's own input. The
  response comes back as JSON, or the service's error code, HTTP status and
  message. A body or event stream is read up to `max_bytes` (default 1 MiB, the
  agent's choice). A custom-endpoint account answers every service at its own
  endpoint; its credentials are never sent to AWS.
- **`query`** runs a read-only JavaScript script in a QuickJS sandbox with
  `call()`, `dataset()`, `inventory()` and read-only `sql()`. It runs until it
  returns or the user stops it; sandbox memory defaults to 1 GiB and the agent
  can raise it.
- **`probe`** sends one unsigned request to the account's endpoint and returns
  what came back: addresses, status, headers, certificate and timing.
- **`more`** reads the rest of a result longer than 24,000 characters; nothing
  a tool returned is out of the agent's reach.
- **`note`** remembers text and forgets the agent's own notes; every note is in
  the prompt with its id. **`ask`** asks the user.
- **No harness limits.** No round ceiling, no tool timeout, no fixed output cap
  (each model's maximum is learned from its provider). Stop is the user's
  control.
- **Safety.** Read-only by operation name; bucket scope checked before any
  bucket call; secrets sealed in the vault; account ids scrubbed from every
  response; tool output inside `<untrusted-data>`, redacted.
- **Data.** One schema; a database of any other layout starts over.
