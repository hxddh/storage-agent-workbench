# Changelog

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
