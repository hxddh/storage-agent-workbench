---
name: s3-compatible-quirks
description: Handle MinIO, Cloudflare R2, Ceph RGW, Alibaba OSS, and other S3-compatible endpoint differences without wasted calls.
---

Check `storage_read(action="discover")` first to see each account's `kind` (`aws-s3`, `minio`, `r2`, `ceph-rgw`, `oss`, `gcs`, `azure-blob`, `s3-compatible`) and avoid calling unsupported AWS-only APIs.

## Platform Notes
- **MinIO**: Supports `GetBucketPolicy`, Versioning, Lifecycle, Encryption, Object Lock, and Tagging. No AWS S3 Control, no AWS BPA, no `GetBucketPolicyStatus`. Public access is controlled by bucket policy (`Principal: {"AWS": ["*"]}`); confirm via `verify_truth(engine="net_probe", url=...)` and check cluster quorum with `storage_read(action="native_admin", operation="minio_health")`.
- **Cloudflare R2**: Region is `"auto"`. No ACLs, no AWS BPA, no S3 bucket policies — public access is controlled by `r2.dev` or Custom Domains via `storage_read(action="native_admin", operation="r2_get_public_domains")`. Supports CORS, Lifecycle, multipart uploads, and `CopyObject`.
- **Ceph RGW**: Supports Bucket Policy, ACLs, Versioning, Lifecycle, CORS, Object Lock, and BPA (modern releases). Inspect cluster details with `storage_read(action="native_admin", operation="ceph_rgw_info")`.
- **Alibaba OSS**: S3-compatible endpoint supports core object ops; virtual-hosted style is standard (`<bucket>.oss-<region>.aliyuncs.com`).
- **Rule of thumb**: A `NotImplemented` / `XNotImplemented` / `MethodNotAllowed` error describes the **platform**, not the bucket's security posture. Always state explicitly what could and could not be checked.
