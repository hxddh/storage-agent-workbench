# Changelog

## 71.0.0

The agent looks things up itself, tries its plan before you see it, and finishes what it started.

### Agent

- **It asks in SQL.** Buckets, their settings, rules, sizes per day, goals, what happened, past changes and found objects are read-only tables. One question covers every bucket of every connection. What is not known is empty and never counts as "no".
- **It tries a plan first.** The same checks, effects, risks and goals as a real proposal, but nothing is stored and nobody is asked.
- **One step for many buckets.** A step can name its buckets with a query, up to 1,000, instead of 20 single steps.
- **One matter, one task.** Longer work has a list of steps you can see. It waits until a change is done, however long that takes, checks the result and reports. Close the window in between, and **Continue** goes on from there. Every write still needs your yes.
- **Answers you can use.** A list comes as a table: sort it, open a bucket or file, tick rows and say what should happen to them.
- It knows today's date, and its results take less room in the conversation.

### For other agents (MCP)

- The same tables, trials and steps for many buckets. `inspect_storage` has the operation `query`, which replaces `overview`, `goals` and `news`. `changes` is now about one change, by its `changeId`. Look for changes in the table `changes`.

### Fixed

- **Files could be lost** when you took the copy step out of a plan that then deletes the originals. Both go together now.
- **What waited for you disappeared when an access key was renewed.** It stays now, when the same connection shows the same buckets.
- **Alibaba Cloud buckets were called public** although Block Public Access of the bucket was on.
- **A goal said "met" while the audit said "critical"** about the same bucket. The audit now calls a missing Block Public Access medium while nothing is public, and a public policy that is blocked is a note. `--fail-on high` no longer stops for those two.
- A large loss of data was shown as your own cleanup when a change of yours explained only a small part of it.
- A deny rule about one bucket or connection no longer blocks questions about all of them. What it covers is left out, and the answer says so. A rule about one kind of read, such as `bucket_config` or a folder, also holds for the tables that say the same.
- The Delete key did nothing after a dialog was closed.

## 70.0.0

The first page starts with what happened to your buckets since you last looked.

### What changed

- **Settings that were changed somewhere else**: a bucket that is public now, a new or tighter deletion rule, a rule that is gone, encryption or versioning that is off. For every bucket, also without a goal. Put it back after the usual confirmation, make it a goal, or say that it is fine.
- **Buckets that are new or missing, and sizes that jumped** by half or fell by half, from 10 GiB on.
- **Whether a rule worked**: a change that added a deletion rule compares what it was to delete with how the size went. If it has not fallen after a week, the first page says so.
- What you change here is not listed: it is under Changes. Who changed something elsewhere, and exactly when, is not known. The app only compares when it is open, and the first look only remembers how things are.
- It reads settings and monitoring, and never lists objects.

### Agent

- The agent and MCP read the same with `inspect_storage news`, say what matters first, and propose one plan that puts settings back. The result of older rules is in `changes`.

### Also

- **Storage cost a month** for every bucket on the first page. A price that was not checked has a `~`, and one that is not known, as for Baidu Cloud, is unknown.
- A deny rule about one AWS connection also holds for another key of the same account, when AWS says whose key it is.
- A plan that undoes several settings at once is checked against your goals as a whole.

### What 69.0.0 broke works again

- **Right numbers and results**: Tencent Cloud totals say so when one storage class cannot be read, instead of leaving it out. A move whose delete answer was lost is not reported as failed. A bucket that was fixed through one connection meets its goal also when another connection reaches it. Ordinary decimals in JSON are no longer called too long.
- **Nothing in the way**: changes can be undone after the access key was renewed, one object can be copied to several places at once, and a deny rule for one account no longer stops another account of the same cloud.
- **Scans go on**: an analysis, audit or search for deleted objects keeps running while you look at another page or change something else.
- **Text**: secrets are still hidden from the agent in settings files, but code and prose that only mention a token or a password stay readable.
- A change that runs while the computer sleeps is not shown as interrupted.

