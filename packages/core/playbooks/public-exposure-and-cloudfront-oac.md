---
name: public-exposure-and-cloudfront-oac
description: Audit public internet exposure across BPA, Bucket Policy, ACLs, Access Points, and CloudFront OAC/OAI without breaking production traffic.
---

Never conclude a bucket is "private" from one API call, and never blindly enable Block Public Access on a production bucket without checking who depends on it.

## Audit Layers
1. Run `verify_truth(engine="access_graph", live=true, bucket=..., request={ principalArn: "*", action: "s3:GetObject" })` (and `s3:ListBucket`) to collect Account BPA, Bucket BPA, Ownership Controls, Bucket Policy, ACLs, Encryption, and CloudFront distributions in parallel and evaluate all 9 layers deterministically.
2. **Verify live from outside**: Run `verify_truth(engine="net_probe", url=...)` (unsigned `GET`/`HEAD` on the bucket host, website endpoint, or CloudFront domain). An unsigned `200` is irrefutable proof of internet exposure.
3. For multi-bucket sweeps, fan out in parallel via `delegate` and synthesize results in `sandbox_run` + `render_view(kind="table")`.

## Zero-Downtime Remediation
- Before locking down a public bucket, query recent S3 Access Logs directly via `sql_query` and inspect CloudFront origins to check whether a live site/CDN relies on anonymous reads.
- Prefer **CloudFront Origin Access Control (OAC)** + `BucketOwnerEnforced` + full Block Public Access over public bucket policies.
- Propose multi-step changes (narrow policy + `PutBucketOwnershipControls` + `PutPublicAccessBlock`) together via `propose_change(action="propose_plan")` — pre-apply simulation will automatically flag CloudFront OAC lockout risks before approval.
