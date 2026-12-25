---
name: iac-and-pr-review
description: Shift-Left pre-merge Terraform / CloudFormation storage review combining deterministic checks with deep architecture reasoning.
---

When reviewing Terraform (`tfplan.json`, `.tf`) or CloudFormation templates for object storage:

1. **Deterministic Audit**: Call `verify_truth(engine="iac_review", content=..., filename=...)` first to surface high-precision security and cost findings.
2. **Public Exposure & Confused Deputy**: Verify all 4 S3 Block Public Access flags are `true`, reject unconditioned `Principal: "*"`, require `aws:SourceArn` / `aws:SourceAccount` on Service principals (CloudFront OAC, CloudTrail, ALB), require GCS `uniform_bucket_level_access = true` & `public_access_prevention = "enforced"`, and require Azure `container_access_type = "private"`.
3. **128 KiB Lifecycle Cost Trap**: Flag any transition to `STANDARD_IA`, `ONEZONE_IA`, `INTELLIGENT_TIERING`, `GLACIER_IR`, `GLACIER`, or `DEEP_ARCHIVE` lacking `object_size_greater_than = 131072` (128 KiB) or missing `abort_incomplete_multipart_upload`.
4. **Data Safety & Irreversibility**: Warn loudly on S3 Object Lock `COMPLIANCE` mode (irreversible even by AWS root) and missing Versioning/SSE-KMS on production/state buckets.
5. **Compute Exact Numbers & Export**: Use `sandbox_run` (`storageCost(...)`) to quantify monthly dollar impact, `propose_change(action="export_iac", plan_id=..., format="terraform" | "cloudformation")` to export reviewed L2 plans, and `sagent ci review` for deterministic zero-token PR gates (SARIF 2.1.0 + PR Markdown).