Also changed in 69.0.0, and not said there: MCP servers no longer get the cloud keys of your environment, so put a key that one needs under `env` in `mcp.json`. `sagent undo` and `sagent goals remove` need a terminal, and `sagent doctor --live` fails when the model does.

## 69.0.0

A full-stack reliability, security, and craft hardening release across the engine, write kernel, multi-cloud drivers, web workbench, macOS desktop app, and release pipeline.

### Security & runtime

- **Strict SSRF and policy hardening**: blocked IPv6 link-local `fe80::/10`, IPv4-mapped/NAT64 IPv6, COS host placeholder injection, and overly wide IPv4-mapped IPv6 CIDRs (`< /104`) in policy evaluation.
- **Safer downloads, redaction, and subprocesses**: fixed 1-byte gzip stream peeking in ZIP downloads, hardened secret redaction patterns (OpenAI/Anthropic/GitHub/Bearer/PEM), hardened SQLite file permissions (`0600`) and connection limits, and fixed `eval-access.mjs` malformed CIDR / empty SCP / access-point policy evaluation.
- **Risk detection**: KMS-to-AES256 encryption downgrades and >24h GET share links are now flagged as risky before execution.

### Write kernel, goals & multi-cloud drivers

- **TOCTOU & concurrency safety**: re-validates Goal Guard constraints at apply time, verifies lock heartbeat freshness, cleans up stale locks reliably, and fixes rollback handling for failed or partial plans.
- **Goals & canonical identity**: escaped regex metacharacters in dotted bucket names, guarded invalid dates in growth calculations, and hardened canonical bucket identity matching across AWS, OSS, COS, and BOS.
- **Drivers & monitoring**: fixed BOS region caching and redirect retries, improved Tencent Cloud Monitoring error handling, and hardened S3/OSS/COS pagination, upload abort, and lifecycle/encryption round-trips.

### Agent, engines & workbench UI

- **Agent & MCP**: sequential early steer delivery, clickable pending-approval badge when the Agent sidebar is collapsed, localized approval reasons and Lakehouse diagnostics, and stricter tool/SQL guards.
- **Finder-grade UI & lifecycle**: scoped unsaved-draft prompts so independent views do not collide, paused/aborted hidden view scans and polling, eliminated 1-frame stale flashes when switching buckets, used `useLayoutEffect` in dialogs so `Escape` never misses a frame, added `bos://` URI navigation across the command palette and Markdown, clamped context submenus to viewport bounds, and upgraded type-ahead cycling.

### macOS desktop & release CI

- **Hardened Tauri shell**: enabled an explicit Content Security Policy, removed `disable-library-validation`, restricted `reveal_in_finder` strictly to session-tracked downloads, sandboxed the audit-report window's navigation/popups/downloads, strengthened loopback host checks against IPv6/legacy IPv4 bypasses, serialized `window-state.json` updates with a mutex and unique temp names, isolated sidecar process groups for clean shutdown, and added ephemeral port fallback.
- **Menu polish**: aligned the English tab label to `Guard` and switched the Inspector shortcut to `⌘I` / `Ctrl+I` to avoid DevTools collisions.
- **Release gate**: added headless Apple keychain partition configuration for codesigning and gated GitHub Releases on real MinIO + Versity Gateway server tests.

## 68.0.0

Files work as they do in Finder, and everything is faster.

### Before you upgrade

- **Not tested by us with a real cloud account, a real AI model or on a real Mac.** Tested against real MinIO and Versity Gateway servers and simulated clouds. `scripts/check-cloud.mjs` tries a version on a test bucket of a real account, and `apps/desktop/MAC-CHECKLIST.md` lists what to try in the Mac app.
- **A click now chooses a file or folder, and a double click or Enter opens it.**
- **A size goal only warns.** It no longer stops uploads and copies, because the provider's number is a day old.
- AWS keys found on this computer are no longer used unasked. The workbench offers them, and you decide. The command line uses them as before.

### One selection

