---
name: 403-access-denied-triage
description: Root-cause any S3 403 AccessDenied across IAM, Bucket Policy, BPA, ACL/Ownership, SCP, VPCe, KMS, and Object Lock.
---

A 403 AccessDenied on object storage can originate from **8 independent enforcement layers**. Never guess from a single layer — collect the relevant policies and pass them to `diagnose(kind="access_graph")` for deterministic evaluation.

## Diagnostic Checklist
1. **Confirm caller & bucket owner**: `sts:GetCallerIdentity` vs bucket owner account. Same-account requires Identity OR Resource Allow; **cross-account requires BOTH Identity AND Resource Allow**.
2. **Check Explicit Denies first** (they override every Allow): Bucket Policy (`GetBucketPolicy`), IAM Identity Policy, AWS Organizations SCP, VPC Endpoint Policy.
3. **Check Block Public Access (Account + Bucket)**: effective BPA is the OR of `s3control:GetPublicAccessBlock` and `s3:GetPublicAccessBlock`.
4. **Check SSE-KMS (the #1 hidden 403 cause!)**: `HeadObject` or `GetBucketEncryption` reveals `SSEKMSKeyId`. Even if S3 allows `GetObject`, the caller STILL gets 403 unless BOTH the KMS Key Policy (`kms:GetKeyPolicy`) AND caller IAM policy allow `kms:Decrypt` (or `kms:GenerateDataKey` on write).
5. **Check Object Ownership & ACLs**: `GetBucketOwnershipControls`. If `BucketOwnerEnforced` is not set, cross-account uploaded objects may be owned by the uploader account and unreadable by the bucket owner without ACL grants.
6. **Check missing object vs AccessDenied**: if caller lacks `s3:ListBucket`, S3 returns **403 instead of 404** for non-existent keys. Verify key existence with `HeadObject` or `ListObjectsV2`.
7. **Check Presigned URL issues**: if the 403 came from a presigned URL, run `diagnose(kind="presigned_url")` to check expiry, region mismatch, signed headers, or missing `X-Amz-Security-Token` on `ASIA...` STS keys.
