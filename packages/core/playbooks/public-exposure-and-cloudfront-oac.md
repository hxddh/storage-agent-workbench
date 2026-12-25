---
name: public-exposure-and-cloudfront-oac
description: Audit public internet exposure across BPA, Bucket Policy, ACLs, Access Points, and CloudFront OAC/OAI without breaking production traffic.
---

Never conclude a bucket is "private" from one API call, and never blindly slap Block Public Access onto a production bucket without checking who currently depends on it.

## Audit Layers
1. Read Account BPA (`s3control:GetPublicAccessBlock`), Bucket BPA (`s3:GetPublicAccessBlock`), Bucket Policy (`s3:GetBucketPolicy` + `GetBucketPolicyStatus`), Ownership Controls (`s3:GetBucketOwnershipControls`), ACL (`s3:GetBucketAcl`), Website (`s3:GetBucketWebsite`), and CloudFront distributions (`cloudfront:ListDistributions`).
2. Evaluate deterministically with `diagnose(kind="access_graph")` for `principalArn: "*"` on `s3:ListBucket` and `s3:GetObject`.
3. **Verify live from outside** using `diagnose(kind="net_probe")` (unsigned `GET`/`HEAD` on the bucket host, website endpoint, or CloudFront domain). A `200` on unsigned probe is irrefutable proof.

## Zero-Downtime Remediation
- Before locking down a public bucket, inspect recent S3 Access Logs (`sql_query`) and CloudFront origins to check whether a live website/CDN relies on public reads.
- Prefer **CloudFront Origin Access Control (OAC)** + `BucketOwnerEnforced` + full Block Public Access over public bucket policies.
- Propose multi-step changes (e.g., narrow policy + enable `BucketOwnerEnforced` + enable BPA) together via `plan_change` (L2) so every step is snapshotted and reversible.