- What you click is what is shown, and what the menus, the keyboard and the agent act on.
- Arrows move and show each file, typing jumps to a name, `Home` and `End`, `F2` renames, `⌘Z` takes the last change back.
- Rows are 28 pixels instead of 46, columns stay in line, and the count and progress are in a bar at the bottom. No more boxes in boxes, one accent colour, no text below 11 pixels.
- The sidebar holds the first page and your buckets. Files, Insights and Governance are in the toolbar, with back and forward.
- Without an AI model, "Ask Agent" is not shown everywhere. Data lake is shown where there is a table.

### Files

- **Rename, move and delete whole folders.** The number of objects and their size are shown first. A move deletes an original only after its copy was checked, and replaces nothing.
- Up to 20,000 objects in one change. For more, a lifecycle rule is suggested.
- **Download several files or a folder** as one zip. The upload button takes folders.
- A copy or move lets you pick the bucket and folder.
- A folder that is not read to its end says so, for its count, for sorting and for "select all". There is one search field.

### Faster

Measured with 80 ms to the storage server:

| | Before | Now |
| --- | --- | --- |
| A folder you have seen | 125 ms, from the top | 25 ms, where you left it |
| 50 small uploads | 18 s, the first 5 s silent | 5 s, progress at once |
| The end of 20,000 files | 99 clicks on "load more" | 3 s of scrolling |
| The text of a file | 210 ms | 127 ms |
| The list on the first page | 1.65 s | 0.3 s |

### Put right

- **When a goal is loosened or removed, the rules it had written stayed and went on deleting.** They are listed, and can be taken away in one step.
- Undo no longer gets stuck behind a goal or a later change.
- Renaming or replacing a connection no longer switches off its goals and exceptions. They follow the bucket, and never move to another account.
- Two changes can no longer write the same object at the same time.
- The audit counts public buckets as serious, and reads the setting of the whole AWS account.
- AWS: a new bucket is created in the region of the connection, and typing the usual address no longer breaks other regions.
- OSS: a custom domain works, which new accounts need. BOS: the bucket is part of the address.
- MinIO: encryption without a key service and storage classes that do not exist are no longer suggested.
- COS: files over 5 GB. No endless waiting when the network is gone.

### Agent

- The model is chosen from the list your provider gives, not from one that gets old.
- It finds objects by age, size, type or name, and its proposal is about exactly those.
- Its overview of a bucket list has totals and estimated cost, and is not cut at 50.
- Long conversations no longer get stuck, and repeated text is cached where the provider can.
- It can propose to move, rename or delete whole folders. Your deny rules see every object in them.

### Mac app

- A complete menu in your language, acting on what is chosen.
- It asks before it quits while something runs or an edit is not saved, shows progress in the Dock, tells you when a long job is done, and opens where you left it.
- "Show in Finder" and following the system's dark mode were refused before. They work now.

## 67.0.0

One plan for a hundred buckets that you can read, approve and take back. No new pages and nothing new to learn.

### Before you upgrade

- **Not tested by us with a real cloud account or a real AI model.** Tested against real MinIO and Versity Gateway servers, and against a simulated account with 121 buckets at AWS and OSS. `scripts/check-cloud.mjs` tries a version on a test bucket of a real account.
- `sagent audit` looks at every bucket, not only the first 100. A check in CI that passed can now find more, or take longer.
- The agent reads goals and audits grouped by reason. Your own scripts that use the MCP server get the groups too.

### Read a plan

- **The same change in many buckets is one entry**, with a list of the buckets. Each of them can be taken out.
- **How much is deleted soon is said before you approve:** how many objects are older than the limit, their size, and the five buckets with most of it. It says "at least" when not everything was counted, and says so when only an upper limit is known or nothing could be counted. Old versions are named, but never counted.
- **Buckets that are public now come first** and are counted on their own, on the first page too. The others only lack protection.
- Buckets that do not have the folder the goal is about are named together and left out with one tick.
- A plan for many buckets prepares and runs several at a time, shows how far it is, and its window can be closed meanwhile.

### Take it back

- **Undo one bucket of a plan, or all of it**, and make it an exception of the goal or remove the goal in the same step.
- Before, such an undo was refused until you had changed the goal yourself, and only after reading every bucket. It is said at once now.
- After a crash, the steps that had finished can be undone.

### The agent sees everything

