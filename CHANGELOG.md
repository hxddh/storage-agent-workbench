# Changelog

## 61.0.0

Every write now takes one path: propose, confirm, apply, receipt. It is shown first, stops if someone changed the data in the meantime, and is recorded.

### Before you upgrade

- **Connect your storage again.** v61 keeps its state in a new place, `~/.storage-agent`, and starts empty. The old `~/.sagent` is neither read nor changed. Delete it yourself once you no longer need it: it holds your old keys.
- **Changes made with v60 cannot be rolled back from v61.** If you may need one of the v60 snapshots, roll it back with v60 first.
- **`auto-edit` and `yolo` are gone.** The modes are `default` and `plan`. Everything an agent proposes waits for a person.
- **The agent and the MCP server have no shell** and no longer write local files.
- **Unknown command-line options are errors.** Scripts that passed ignored options will now fail.
- `sagent audit --fail-on` exits 3 when part of the audit could not be read. It used to pass.
- A `.sagent/mcp.json` inside a project is ignored. Add trusted servers to `~/.storage-agent/mcp.json`.
- Running from npm or source needs Node.js 22.16 or newer.
- **Intel Macs are not supported.** On macOS you need an Apple Silicon Mac.
- **There is no Docker image any more.** Images that were already published stay at their version and get no updates. Use the binary for Linux instead.

### New

- **Change history** in Governance, and `sagent changes`, `apply`, `reject` and `undo`: one record of what the workbench, the agent, MCP clients and the CLI did.
- SQL runs on SQLite in a separate process with time and memory limits: joins, subqueries, window functions and exact 64-bit integers.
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
- The installers try the new version before they replace the old one.

### Removed

- The list of "orphan" files in Delta tables: it could name live files.
- Money amounts for waste that were not measured, and the one-click 128 KiB lifecycle fix, which stopped small objects from expiring.
