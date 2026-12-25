---
name: s3-compatible-quirks
description: Handle MinIO, Cloudflare R2, Ceph RGW, Alibaba OSS, and other S3-compatible endpoint differences without wasted calls.
---

Check the account's `capabilities` matrix before calling AWS-specific APIs. If unsure, run `storage_read(action="probe_capabilities")` once to auto-detect supported features.

## Platform Notes
- **MinIO**: supports `GetBucketPolicy`, Versioning, Lifecycle, Encryption, Object Lock, Tagging. No S3 Control, no AWS BPA, no `GetBucketPolicyStatus`. Public access is controlled by bucket policy (`Principal: {"AWS": ["*"]}`); confirm via `diagnose(kind="net_probe")`. Usually path-style (`forcePathStyle: true`).
- **Cloudflare R2**: region is `"auto"`. No ACLs, no AWS BPA, no bucket policies (public access is via `r2.dev` or Custom Domains in Cloudflare Admin). Supports CORS, Lifecycle, multipart uploads, S3 CopyObject.
- **Ceph RGW**: supports Bucket Policy, ACLs, Versioning, Lifecycle, CORS, Object Lock, BPA (modern releases). Multi-site replication and user quotas live in RGW Admin Ops API.
- **Alibaba OSS**: S3-compatible endpoint supports core object ops; virtual-hosted style is standard (`<bucket>.oss-<region>.aliyuncs.com`).
- **Rule of thumb**: a `NotImplemented` / `XNotImplemented` / `MethodNotAllowed` error describes the **platform**, not the bucket's security posture. Always state what could and could not be checked.