- With many buckets, goals were cut out of its answer. Every goal is there now, with its buckets grouped by reason.
- One step covers every bucket that does not meet a goal, up to 1,000.

### Judged and written right

- A rule for one folder no longer makes a goal for the whole bucket "unknown".
- **"Not public" for one folder no longer blocks the whole bucket**, such as a website in another folder of it. When an access rule covers more than the goal, that is said first.
- OSS: a rule for the whole bucket and one for a folder can stand side by side.
- AWS: a bucket with lifecycle rules in the old form can get new ones.
- Two goals that do not go together, such as "keep for a year" and "old versions go after 30 days", are named, and only what both allow is written.
- A copy keeps its KMS key and redirect in the same bucket. Where access settings of an object or the encryption with a KMS key are seen to be lost, that is said, and the original is not deleted after it.
- Two windows or programs cannot change the same setting of a bucket at the same time.

### Smaller things

- A search for deleted objects that saw only part no longer says there are none.
- A click on the size or growth of a bucket opens what it is made of: old versions and folders by date that no rule deletes from.
- The sidebar shows the open bucket, and its connection stays in sight. Governance names the bucket.

## 66.0.0

Read real accounts right, and keep the goals on them. No new features to learn.

### Before you upgrade

- **Not tested by us with a real cloud account or a real AI model.** New: `scripts/check-cloud.mjs` tries a version on a test bucket of a real account and puts everything back. It is tested against real MinIO and Versity Gateway servers.
- **A connection that you add or import no longer becomes the default one.** The first one stays the default until you choose another.
- An AWS profile whose endpoint is not at AWS is treated as what it is: OSS, COS, BOS, R2 or an S3-compatible server. Such a bucket no longer gets advice that only makes sense at AWS.
- Suggestions you had put away can come back once for buckets of BOS, MinIO and connections that were taken for AWS.

### Goals hold

- **A goal could be passed by through a second connection to the same bucket**, when one of the two was imported from `~/.aws` or added as S3-compatible. OSS, COS, BOS, R2 and MinIO are now recognised by their address, everywhere.
- A server of your own on a machine or load balancer at AWS or Alibaba is not taken for the cloud's own storage.

### Read right

- **The first page failed for BOS and COS connections** when the provider gave a size that is not a whole number.
- **COS: sizes of many buckets are read together.** 76 buckets take 56 requests instead of more than 2,000, and it waits when Tencent asks it to slow down.
- BOS: sizes are averages of a day, and that is now said.
- BOS: when its own API refuses to show lifecycle rules, they are asked for over S3. Access logging is read in every form BOS answers in.
- BOS: temporary links are explained, also those that never expire.
- The connection check no longer fails because a bucket keeps no old versions.
- `~/.ossutilconfig` is read in every spelling ossutil allows, with all its profiles.

### The right connection

- The first storage you connect is opened at once, in place of the demo.
- **The agent uses the connection you have open**, also when no bucket is open, and knows which one is the default.
- `sagent --connection <name> "<question>"` works.
- Choose the default connection with a right click in the sidebar or with `sagent s3 default <name>`.

### Clearer

- Moving, copying or uploading objects to an archive class warns that they cannot be read until they are restored. An archived object says where to restore it instead of offering to try again.
- When many buckets have no size for the same reason, the first page says it once.
- A proposal with wrong fields is told which fields that step needs.
- `inspect-table`, `eval-access`, `cost` and `setup` say in plain words what is wrong, and wrong input always exits with 64.

## 65.0.0

Make data safer, make numbers right, and make the workbench behave like an app instead of a web page. No new features to learn.

### Before you upgrade

- **Not tested with a real cloud account or a real AI model.** Tested against real MinIO and Versity Gateway servers. The keyboard, menus and look were tested in Chromium, the desktop app on macOS was not tried by hand.
- **Your choice of dark or light is asked for again.** The look now follows the system until you choose. "Follow the System Appearance" in the command palette goes back to that.
- **The MCP server no longer reads local tables outside the folder it was started in.** The agent asks first, as for files.
- A retention goal that only says how long to keep something, and not when to delete it, no longer counts as looking after a folder. Such a folder is shown again under "Data without a rule".

