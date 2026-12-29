/** Real Parquet, Delta, Iceberg and Lance files, read through the real S3 driver over HTTP. */
import { parquetWriteBuffer } from 'hyparquet-writer'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { S3StorageDriver } from '../src/drivers/s3.js'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import { analyzeBucketSpace } from '../src/engine/analytics.js'
import { renderTerraform } from '../src/engine/hcl.js'
import { inspectCloudLakehouseDetailed, parseIcebergMetaVersion } from '../src/engine/lakehouse.js'
import {
  decodeRoaringBitmap32,
  encodeRoaringBitmap32,
  encodeSampleLanceManifest,
  formatLanceV2ManifestName,
  inspectCloudLanceTable,
  MetadataIncompleteError,
  parseLanceManifestVersion,
} from '../src/engine/lance.js'
import { previewObject } from '../src/engine/preview.js'
import { queryCloudObjectSql } from '../src/engine/sql.js'
import { bucketOf, type Files } from './helpers/bucket.js'
import { type S3Server, startS3Server } from './helpers/s3-server.js'

let s3: S3Server
let driver: S3StorageDriver
beforeAll(async () => {
  s3 = await startS3Server()
  driver = new S3StorageDriver({
    name: 'local',
    provider: 'minio',
    region: 'us-east-1',
    endpoint: s3.endpoint,
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
    forcePathStyle: true,
  })
})
afterAll(() => {
  driver.destroy()
  s3.close()
})

/** Uploads the files with the driver and inspects the whole bucket. */
async function inspectOverHttp(bucket: string, files: Files) {
  await driver.createBucket(bucket)
  for (const [key, body] of Object.entries(files)) {
    await driver.putObject(bucket, key, Buffer.from(body as string))
  }
  return inspectCloudLakehouseDetailed(driver, bucket)
}
const parquet = (columnData: Parameters<typeof parquetWriteBuffer>[0]['columnData']) =>
  new Uint8Array(parquetWriteBuffer({ columnData }))
const jsonLines = (...actions: unknown[]) => actions.map((a) => JSON.stringify(a)).join('\n')

describe('Parquet over HTTP', () => {
  const ids = Array.from({ length: 120 }, (_, i) => i + 1)
  const file = parquet([
    { name: 'id', data: ids, type: 'INT32' },
    { name: 'label', data: ids.map((i) => (i === 5 ? "O'Brien & 中文" : `item-${i}`)) },
    { name: 'amount', data: ids.map((i) => i * 1.5), type: 'DOUBLE' },
  ])
  const key = 'orders/a b+中文.parquet'
  beforeAll(async () => {
    await driver.createBucket('files')
    await driver.putObject('files', key, Buffer.from(file))
  })

  it('previews with range requests', async () => {
    s3.ranges.length = 0
    const res = await previewObject(driver, 'files', key, { maxRows: 10 })
    expect(res).toMatchObject({
      kind: 'parquet',
      rowCount: 120,
      columns: ['id', 'label', 'amount'],
    })
    expect(res.kind === 'parquet' && res.rows).toHaveLength(10)
    expect(s3.ranges.length).toBeGreaterThan(0)
  })

  it('answers SQL', async () => {
    const sql = "SELECT id, amount FROM data WHERE label = 'O''Brien & 中文'"
    const res = await queryCloudObjectSql(driver, 'files', key, sql)
    expect(res.rows).toEqual([{ id: 5, amount: 7.5 }])
  })

  it('downloads through a presigned URL', async () => {
    const res = await fetch(await driver.getPresignedUrl('files', key, 300, 'GET'))
    expect(res.status).toBe(200)
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(file)
  })

  it('is counted by the space report', async () => {
    const report = await analyzeBucketSpace(driver, 'files', { mode: 'deep' })
    expect(report).toMatchObject({ scannedObjects: 1, totalBytes: file.length })
    expect((await driver.testConnection()).ok).toBe(true)
  })
})

