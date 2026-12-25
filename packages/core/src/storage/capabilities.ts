/**
 * Provider capability profiles and live capability negotiation.
 *
 * Instead of blindingly firing AWS-only APIs at MinIO, Cloudflare R2, Ceph RGW,
 * or Alibaba OSS and burning turns on NotImplemented errors, each provider kind
 * starts with an accurate baseline CapabilityMatrix and can refine it live.
 */
import type { CapabilityMatrix, ProviderKind } from '../types.js'

export function defaultCapabilitiesFor(kind: ProviderKind): CapabilityMatrix {
  switch (kind) {
    case 'aws-s3':
      return {
        versioning: true,
        acls: true,
        blockPublicAccess: true,
        bucketPolicy: true,
        policyStatus: true,
        ownershipControls: true,
        encryption: true,
        lifecycle: true,
        cors: true,
        logging: true,
        tagging: true,
        objectLock: true,
        inventory: true,
        s3Control: true,
        awsCloudContext: true,
        adminApi: false,
      }
    case 'minio':
      return {
        versioning: true,
        acls: false,
        blockPublicAccess: false,
        bucketPolicy: true,
        policyStatus: false,
        ownershipControls: false,
        encryption: true,
        lifecycle: true,
        cors: false,
        logging: false,
        tagging: true,
        objectLock: true,
        inventory: false,
        s3Control: false,
        awsCloudContext: false,
        adminApi: true,
      }
    case 'r2':
      return {
        versioning: false,
        acls: false,
        blockPublicAccess: false,
        bucketPolicy: false,
        policyStatus: false,
        ownershipControls: false,
        encryption: true,
        lifecycle: true,
        cors: true,
        logging: false,
        tagging: false,
        objectLock: false,
        inventory: false,
        s3Control: false,
        awsCloudContext: false,
        adminApi: true,
      }
    case 'ceph-rgw':
      return {
        versioning: true,
        acls: true,
        blockPublicAccess: true,
        bucketPolicy: true,
        policyStatus: false,
        ownershipControls: false,
        encryption: true,
        lifecycle: true,
        cors: true,
        logging: true,
        tagging: true,
        objectLock: true,
        inventory: false,
        s3Control: false,
        awsCloudContext: false,
        adminApi: true,
      }
    case 'oss':
      return {
        versioning: true,
        acls: true,
        blockPublicAccess: true,
        bucketPolicy: true,
        policyStatus: false,
        ownershipControls: false,
        encryption: true,
        lifecycle: true,
        cors: true,
        logging: true,
        tagging: true,
        objectLock: true,
        inventory: true,
        s3Control: false,
        awsCloudContext: false,
        adminApi: true,
      }
    case 'gcs':
      return {
        versioning: true,
        acls: true,
        blockPublicAccess: true, // Public Access Prevention (PAP)
        bucketPolicy: true, // Cloud IAM Policy
        policyStatus: false,
        ownershipControls: true, // Uniform Bucket-Level Access (UBLA)
        encryption: true,
        lifecycle: true,
        cors: true,
        logging: true,
        tagging: true, // Labels
        objectLock: true, // Retention Policy / Bucket Lock
        inventory: true, // Storage Insights
        s3Control: false,
        awsCloudContext: false,
        adminApi: true,
      }
    case 'azure-blob':
      return {
        versioning: true,
        acls: false,
        blockPublicAccess: true, // allowBlobPublicAccess
        bucketPolicy: false,
        policyStatus: false,
        ownershipControls: false,
        encryption: true,
        lifecycle: true,
        cors: true,
        logging: true,
        tagging: true,
        objectLock: true, // Immutability policies
        inventory: true,
        s3Control: false,
        awsCloudContext: false,
        adminApi: true,
      }
    case 's3-compatible':
      return {
        versioning: true,
        acls: false,
        blockPublicAccess: false,
        bucketPolicy: true,
        policyStatus: false,
        ownershipControls: false,
        encryption: true,
        lifecycle: true,
        cors: true,
        logging: false,
        tagging: true,
        objectLock: false,
        inventory: false,
        s3Control: false,
        awsCloudContext: false,
        adminApi: false,
      }
  }
}

/** Infer provider kind from endpoint URL when user does not specify it explicitly. */
export function inferProviderKind(endpoint?: string): ProviderKind {
  if (!endpoint?.trim()) return 'aws-s3'
  const lower = endpoint.toLowerCase()
  if (lower.includes('r2.cloudflarestorage.com')) return 'r2'
  if (lower.includes('storage.googleapis.com')) return 'gcs'
  if (lower.includes('.blob.core.windows.net')) return 'azure-blob'
  if (lower.includes('aliyuncs.com')) return 'oss'
  if (lower.includes('minio') || lower.includes(':9000')) return 'minio'
  if (lower.includes('ceph') || lower.includes('rgw')) return 'ceph-rgw'
  if (lower.includes('amazonaws.com')) return 'aws-s3'
  return 's3-compatible'
}