### Data safety

- **A move could delete the only copy.** When source and destination were the same bucket through two connections, the copy did nothing and the delete that followed removed the object. Such a copy is now refused.
- A move between two S3 services stopped half way, because of a warning about settings the object never had.
- A delete that was confirmed as "can be undone" stops when the bucket no longer keeps versions by the time it runs.
- A size goal could be passed by through a second connection to the same bucket, also when that bucket was newer than the last listing.
- Deny rules in `policy.json` for a full path also apply when the path is written another way, such as `../secrets`.
- The keys inside temporary links of OSS, COS and BOS, and keys in encoded form, are taken out of what is shown and stored.
- The folder with sessions and state can only be opened by you.

### Right numbers

- SQL on CSV: a column with `N/A`, `NULL` or a space after the comma was compared as text, so `MAX` of 99 and 1000 was 99. It is a number now, and a note says how many values were counted as empty.
- An inventory no longer counts folder markers as objects.

### The workbench

- **Pages stay as you left them:** scroll position, filter, page inside a page, results and unsaved edits. Insights and Governance show the last result with its time and read again when you ask, or after something was changed.
- **The Back key of the browser** goes to the previous place instead of leaving the app.
- **Files like in a file manager:** Shift and Cmd/Ctrl click to choose, Shift with the arrow keys, Cmd/Ctrl+A for all, Delete to delete. A delete is still confirmed.
- Right click also works on folders, on several chosen files and on buckets in the sidebar. The arrow keys work in every one of these menus.
- The look follows the system. Shortcuts are written for your system: `Ctrl` instead of `⌘` on Windows and Linux.
- The sidebar can be made wider.
- Five text sizes instead of twelve, one main button on a page, a lighter shade behind dialogs.
- Errors are shown once, and more of them in Chinese.

### Fixed

- A conversation could not be continued after the program was stopped while a tool was running.
- Search finds names with accents however they are stored.
- Downloading a file stored with gzip encoding gave a file that could not be opened.
- Tools of MCP servers that answer in several pages were missing, and a server that had stopped was not started again.
- The CORS test named the origin as the reason when the method or a header was not allowed.
- Monitoring numbers and BOS requests use `HTTPS_PROXY`, and addresses with IPv6 work through a proxy.
- BOS: an access setting without a list of grants is read instead of being unknown.
- `sagent doctor --live` failed a model for a goal that was right.
- The npm package is smaller: the web files were in it twice.

## 64.0.0

Find the data nobody looks after, say how long it may stay, and let a rule do the rest. This version also makes goals hold in cases where they could be passed by, and is the first one tested against S3 servers that are not simulated.

### Before you upgrade

- **Not tested with a real cloud account or a real AI model.** New in this version: automatic tests against real MinIO and Versity Gateway servers.
- **The agent asks before it reads a local file outside the folder you started it in.** Before, it could read everything except known credential files.
- For AWS connections in China or GovCloud, suggestions you had put away come back once, and the size history starts again.

### New

- **Data without a rule.** On the first page, "Look for it" finds folders that grow by date, such as `logs/dt=2023-12-27/`, and that no lifecycle rule and no goal covers: "`logs/` piling up since 2023-12-27". The same folder in several buckets of a connection is one entry. From there you set how long to keep it, and one plan writes the rules for all buckets.
  - It lists names of folders only, with at most 60 requests for a bucket of any size, and only when you ask.
  - When a folder also holds other names, or too many to see all, only the dated names are meant, such as `logs/20*`, so a rule does not reach the rest.
  - A folder without dates in its names is counted, but nothing is claimed about it. There is no size for each folder. The dates are a hint; a rule counts from the time an object was written.
- **A size goal that is exceeded leads there.** Before, it only said that no setting limits a bucket.
- The agent and MCP clients read the same with `inspect_storage` `unmanaged`, scripts with `sagent unmanaged`.
- **`sagent doctor --live` tries the AI model** with four small tasks on demo data: does it read before it answers, does it put everything in one plan, does it state a goal exactly, does it ignore orders written in a file. It uses a few requests of your model.
- **Proxy.** Requests to AWS, OSS and COS use `HTTPS_PROXY` and `NO_PROXY`.

