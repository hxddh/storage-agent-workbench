---
name: security-and-iac
description: Audit Terraform (.tf / plan JSON), CloudFormation YAML/JSON, and live bucket security posture (BPA, UBLA, PAP, Azure private containers, TLS-only, SSE-KMS Bucket Keys, Object Lock COMPLIANCE risks, confused-deputy SourceArn).
---

# Storage Security & Shift-Left IaC Review

## High-Severity Checklist (Live & IaC)
1. **Public Exposure**:
   - AWS S3: All 4 `PublicAccessBlock` booleans must be `true`; `OwnershipControls = BucketOwnerEnforced`; no unconditioned `Principal: "*"` Allow in Bucket Policy.
   - GCS: `uniform_bucket_level_access = true`, `public_access_prevention = "enforced"`, no `allUsers` / `allAuthenticatedUsers` IAM bindings.
   - Azure Blob: `container_access_type = "private"`, `allow_nested_items_to_be_public = false`.
   - Cloudflare R2: `r2.dev` public subdomain disabled unless intentional public CDN.
2. **Confused Deputy (Service Principals)**:
   - Any policy granting `Principal.Service` (e.g. `cloudfront.amazonaws.com`, `logging.s3.amazonaws.com`) MUST include `Condition` on `AWS:SourceArn` or `AWS:SourceAccount`.
3. **Encryption & Transit**:
   - Deny `aws:SecureTransport == false` in bucket policy.
   - For SSE-KMS, enable `BucketKeyEnabled = true` (cuts KMS API charges by up to 99%!). Only emit `bucket_key_enabled` for `aws:kms`, never for `AES256`.
4. **Irreversible Object Lock Warning**:
   - Flag `COMPLIANCE` mode Object Lock immediately — objects CANNOT be deleted even by AWS root until retention expires! Prefer `GOVERNANCE` in non-regulatory environments.
5. **Lifecycle Cost & Hygiene**:
   - Every `aws_s3_bucket_lifecycle_configuration` should include `abort_incomplete_multipart_upload { days_after_initiation = 7 }`.
   - `STANDARD_IA`, `ONEZONE_IA`, `GLACIER_IR` transitions MUST filter `object_size_greater_than = 131072`.

## Inspecting Terraform Modules
Use `read_file` and `rg` across the entire module directory (BPA and `data "aws_iam_policy_document"` often live in separate `.tf` files!). Run `terraform validate` or `terraform show -json tfplan` via `bash` when available.
