---
name: fleet-posture-audit
description: Run a multi-account, cross-cloud storage security & cost-hygiene executive audit (AWS S3, MinIO, R2, Ceph RGW, OSS, GCS, Azure Blob), export a Markdown report, and propose remediations + continuous drift watches.
---

# Multi-Account Cross-Cloud Fleet Posture Audit Playbook

Use this playbook when the user asks for an organization-wide security review, posture score, multi-cloud storage audit, or executive report across all configured accounts.

## Step 1: Run Deterministic Fleet Posture Engine
- Call `diagnose(kind="fleet_audit", save_markdown=true)` (optionally pass `account_ids` or `stale_multipart_days`).
- This executes zero-trust, read-only checks across every configured account:
  - **S3 / MinIO / R2 / Ceph / OSS**: Effective public reachability (`GetPublicAccessBlock` + `GetBucketPolicy` via `evaluateAccess`), default encryption, production versioning, and stale incomplete multipart uploads.
  - **Google Cloud Storage (GCS)**: Scoped bucket inventory + `allUsers` / `allAuthenticatedUsers` IAM binding detection.
  - **Azure Blob Storage**: Scoped container inventory.
- A clean Markdown executive report is written to `workspace/reports/fleet-posture-<timestamp>.md`.

## Step 2: Triage Prioritized Findings
1. **Critical / High (`public_exposure`)**:
   - Inspect exact public paths and verify whether the bucket is intentionally public (e.g. CDN origin) or accidentally exposed.
   - For accidental S3 exposure, propose a reversible **L2 Change Plan** (`plan_change(kind="control_plane")`) enabling all 4 Block Public Access flags and tightening or removing wildcard policies.
2. **Medium / High (`multipart_waste`)**:
   - Propose an **L3 Batch Job** (`plan_change(kind="batch_job", job_kind="cleanup_multipart")`) and a 7-day `AbortIncompleteMultipartUpload` lifecycle rule.
3. **Production Hygiene (`versioning`, `encryption`)**:
   - Propose L2 plans for default SSE-S3/SSE-KMS (with Bucket Key) and Versioning + `NoncurrentVersionExpiration`.

## Step 3: Lock In Continuous Drift Guardianship
- Recommend setting up zero-LLM continuous watches (`sagent watch add --kind public_exposure` / `multipart_leak` / `version_bloat`) and an HMAC-SHA256-signed Slack/Discord/Webhook channel (`sagent watch channel add`) so future regressions alert immediately.