### Goals hold better

- What was written since the last measurement counts toward a size goal, so many small uploads can no longer pass it one by one.
- A goal also holds when the same bucket is reached through another connection.
- Goals that contradict each other are found even before the buckets are known.

### Security and privacy

- The copied result of the connection check could still hold account numbers, email addresses, names of other buckets, encoded object names and your own server address. These are taken out.
- More credential files are never read: `kubectl`, Docker, `gh`, npm, Alibaba and Tencent CLI, GnuPG, private keys.
- The workbench cannot be shown inside another website, and runs only its own scripts.

### Fixed

- **MinIO:** changing the storage class and editing a file in place failed. A cleanup goal for unfinished uploads was offered a rule MinIO refuses; it now says that MinIO does this itself.
- MinIO and R2: an edited file is only saved when nobody else has changed it, where the service supports the check.
- The filter and the print button of the exported audit report did nothing. In the desktop app the report did not open.
- SQL on a file read only its first 5,000 rows. It now reads up to 50,000, and says when there are more.
- BOS in Wuhan (`fwh`) and Hong Kong (`hkg`) is reached over http, because their S3 address has no https. Errors of BOS that are not JSON are shown with their code.
- AWS China and GovCloud count as places of their own, so two buckets with the same name are not mixed up.

## 63.0.0

Say once what must stay true about your buckets. The first page shows what does not meet it, one approval fixes it, and changes that would break it are stopped.

### Before you upgrade

- **An older version cannot open the state file after this one.** Copy `~/.storage-agent/state.db` first if you may want to go back.
- **Not tested with a real Baidu account.** Requests with a wrong key reach the real service, but no successful answer has been seen, so size, object count and access rules can still be missing. Use the connection check, and send its result if something is missing.
- **Not tested with a real AI model.** Goals can always be set with the form.
- The health score and its grades are gone, also from `sagent audit --json`. The exit codes are the same.
- `⌘1` is now the first page. Files, Insights and Governance moved to `⌘2`, `⌘3` and `⌘4`.

### New

- **Goals.** Five kinds: not public, how long to keep, move to colder storage, clean up unfinished uploads and old versions, size or growth. A goal can be limited to connections, buckets and folders, and can have exceptions with a reason. Say it to the agent or fill in a form; you confirm the exact sentence. What cannot be judged is "unknown", never "met".
- **First page.** For each goal how many buckets meet it, and below that every bucket with size, object count and growth over 30 days. Only settings and monitoring are read, never a listing of objects.
- **One plan for a goal**, for up to 100 buckets, approved once and checked again afterwards. A bucket that fails does not stop the others.
- **Changes that break a goal are refused**, whoever proposes them, and the goal is named. They are checked when proposed and again when applied.
- `sagent goals` and `sagent check` for scripts and CI. MCP clients and the agent can read goals and propose them.
- **Bucket ACLs** can be set to one of the standard values. An ACL with grants of its own is left alone.
- Suggestions of the audit can be put away. What a goal judges is no longer listed there a second time.
- **Baidu BOS over its own API, without the Baidu SDK.** Lifecycle and CORS rules can be changed, and custom access rules are read. Size, object count and trend come from Baidu Cloud Monitor, for up to 100 buckets in one request. Rules this app does not fully understand are kept as they are.
- **Connection check.** The check next to a connection, or `sagent doctor --live`, tries each read and shows what the provider answers. The result has no keys, bucket names or object names. Nothing is written.

### Fixed

- Two programs that opened a new or upgraded state file at the same moment could fail with "database is locked".
- **BOS connections saved before v62 had no bucket totals.** They were saved as "S3-compatible", and only the new "Baidu BOS" type asked Baidu Cloud Monitor. Every connection to a `bcebos.com` address now counts as BOS, without saving it again. `bj.bcebos.com` and `<bucket>.bj.bcebos.com` work too.
- **The reason was wrong.** Whatever made Baidu refuse, the page said that a permission was missing. It now shows the answer of Baidu.
- One storage class that Baidu refuses no longer hides the others.
- A key that may list buckets but not read their ACL gets totals too.

