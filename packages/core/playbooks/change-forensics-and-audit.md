---
name: change-forensics-and-audit
description: CloudTrail "Who-Did-What" attribution & multi-cloud posture audit via composable primitives (storage_read + sandbox_run + truth_check).
---

# Change Forensics & Security Attribution Playbook

When investigating **who changed** a bucket policy, Block Public Access, KMS key policy, or ACL:

1. **Collect CloudTrail Events**: Call `storage_read(service="cloudtrail", operation="LookupEvents", input={ LookupAttributes: [{ AttributeKey: "ResourceName", AttributeValue: "<bucket>" }] })`.
2. **Analyze in `sandbox_run`**: Group events by actor ARN, `userAgent` (classify AWS Console ClickOps vs Terraform vs AWS CLI vs CI/CD), and highlight high-risk mutations (`DeleteBucketPublicAccessBlock`, `PutBucketPolicy`, `PutBucketAcl`, `PutKeyPolicy`, `DeleteBucketEncryption`).
3. **Correlate Live State**: Run `truth_check(kind="access")` to verify whether the mutation currently leaves the bucket publicly exposed or breaks CloudFront OAC / IAM callers.
4. **Propose Reversible Remediation**: If remediation is needed, call `propose_action(kind="plan")` with exact inverse steps; NEVER apply mutations unilaterally.
