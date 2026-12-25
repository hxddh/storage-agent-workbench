---
name: 403-access-denied-triage
description: Deterministic 9-layer triage for HTTP 403 AccessDenied errors across AWS S3, IAM, SCP, VPCe, BPA, Access Points, ACLs, SSE-KMS, and Presigned URLs.
---

Never guess why an S3 request returned `403 AccessDenied`. Collect real evidence and evaluate deterministically with `verify_truth(engine="access_graph")`.

## Systematic 9-Layer Triage
1. **Live Collection & Evaluation**: Call `verify_truth(engine="access_graph", live=true, bucket=..., key=..., request={ principalArn, action, ... })` to collect Account BPA, Bucket BPA, Ownership Controls, Bucket Policy, ACLs, Encryption/KMS Key Policy, and CloudFront OAC in parallel and compute the exact denying layer.
2. **Intersection Caps**: If the caller is in an Organization, behind a VPC Endpoint, or using an IAM Permission Boundary / STS Session Policy / S3 Access Point, fetch those policies via `storage_read` and pass them via `state` into `verify_truth(engine="access_graph")` so all 9 layers are evaluated together.
3. **Check SSE-KMS (the #1 hidden 403 cause)**: `HeadObject` or `GetBucketEncryption` reveals `SSEKMSKeyId`. Even when S3 allows `GetObject`, the caller still gets 403 unless BOTH the KMS Key Policy (`kms:GetKeyPolicy`) AND caller IAM policy allow `kms:Decrypt` (or `kms:GenerateDataKey` on write).
4. **Check Object Ownership & ACLs**: `GetBucketOwnershipControls`. Without `BucketOwnerEnforced`, cross-account uploads may be owned by the uploader account and unreadable by the bucket owner.
5. **Distinguish Missing Key vs AccessDenied**: Without `s3:ListBucket`, S3 returns **403 instead of 404** for non-existent keys. Verify key existence with `HeadObject` or `ListObjectsV2`.
6. **Check Presigned URLs**: Run `verify_truth(engine="net_probe", url=..., decode_presigned=true)` or `sandbox_run` using `parsePresignedUrl(url)` to inspect expiry, region/service mismatch, signed headers, and missing `X-Amz-Security-Token` on `ASIA...` STS keys.
7. **Render & Remediate**: Present the layer verdict with `render_view(kind="access_graph")` and propose minimal reversible fixes via `propose_change(action="propose_plan")`.