## 62.0.0

State a goal, look at one plan, approve once. The steps run in order, stop at the first failure, and the result is checked. This version also fixes the problems found in a full search of v61.

### Before you upgrade

- **Not yet tested against real clouds or a real AI model.** As with v61, tests use simulated services and a scripted model. Try it on a test bucket first.
- **Check COS connections made with v61.** With an endpoint that names a bucket (`https://media-125….cos….myqcloud.com`) or a custom domain, v61 sent every request to that bucket, whatever bucket was shown, including deletes. v62 refuses such an endpoint for other buckets.
- **Check which AI service has your key.** After switching the AI provider, v61 could send the key of the old provider to the new one. If you switched providers, replace that key.
- Keys saved for a custom AI address must be entered once more, and the browser needs the login link once more.
- `quick`, `standard` and `deep` are gone, together with every number that was estimated from a sample.
- The MCP tool `propose_change` takes a `goal` and a list of `steps`.

### New

- **Plans.** Up to 20 steps for one goal, approved once. You can take steps out before you approve. After a failure the remaining steps do not run, and the steps that were done can be undone together. The audit findings a plan was meant to clear are checked again afterwards.
- **Totals from cloud monitoring** for AWS, OSS and COS: size, object count, storage classes and trend of a bucket of any size, without listing it. Without the permission for it, the total shows as unknown.
- **Folders read exactly.** The heat map, object sizes, storage classes and largest objects are read for the folder you choose, within 1,000 requests. If that is not enough, the numbers say "at least".
- **What a lifecycle rule would do** is shown before you approve it: which objects match now, what moving them costs, and a warning when a prefix matches nothing.
- **Baidu BOS** as an experimental connection type, through its S3-compatible interface.
- MCP clients can wait for your decision on a change.

### Fixed

- An import from rclone, ossutil or COSCMD keeps the region and session token of the connection instead of assuming a region.
- An address that answers with a web page is an error. It used to be shown as a working connection with an empty bucket.
- Secrets inside files the agent reads are hidden from the model and from saved conversations in more cases, including text inside quoted strings.
- On Linux without `xdg-open`, `sagent` starts and shows its address instead of exiting.
- Uploads that take longer than five minutes are no longer cut off. An upload ends only when no data arrives for two minutes.
- When two operations need an answer at the same time, both confirmations are shown.
- When the page is closed before you answer, the change stays pending instead of counting as refused.
- When the answer to a delete, tag or new-bucket request is lost, the result is checked, and a delete in a versioned bucket can still be undone.
- Removing the last lifecycle rule is confirmed as done and can be undone. Rules with a fixed date can stay when another rule is edited.
- Restoring a single deleted object no longer reads everything below its name.
- A demo change can no longer be reported as applied by another program, where it changed nothing.
- An archived object says that it must be restored first, instead of "access denied".
- Object names, metadata and file names in Chinese and other scripts are kept in both directions.
- Files named like a folder are listed. Only empty folder markers are hidden.
- A public or shared bucket ACL shows as custom instead of private.
- The audit separates bucket settings, which are read in full, from object findings, which come from the first objects only. A score covers the settings.
- Inventory files over 64 MiB are read in parts instead of being skipped, and files that could not be read are listed with the reason.
- The Delta table status and its advice follow the same rule.
- Prices for One Zone-IA, Glacier and R2 are corrected. A class without a known price shows no amount instead of zero.
- The offline 403 check handles service control policies on several levels, and policies of the China and GovCloud partitions.
- The offline check of presigned URLs finds missing signatures and tokens and more kinds of addresses.
- Very long agent conversations continue after older results are left out, instead of failing.
- Two workbenches on one computer no longer log each other out, and the workbench can be reached through port forwarding.
- The text in the settings no longer says that keys are encrypted. They are not.

### Limits

- BOS: bucket settings can be read in part, but CORS and lifecycle rules cannot be changed. Its monitoring needs an account that may read Cloud Monitor.
- R2, MinIO and other stores report no whole-bucket totals. Read a folder, or use an inventory where there is one.
- OSS objects with `.` or `..` as a folder in their name cannot be opened or deleted here.