describe('bucket settings over HTTP', () => {
  it('survive a round trip and can be removed', async () => {
    await driver.createBucket('settings')
    const on = {
      blockPublicAcls: true,
      ignorePublicAcls: true,
      blockPublicPolicy: true,
      restrictPublicBuckets: true,
    }
    const abort = { id: 'mpu', status: 'Enabled' as const, abortIncompleteMultipartDays: 7 }
    await driver.putBucketEncryption('settings', { algorithm: 'AES256' })
    await driver.putBucketPublicAccessBlock('settings', on)
    await driver.putBucketLifecycle('settings', [abort])
    const set = await driver.getBucketGovernance('settings')
    expect(set).toMatchObject({ encryption: 'AES256', publicAccessBlock: on })
    expect(set.lifecycleRules).toMatchObject([abort])
    await driver.putBucketEncryption('settings', null)
    await driver.putBucketLifecycle('settings', [])
    const unset = await driver.getBucketGovernance('settings')
    expect(unset).toMatchObject({ encryption: 'None', lifecycleRules: [] })
  })

  it.each([
    ['a space', '<Prefix> </Prefix>', '" "'],
    ['a tag', '<Tag><Key> env </Key><Value> dev </Value></Tag>', '" env "'],
    ['a comment-like text', '<Prefix>&lt;!--cleanup--&gt;</Prefix>', '"<!--cleanup-->"'],
    ['size 0', '<ObjectSizeGreaterThan>0</ObjectSizeGreaterThan>', 'greater_than = 0'],
  ])('never turn a filter on %s into a rule for the whole bucket', async (_name, filter, hcl) => {
    s3.settings.set(
      'settings?lifecycle',
      `<LifecycleConfiguration><Rule><ID>r</ID><Filter>${filter}</Filter><Status>Enabled</Status><Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>`,
    )
    const { lifecycleRules: rules } = await driver.getBucketGovernance('settings')
    const value = { rules }
    const terraform = renderTerraform({
      provider: 'aws',
      bucket: 'settings',
      section: 'lifecycle',
      value,
    })
    expect(terraform).toContain(hcl)
    await driver.putBucketLifecycle('settings', rules)
    const written = s3.settings.get('settings?lifecycle')!
    expect(written.replace(/ xmlns="[^"]*"/, '')).toContain(`<Filter>${filter}</Filter>`)
  })
})

const SCHEMA = {
  metaData: {
    schemaString: JSON.stringify({
      type: 'struct',
      fields: [
        { name: 'order_id', type: 'long', nullable: false },
        { name: 'total', type: 'double', nullable: true },
      ],
    }),
    partitionColumns: ['dt'],
  },
}
const commit = (root: string, version: number) =>
  `${root}_delta_log/${String(version).padStart(20, '0')}.json`
const addFile = (i: number, size = 1024) => ({
  add: { path: `dt=2026-12-01/part-${i}.parquet`, size, modificationTime: 1.7e12 + i },
})

describe('Delta', () => {
  it('reads a long history: 36 commits without a checkpoint', async () => {
    const files: Files = {
      [commit('orders/', 0)]: jsonLines(
        { protocol: { minReaderVersion: 1, minWriterVersion: 2 } },
        SCHEMA,
        addFile(0, 10_000),
      ),
      'orders/dt=2026-12-01/part-0.parquet': 'PAR1',
    }
    for (let i = 1; i <= 35; i++) {
      files[commit('orders/', i)] = jsonLines(
        { commitInfo: { timestamp: 1.7e12 + i, operation: 'WRITE' } },
        addFile(i),
      )
    }
    const { tables } = await inspectOverHttp('delta', files)
    expect(tables).toHaveLength(1)
    expect(tables[0]).toMatchObject({
      format: 'delta',
      tablePath: 'orders/',
      metadataComplete: true,
      activeDataFiles: 36,
      activeBytes: 10_000 + 35 * 1024,
      partitions: ['dt'],
      schema: [{ name: 'order_id', nullable: false }, { name: 'total' }],
    })
    expect(tables[0]!.snapshots[0]).toMatchObject({ id: 'v35', operation: 'WRITE' })
  })

  it('continues from a Parquet checkpoint', async () => {
    const files = {
      't/_delta_log/00000000000000000010.checkpoint.parquet': parquet([
        {
          name: 'add',
          data: [
            { path: 'kept.parquet', size: 2048 },
            { path: 'gone.parquet', size: 9 },
          ],
        },
      ]),
      [commit('t/', 9)]: jsonLines({ add: { path: 'before.parquet', size: 1 } }),
      [commit('t/', 11)]: jsonLines(
        { add: { path: 'new.parquet', size: 512 } },
        { remove: { path: 'gone.parquet' } },
      ),
    }
    const { tables } = await inspectOverHttp('delta-checkpoint', files)
    expect(tables[0]).toMatchObject({
      metadataComplete: true,
      activeDataFiles: 2,
      activeBytes: 2560,
    })
  })

  it('reads the commits when _last_checkpoint names parts that do not exist', async () => {
    const { tables } = await inspectCloudLakehouseDetailed(
      bucketOf({
        [commit('t/', 0)]: jsonLines(SCHEMA, addFile(0)),
        't/_delta_log/_last_checkpoint': '{"version":99,"parts":32}',
      }),
      'b',
    )
    expect(tables[0]).toMatchObject({ metadataComplete: true, activeDataFiles: 1 })
  })

  it('follows pages, and gives no numbers when the server loses the cursor', async () => {
    const files: Files = {}
    for (let i = 0; i < 9; i++) files[commit('t/', i)] = jsonLines(SCHEMA, addFile(i))
    const inspect = (loseCursor: boolean) =>
      inspectCloudLakehouseDetailed(bucketOf(files, { pageSize: 2, loseCursor }), 'b', 't/')
    expect((await inspect(false)).tables[0]).toMatchObject({ activeDataFiles: 9 })
    const { tables } = await inspect(true)
    expect(tables).toHaveLength(1)
    expect(tables[0]!.metadataComplete).toBe(false)
    expect(tables[0]!.activeDataFiles).toBeUndefined()
  })

  it('escapes the location in maintenance SQL', async () => {
    const files = { [commit('weird`tbl/', 0)]: jsonLines(SCHEMA, addFile(0)) }
    const { tables } = await inspectOverHttp('delta-quotes', files)
    for (const sql of tables[0]!.safeSqlCommands) {
      expect(sql).toContain('delta.`s3://delta-quotes/weird``tbl`')
    }
    expect(tables[0]!.safeSqlCommands.join()).toContain('DRY RUN')
  })
})

function iceberg(files: number, column = 'id', extra = {}) {
  return JSON.stringify({
    'format-version': 2,
    'current-snapshot-id': files,
    'current-schema-id': 0,
    schemas: [{ 'schema-id': 0, fields: [{ id: 1, name: column, required: true, type: 'long' }] }],
    snapshots: [
      {
        'snapshot-id': files,
        'timestamp-ms': 1.7e12,
        summary: {
          operation: 'append',
          'total-data-files': String(files),
          'total-files-size': String(files * 81_666_666),
        },
      },
    ],
    ...extra,
  })
}

describe('Iceberg', () => {
  it('takes v10 as newer than v2, and escapes the table name', async () => {
    const { tables } = await inspectOverHttp('iceberg', {
      "o'brien_ice/metadata/v1.metadata.json": iceberg(1),
      "o'brien_ice/metadata/v2.metadata.json": iceberg(2),
      "o'brien_ice/metadata/v10.metadata.json": iceberg(10),
    })
    expect(tables[0]).toMatchObject({ format: 'iceberg', activeDataFiles: 10 })
    for (const sql of tables[0]!.safeSqlCommands) expect(sql).toContain("table => 'o''brien_ice'")
  })

  it.each([
    ['v10.metadata.json', 10],
    ['v7.gz.metadata.json', 7],
    ['00012-uuid.metadata.json', 12],
    ['12345678-aaaa-bbbb-cccc-1234567890ab.metadata.json', -1],
    ['version-hint.text', -1],
  ])('reads the version of %s as %i', (name, version) => {
    expect(parseIcebergMetaVersion(`t/metadata/${name}`)).toBe(version)
  })

  it('shows the newest of several UUID-named files, but marks it as a guess', async () => {
    const at = (ms: number) => ({ 'last-updated-ms': ms })
    const files = {
      'i/metadata/12345678-aaaa-bbbb-cccc-1234567890ab.metadata.json': iceberg(
        1,
        'old',
        at(1.7e12),
      ),
      'i/metadata/00000000-ffff-eeee-dddd-1234567890ab.metadata.json': iceberg(
        2,
        'new',
        at(1.8e12),
      ),
    }
    const { tables } = await inspectCloudLakehouseDetailed(bucketOf(files), 'b')
    expect(tables[0]!.schema[0]!.name).toBe('new')
    expect(tables[0]!.incompleteReasons[0]!.code).toBe('ambiguous-latest')
  })

  it('ignores an empty version-hint.text', async () => {
    const files = {
      'i/metadata/version-hint.text': '   ',
      'i/metadata/v0.metadata.json': iceberg(1, 'stale'),
      'i/metadata/v5.metadata.json': iceberg(5, 'fresh'),
    }
    const { tables } = await inspectCloudLakehouseDetailed(bucketOf(files), 'b')
    expect(tables[0]).toMatchObject({ activeDataFiles: 5, schema: [{ name: 'fresh' }] })
  })
})

describe('Lance', () => {
  const manifest = encodeSampleLanceManifest({
    version: 7,
    fields: [
      { id: 0, parentId: -1, name: 'doc_id', logicalType: 'string', nullable: false },
      { id: 1, parentId: -1, name: 'vec', logicalType: 'fixed_size_list:float:768' },
      {
        id: 2,
        parentId: -1,
        name: 'image',
        logicalType: 'struct',
        metadata: { 'ARROW:extension:name': 'lance.blob.v2' },
      },
      { id: 3, parentId: 2, name: 'position', logicalType: 'uint64' },
    ],
    fragments: [
      {
        id: 0,
        physicalRows: 5000,
        files: [{ path: '0.lance', fields: [0, 1, 2], sizeBytes: 2e6 }],
        deletedRows: 250,
      },
      {
        id: 1,
        physicalRows: 5000,
        files: [{ path: '1.lance', fields: [0, 1, 2], sizeBytes: 3e6 }],
      },
    ],
    indices: [
      {
        name: 'vec_idx',
        fields: [1],
        datasetVersion: 7,
        fragmentIds: [0],
        typeUrl: 'type.googleapis.com/lance.table.VectorIndexDetails',
      },
    ],
  })

  it('reads rows, vectors, blobs and index coverage from the manifest', async () => {
    const key = `ml.lance/_versions/${formatLanceV2ManifestName(7)}`
    const { tables } = await inspectOverHttp('lance', { [key]: manifest })
    expect(tables[0]).toMatchObject({
      format: 'lance',
      activeDataFiles: 2,
      activeBytes: 5e6,
      lanceStats: {
        version: 7,
        namingScheme: 'v2',
        physicalRows: 10_000,
        deletedRows: 250,
        logicalRows: 9750,
        vectorColumns: ['vec (vector<float>[768])'],
        blobColumns: ['image'],
        unindexedFragments: 1,
        indices: [{ name: 'vec_idx', columns: ['vec'], indexedFragments: 1 }],
      },
    })
    expect(tables[0]!.schema.find((c) => c.name === 'image')?.type).toBe('blob')
  })

  it('names manifests in both schemes', () => {
    const name = formatLanceV2ManifestName(17)
    expect(name).toHaveLength(20 + '.manifest'.length)
    expect(parseLanceManifestVersion(`_versions/${name}`)).toEqual({ version: 17, scheme: 'v2' })
    expect(parseLanceManifestVersion('_versions/42.manifest')).toEqual({
      version: 42,
      scheme: 'v1',
    })
    expect(parseLanceManifestVersion('_versions/latest_version_hint.json')).toBeNull()
  })

  it('does not report the first page of V1 versions as the latest', async () => {
    const driver = bucketOf(
      { 'l/_versions/1.manifest': manifest, 'l/_versions/2.manifest': manifest },
      { pageSize: 1, loseCursor: true },
    )
    await expect(inspectCloudLanceTable(driver, 'b', 'l/')).rejects.toThrow(MetadataIncompleteError)
    const { tables } = await inspectCloudLakehouseDetailed(driver, 'b', 'l/')
    expect(tables[0]).toMatchObject({ metadataComplete: false })
    expect(tables[0]!.lanceStats).toBeUndefined()
  })

  it.each([
    ['small', [0, 2, 5, 70_000, 70_005]],
    ['with a bitmap container', Array.from({ length: 4200 }, (_, i) => i * 2)],
    ['empty', []],
  ])('round-trips a roaring bitmap: %s', (_name, values) => {
    expect([...decodeRoaringBitmap32(encodeRoaringBitmap32(values))!]).toEqual(values)
  })

  it('refuses a roaring bitmap with a repeated container', () => {
    const view = new DataView(new ArrayBuffer(24))
    view.setUint32(0, 12346, true) // cookie: no run containers
    view.setUint32(4, 2, true) // two containers, both with key 0
    expect(decodeRoaringBitmap32(new Uint8Array(view.buffer))).toBeNull()
  })
})

describe('finding tables', () => {
  it('reads all three formats in the demo bucket, next to a broken one', async () => {
    const sandbox = new SandboxStorageDriver()
    const broken = 'warehouse/broken.lance/_versions/1.manifest'
    await sandbox.putObject('prod-datalake', broken, Buffer.from('not a manifest'))
    const { tables, apiCost } = await inspectCloudLakehouseDetailed(sandbox, 'prod-datalake')
    expect(apiCost.listCalls).toBeLessThanOrEqual(25)
    const byName = (name: string) => tables.find((t) => t.tableName === name)
    expect(byName('broken.lance')).toMatchObject({ metadataComplete: false })
    expect(byName('orders_delta')!.schema.length).toBeGreaterThanOrEqual(5)
    expect(byName('metrics_iceberg')!.snapshots).toHaveLength(2)
    const lance = byName('embeddings.lance')!
    expect(lance).toMatchObject({
      formatVersion: 'Lance v2.1',
      metadataComplete: true,
      healthStatus: 'needs-compaction',
      lanceStats: {
        fragmentCount: 4,
        physicalRows: 577_000,
        deletedRows: 86_500,
        logicalRows: 490_500,
        deletionRatioPct: 15,
        vectorColumns: ['embedding (vector<float>[1536])'],
        blobColumns: ['thumbnail'],
        unindexedFragments: 1,
      },
    })
    const index = lance.lanceStats!.indices!.find((i) => i.name === 'embedding_ivf_pq_idx')
    expect(index).toMatchObject({ indexedFragments: 3, unindexedFragments: 1 })
    expect(lance.safeSqlCommands.join()).toMatch(/compact_files.*optimize_indices/s)
  })

  it('finds tables behind a huge folder with few requests, from metadata alone', async () => {
    const files: Files = {
      'z_warehouse/huge/metadata/v10.metadata.json': iceberg(120_000),
      [`z_warehouse/vecs.lance/_versions/${formatLanceV2ManifestName(5)}`]:
        encodeSampleLanceManifest({
          version: 5,
          fields: [{ id: 0, parentId: -1, name: 'id', logicalType: 'int64' }],
          fragments: [
            {
              id: 0,
              physicalRows: 1_000_000,
              files: [{ path: '0.lance', fields: [0], sizeBytes: 256e6 }],
            },
          ],
        }),
    }
    for (let i = 0; i < 1200; i++) files[`a_logs/2026/01/${i}.json`] = '{}'
    const { tables, apiCost } = await inspectCloudLakehouseDetailed(bucketOf(files), 'b')
    expect(apiCost.listCalls).toBeLessThanOrEqual(20)
    expect(tables).toMatchObject([
      { tableName: 'huge', activeDataFiles: 120_000, activeBytes: 120_000 * 81_666_666 },
      { tableName: 'vecs.lance', lanceStats: { logicalRows: 1_000_000 } },
    ])
  })
})
