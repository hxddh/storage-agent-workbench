---
name: iac-and-pr-review
description: Shift-Left pre-merge Terraform / CloudFormation storage review combining deterministic checks with deep architecture reasoning.
---

# Shift-Left IaC & PR Storage Review Playbook

When reviewing Terraform (`tfplan.json`, `.tf`) or CloudFormation templates for object storage:

1. **Public Exposure & Confused Deputy**: Verify all 4 S3 Block Public Access flags are `true`, reject unconditioned `Principal: "*"`, require `aws:SourceArn` / `aws:SourceAccount` on Service principals (CloudFront OAC, CloudTrail, ALB), require GCS `uniform_bucket_level_access = true` & `public_access_prevention = "enforced"`, and require Azure `container_access_type = "private"`.
2. **128 KiB Lifecycle Cost Trap**: Flag any transition to `STANDARD_IA`, `ONEZONE_IA`, `INTELLIGENT_TIERING`, `GLACIER_IR`, `GLACIER`, or `DEEP_ARCHIVE` lacking `object_size_greater_than = 131072` (128 KiB) or missing `abort_incomplete_multipart_upload`.
3. **Data Safety & Irreversibility**: Warn loudly on S3 Object Lock `COMPLIANCE` mode (irreversible even by AWS root) and missing Versioning/SSE-KMS on production/state buckets.
4. **Compute Exact Numbers**: Use `truth_check(kind="cost")` and `sandbox_run` to quantify monthly dollar impact and emit copy-paste minimal Terraform HCL fix diffs.