## 61.0.0

Every write now takes one path: propose, confirm, apply, receipt. It is shown first, stops if someone changed the data in the meantime, and is recorded.

### Before you upgrade

- **Not yet tested against real clouds or a real AI model.** Writes to AWS, OSS, COS and others were tested only against simulated services, and the agent only with a scripted model. Try it on a test bucket before you use it on data you cannot lose.
- **Connect your storage again.** v61 keeps its state in a new place, `~/.storage-agent`, and starts empty. The old `~/.sagent` is neither read nor changed. Delete it yourself once you no longer need it: it holds your old keys.
- **Changes made with v60 cannot be rolled back from v61.** If you may need one of the v60 snapshots, roll it back with v60 first.
- **`auto-edit` and `yolo` are gone.** The modes are `default` and `plan`. Everything an agent proposes waits for a person.
- **The agent and the MCP server have no shell** and no longer write local files.
- **Unknown command-line options are errors.** Scripts that passed ignored options will now fail.
- `sagent setup`, `sagent storage` and `sagent doctor --live` now exit 1 when they fail.
- `sagent audit --fail-on` exits 3 when part of the audit could not be read. It used to pass.
- A `.sagent/mcp.json` inside a project is ignored. Add trusted servers to `~/.storage-agent/mcp.json`.
- Running from npm or source needs Node.js 22.16 or newer.
- **Intel Macs are not supported.** On macOS you need an Apple Silicon Mac.
- **There is no Docker image any more.** Images that were already published stay at their version and get no updates. Use the binary for Linux instead.

### New

- **Change history** in Governance, and `sagent changes`, `apply`, `reject` and `undo`: one record of what the workbench, the agent, MCP clients and the CLI did.
- SQL runs on SQLite in a separate process with time and memory limits: joins, subqueries, window functions and exact 64-bit integers.
- With the workbench in Chinese, risks, notes, errors and audit details are in Chinese too. Messages from the storage provider itself stay as they are.
- Results say whether they are complete. What could not be read shows as unknown, not as zero, "none" or a good score.

### Fixed

- Saving bucket settings no longer removes rules that someone else added, or that could not be read.
- Editing a file keeps its exact text, line endings, tags, metadata and storage class, and does not overwrite a newer version. Files that are not UTF-8 are read-only.
- Deleting acts only on the rows you can see. Unsaved edits are not dropped without asking.
- Public OSS and COS policies, and AWS buckets without Block Public Access, are found by the audit.
- The 403 check follows AWS rules for missing condition keys, and says when it lacks the information to decide.
- Uploads to OSS that take longer than a minute no longer fail.
- Sync treats a folder as a folder, finishes large folders or says it did not, and copies headers and metadata.
- Restoring finds all deleted objects, and stopping unfinished uploads leaves recent ones alone.
- Long agent conversations keep their history when they are shortened, and a cancelled or cut-off answer says so.
- When the answer to a write is lost, the object is checked before the receipt says whether the write happened.
- A change is not applied when its connection was pointed at another account or address after it was shown.
- Changing the storage class or content of an object keeps its access setting (ACL) and encryption. When the access setting cannot be repeated, the object is left alone.
- OSS requests use V4 signatures. Chinese and other non-ASCII metadata on OSS and COS is read and written correctly.
- Inventories of another bucket are refused. Small objects in archive classes are priced as the providers bill them.
- SQL and previews warn about numbers such as "1,234.50" and about files that are not UTF-8.
- Programs built from this version no longer run code from a `bunfig.toml` in the folder they are started in. Older binaries do: do not start them in a folder you do not trust.
- Skills and `STORAGE.md` in a project cannot link to files outside it, and secrets in them are hidden from the model.
- Each change the agent proposes in the terminal needs its own answer.
- The installers try the new version before they replace the old one.

### Removed

- The list of "orphan" files in Delta tables: it could name live files.
- Money amounts for waste that were not measured, and the one-click 128 KiB lifecycle fix, which stopped small objects from expiring.
