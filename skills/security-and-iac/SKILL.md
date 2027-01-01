---
name: security-and-iac
description: Review bucket security (public access, policies, encryption, TLS, Object Lock) on live buckets and in Terraform or CloudFormation files, and propose fixes.
---

# Storage security and IaC review

## Live buckets
1. `inspect_storage` operation `audit`. When it is incomplete, list what was not read and do not call the bucket safe. "No bucket may be public" is a goal: use `propose_goal`.
2. `bucket_config` for the exact policy, CORS and encryption behind each finding.
3. Fix with one `propose_change` plan that has a step for each finding, with its code in `solves`. Before you close public access, ask whether the bucket serves a website or a CDN.

A public finding means the configuration allows public access. Account-level Block Public Access (AWS) is counted when the key may read it, and the finding says so when it may not. The OSS equivalent and R2 public domains are not visible to you.

## IaC files
Read them with `read_file`. Follow modules and variables: Block Public Access and `aws_iam_policy_document` are often in other files. You cannot run Terraform. If the result depends on variables, ask the user for the plan:
```bash
# for the user to run
terraform show -json tfplan > plan.json
```
A plan can contain secrets; ask the user to check it before sharing. Compare the files with the live bucket and report drift. If Terraform manages the bucket, change the files too, or the next apply undoes your fix.

## Checklist
1. **Public access**
   - AWS: all four Block Public Access flags on, ownership `BucketOwnerEnforced`, and no Allow for everyone without a Condition that has a fixed value. `StringNotEquals`, `...IfExists`, `*`, IPv4 ranges wider than /8 and `aws:Referer` do not restrict. `Allow` with `NotPrincipal` is public.
   - GCS (files only): `public_access_prevention = "enforced"`, `uniform_bucket_level_access = true`, no `allUsers` or `allAuthenticatedUsers`.
   - Azure (files only): `allow_nested_items_to_be_public = false`, `container_access_type = "private"`.
2. **Service principals**: an Allow for an AWS service should be limited with `aws:SourceArn` or `aws:SourceAccount`.
3. **Transport**: a Deny on `aws:SecureTransport` = `false` covers plain HTTP.
4. **Encryption**: AWS encrypts new objects with SSE-S3 by default. Use SSE-KMS when the user needs their own key, audit or key policies. S3 Bucket Keys can cut KMS request costs by up to 99%, do not work with DSSE-KMS, and change the encryption context from the object ARN to the bucket ARN, so check key policies that depend on it.
5. **Object Lock**: in `COMPLIANCE` mode nobody, including the root user, can delete a locked version or shorten its retention. Make sure that this is intended before it is applied. `GOVERNANCE` can be bypassed with a special permission.
6. **Lockout**: a Deny for everyone, or with `NotPrincipal`, that covers `s3:PutBucketPolicy` can stop the user from fixing the policy. Point it out before proposing it. On AWS the root user of the bucket's account can still repair the policy.
7. **Lifecycle**: an abort rule for unfinished uploads, and no expiration wider than intended. In Terraform, `aws_s3_bucket_lifecycle_configuration` replaces all rules of the bucket.

The Terraform shown with a change covers AWS only and has not been run through `terraform validate`.
