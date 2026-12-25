---
name: s3-403-triage
description: Diagnose AWS S3 HTTP 403 AccessDenied across all 9 authorization layers (SCP, VPCe, Permission Boundary, Session Policy, Account+Bucket BPA, Bucket/AccessPoint Policy, ObjectWriter ACL ownership, IAM Identity, SSE-KMS :root delegation) using bundled deterministic eval-access.mjs.
---

# S3 403 AccessDenied Triage

Never guess the cause of an S3 403. Collect live policy layers in parallel with read-only `aws` CLI calls, then run the bundled `eval-access.mjs` script for a deterministic verdict.

## Step 1 — Collect Live Layers (Read-Only)
Run via `bash`:
```bash
aws s3api get-public-access-block --bucket "$BUCKET"
aws s3control get-public-access-block --account-id "$ACCOUNT_ID"
aws s3api get-bucket-policy --bucket "$BUCKET"
aws s3api get-bucket-ownership-controls --bucket "$BUCKET"
aws s3api get-bucket-acl --bucket "$BUCKET"
aws s3api head-object --bucket "$BUCKET" --key "$KEY"
aws s3api get-object-acl --bucket "$BUCKET" --key "$KEY"
```
If `head-object` returns `SSEKMSKeyId`:
```bash
aws kms get-key-policy --key-id "$KMS_KEY_ARN" --policy-name default
```

## Step 2 — Run Deterministic 9-Layer Evaluator
Write a JSON payload `{ "request": { ... }, "state": { ... } }` to `~/.sagent/tmp/access.json` and run:
```bash
node <path-to-this-skill>/scripts/eval-access.mjs --input ~/.sagent/tmp/access.json
```

## Classic S3 403 Traps to Always Check
1. **Cross-account requires BOTH**: Bucket Policy Allow **AND** Caller IAM Identity Allow (plus KMS Key Policy + IAM KMS Allow if SSE-KMS).
2. **KMS `:root` delegation trap**: `Principal: arn:aws:iam::<acct>:root` in a KMS Key Policy ONLY delegates to IAM — it does NOT directly grant access unless the caller's IAM policy explicitly grants `kms:Decrypt` (and `kms:GenerateDataKey` for `PutObject`/`CopyObject`).
3. **ObjectWriter ownership 403**: When `OwnershipControls != BucketOwnerEnforced` and a partner account uploaded an object without `bucket-owner-full-control`, the bucket owner's bucket policy CANNOT grant access to that object.
4. **CloudFront OAC**: Bucket policy MUST allow `Service: cloudfront.amazonaws.com` scoped with `Condition: { StringEquals: { "AWS:SourceArn": "arn:aws:cloudfront::..." } }`, AND if SSE-KMS is enabled, the KMS Key Policy must also grant `kms:Decrypt` to `cloudfront.amazonaws.com` with `AWS:SourceArn`.
5. **Presigned URL 403**: Check expiry (`X-Amz-Date + X-Amz-Expires`), STS `ASIA...` missing `X-Amz-Security-Token`, host/region mismatch, or extra unsigned headers.
