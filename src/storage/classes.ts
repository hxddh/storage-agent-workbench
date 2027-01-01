import type { CloudProvider } from '../drivers/types.js'

/**
 * The storage classes to offer for an object of this provider, the usual one first. A server of your
 * own has one class, unless somebody defined others there. The web page uses this file too.
 */
export function storageClassesOf(provider?: CloudProvider | string): string[] {
  switch (provider) {
    case 'oss':
      return ['Standard', 'IA', 'Archive', 'ColdArchive']
    case 'cos':
      return ['STANDARD', 'STANDARD_IA', 'ARCHIVE', 'DEEP_ARCHIVE']
    case 'bos':
    case 'r2': // https://developers.cloudflare.com/r2/buckets/storage-classes/
      return ['STANDARD', 'STANDARD_IA']
    case 'minio':
    case 's3-compatible':
      return ['STANDARD']
    default:
      return ['STANDARD', 'STANDARD_IA', 'GLACIER_IR', 'DEEP_ARCHIVE']
  }
}
