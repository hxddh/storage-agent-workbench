---
name: s3-403-triage
description: Find out why an S3 request gets 403 AccessDenied - bucket policy, Block Public Access, object ownership, IAM, KMS, SCP, VPC endpoint, or an expired presigned URL.
---

# S3 403 AccessDenied

Do not guess. Collect the facts, say which policy layers you could not see, and give a verdict only for what you saw.

## Step 1: read the error
Ask for the full error text, the caller's ARN, the action and the key. For callers in the same account or organization, AWS names the cause:
- `with an explicit deny in a <type> policy`: that policy has a matching Deny. Adding an Allow elsewhere does not help.
- `because no <type> policy allows the <action> action`: an Allow is missing there.
- Plain `Access Denied` is normal across organizations and names nothing.

S3 also returns 403 for a missing key if the caller has no `s3:ListBucket`. For a presigned URL, start with `inspect_storage` operation `explain_url`: it shows expiry, region and signing problems.

## Step 2: collect what you can see (`inspect_storage`)
- `bucket_config`: policy, bucket-level Block Public Access (and AWS account-level Block Public Access when the caller has `s3:GetAccountPublicAccessBlock`), ownership, encryption key. Unreadable means unknown.
- `stat` on the object: whether it exists for this connection, and its details.

You see the bucket through the saved connection, not as the failing caller. You cannot see IAM policies, SCPs, KMS key policies, VPC endpoint policies or object ACLs (and account-level Block Public Access only when readable).

## Step 3: ask the user for the rest (you cannot run these)
Only what the case needs, for example:
```bash
aws sts get-caller-identity
aws iam list-attached-role-policies --role-name ROLE
aws s3control get-public-access-block --account-id ACCOUNT_ID
aws kms get-key-policy --key-id KEY_ARN --policy-name default
aws s3api get-object-acl --bucket BUCKET --key KEY
```

## Step 4: evaluate
Call `inspect_storage(operation="eval_access")` with:
- `request`: `action`, `bucket`, `key`, `principalArn`, `kmsKeyArn` for KMS-encrypted objects, and `context` for condition keys you know (for example `aws:SourceIp`).
- `state`: `bucketOwnerAccountId`, `bucketPolicy`, `bucketBpa`, `accountBpa`, `ownershipControls`, `bucketAcl`, `objectAcl`, `identityPolicy`, `permissionBoundary`, `sessionPolicy`, `scpPolicy`, `vpcePolicy`, `kmsKeyPolicy`.
- `scpPolicy` is a list of organization levels (root, each OU, the account), and each level is the list of policies attached to it: `[[rootPolicy], [ouPolicy1, ouPolicy2]]`. Every level must allow the action.

For each layer: leave it out if you do not have it (not checked), give `null` if you read it and there is none. Never guess. The verdict is `INDETERMINATE` when a missing layer could change it; name that layer to the user and ask for it. An ALLOW result holds only for the layers you gave.

## Common causes
1. **Cross-account**: both the bucket policy and the caller's IAM policy must allow it. For SSE-KMS, the key policy and the caller's IAM policy must allow the key as well.
2. **KMS `:root`**: a key policy that names the account root lets IAM policies grant access; the caller still needs `kms:Decrypt` (reads) or `kms:GenerateDataKey` (writes) in IAM. The AWS managed key `aws/s3` cannot be shared across accounts.
3. **Object ownership**: unless ownership is `BucketOwnerEnforced`, objects uploaded by another account can belong to that account, and the bucket policy does not cover them.
4. **RestrictPublicBuckets**: one public statement makes the whole policy public, which also blocks the other accounts it names.
5. **CloudFront OAC**: the bucket policy must allow `cloudfront.amazonaws.com` with `AWS:SourceArn` set to the distribution. With SSE-KMS, the key policy must allow it too.

Suggest the smallest Allow that fixes the cause. Bucket-side fixes go through `propose_change`; IAM, KMS and organization changes are for the user to make. Never suggest making the bucket public to clear a 403.
