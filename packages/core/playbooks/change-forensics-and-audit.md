---
name: change-forensics-and-audit
description: CloudTrail "Who-Did-What" attribution & multi-cloud posture audit via storage_read, sandbox_run, and verify_truth.
---

When investigating **who changed** a bucket policy, Block Public Access, KMS key policy, or ACL:

1. **Collect CloudTrail Events**: Call `storage_read(action="call", service="cloudtrail", operation="LookupEvents", params={ LookupAttributes: [{ AttributeKey: "ResourceName", AttributeValue: "<bucket>" }] })`.
2. **Analyze in `sandbox_run`**: Pass the evidence reference into `summarizeCloudTrail(events)` to classify actors (AWS Console ClickOps vs Terraform vs AWS CLI vs CI/CD) and isolate high-risk mutations (`DeleteBucketPublicAccessBlock`, `PutBucketPolicy`, `PutBucketAcl`, `PutKeyPolicy`, `DeleteBucketEncryption`).
3. **Correlate Live State**: Run `verify_truth(engine="access_graph", live=true, bucket=...)` (and `verify_truth(engine="net_probe", url=...)` for public exposure) to confirm whether the mutation currently exposes the bucket or breaks CloudFront OAC / IAM callers.
4. **Propose Reversible Remediation**: Propose exact reversible changes via `propose_change(action="propose_plan")` (which auto-simulates blast radius and captures rollback snapshots). Never apply mutations unilaterally.
