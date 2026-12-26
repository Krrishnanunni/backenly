/**
 * Completing a multipart upload that S3 refuses says why.
 *
 * Production audit (2026-12-05, S9): completing a multipart upload passed the
 * parts to S3 with no error handling. Parts under S3's 5 MiB minimum (every
 * part but the last) failed as an empty 500, and the file stayed
 * "uploading". The route caps a part at 10 MB and never mentioned the minimum.
 *
 * The route runs for real against the test database with STORAGE_DRIVER=s3;
 * S3's answers are stubbed (S3Client.send), shaped as the SDK throws them.
 */
import '@/tests/helpers/real-web-standard'

import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'
import { assertQuotaAvailable, QuotaExceededError } from '@/lib/services/storageQuota'

// The real check, which a test may have answer otherwise once.
jest.mock('@/lib/services/storageQuota', () => {
  const real = jest.requireActual('@/lib/services/storageQuota')
  return { ...real, assertQuotaAvailable: jest.fn(real.assertQuotaAvailable) }
})
const quotaCheck = assertQuotaAvailable as jest.MockedFunction<typeof assertQuotaAvailable>

let ownerId: string
let projectId: string
let serviceKey: string
let bucketId: string
const savedEnv = { ...process.env }

beforeAll(async () => {
  Object.assign(process.env, {
    STORAGE_DRIVER: 's3',
    STORAGE_S3_BUCKET: 'multipart-errors',
    STORAGE_S3_REGION: 'ap-south-1',
    STORAGE_S3_ACCESS_KEY: 'multipart-errors-not-a-real-key',
    STORAGE_S3_SECRET_KEY: 'multipart-errors-not-a-real-secret',
  })
  delete process.env.STORAGE_S3_ENDPOINT
  ownerId = (await prisma.user.create({ data: { email: `multipart-errors-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'owner' } })).id
  projectId = (await prisma.project.create({ data: { name: 'multipart-errors', userId: ownerId } })).id
  bucketId = (await prisma.storageBucket.create({ data: { name: 'videos', projectId } })).id
  const raw = 'svc_' + 'live_' + crypto.randomBytes(24).toString('hex')
  await prisma.apiKey.create({
    data: {
      name: 'multipart-errors', keyPrefix: raw.slice(0, 16), permissions: ['read', 'write', 'admin'],
      capabilities: [], userId: ownerId, projectId, keyType: 'public', serviceRole: true, keyHash: hashApiKey(raw),
    },
  })
  serviceKey = raw
}, 120_000)

afterAll(async () => {
  process.env = savedEnv
  await prisma.storageFile.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.storageBucket.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

/** An open S3 multipart upload's tracking row, as ?action=initiate writes it. */
async function openUpload() {
  const uploadId = crypto.randomUUID()
  const s3Key = `projects/${projectId}/buckets/videos/${uploadId}/clip.mp4`
  const row = await prisma.storageFile.create({
    data: {
      bucketId, projectId, name: `clip-${uploadId.slice(0, 8)}.mp4`, path: s3Key, size: BigInt(12 * 1024 * 1024), mimeType: 'video/mp4', isPublic: false,
      metadata: { uploadId, s3UploadId: `S3-${uploadId}`, s3Key, status: 'uploading' },
    },
    select: { id: true },
  })
  return { uploadId, s3Key, rowId: row.id }
}

/** S3 as the SDK reports a refusal: an error named for S3's code. */
function s3Error(name: string, status: number) {
  const e = new Error(`S3 says ${name}`) as Error & { $metadata: unknown; $fault: string }
  e.name = name
  e.$metadata = { httpStatusCode: status }
  e.$fault = status >= 500 ? 'server' : 'client'
  return e
}

/**
 * Run one step with S3 answering `complete` for CompleteMultipartUpload (and
 * `part` for UploadPart); returns the answer and the commands sent.
 */
async function withS3<T>(complete: () => unknown, step: () => Promise<T>, part: () => unknown = () => ({ ETag: '"part"' })) {
  const { S3Client } = await import('@aws-sdk/client-s3')
  const sent: Array<{ name: string; input: any }> = []
  const send = jest.spyOn(S3Client.prototype, 'send').mockImplementation(async (cmd: any) => {
    const name = cmd?.constructor?.name
    sent.push({ name, input: cmd.input })
    if (name === 'CompleteMultipartUploadCommand') return complete()
    if (name === 'UploadPartCommand') return part()
    return {}
  })
  try {
    return { result: await step(), sent }
  } finally {
    send.mockRestore()
  }
}

async function complete(uploadId: string, parts: unknown = [{ partNumber: 1, etag: '"a"' }, { partNumber: 2, etag: '"b"' }]) {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/upload-multipart/route')
  const res = await POST(
    new NextRequest(`http://test.local/api/v1/${projectId}/storage/upload-multipart?action=complete&uploadId=${uploadId}&totalParts=2`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': serviceKey },
      body: JSON.stringify({ parts }),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

async function putPart(uploadId: string, partNumber: number, totalParts: number, bytes: number) {
  const { PUT } = await import('@/app/api/v1/[projectId]/storage/upload-multipart/route')
  const res = await PUT(
    new NextRequest(`http://test.local/api/v1/${projectId}/storage/upload-multipart?action=upload&uploadId=${uploadId}&partNumber=${partNumber}&totalParts=${totalParts}`, {
      method: 'PUT',
      headers: { 'x-api-key': serviceKey },
      body: Buffer.alloc(bytes),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

const statusOf = async (rowId: string) => {
  const row = await prisma.storageFile.findUnique({ where: { id: rowId }, select: { metadata: true } })
  return row ? (row.metadata as { status?: string }).status : 'gone'
}

describe('completing a multipart upload S3 refuses', () => {
  it('parts too small: 400 with the rule, and the upload is aborted', async () => {
    const up = await openUpload()
    const { result, sent } = await withS3(() => { throw s3Error('EntityTooSmall', 400) }, () => complete(up.uploadId))
    expect(result.status).toBe(400)
    expect(result.body.error).toMatchObject({ code: 'BAD_REQUEST', details: { reason: 'PART_TOO_SMALL' } })
    expect(result.body.error.message).toMatch(/at least 5 MiB/)
    expect(sent.map((c) => c.name)).toContain('AbortMultipartUploadCommand')
    expect(sent.find((c) => c.name === 'AbortMultipartUploadCommand')?.input).toMatchObject({ Key: up.s3Key, UploadId: `S3-${up.uploadId}` })
    expect(await statusOf(up.rowId)).toBe('gone')
  }, 60_000)

  it('a wrong parts list: 400, and the upload stays open for a corrected one', async () => {
    const up = await openUpload()
    const { result, sent } = await withS3(() => { throw s3Error('InvalidPart', 400) }, () => complete(up.uploadId))
    expect(result.status).toBe(400)
    expect(result.body.error.details).toEqual({ reason: 'INVALID_PARTS' })
    expect(sent.map((c) => c.name)).not.toContain('AbortMultipartUploadCommand')
    expect(await statusOf(up.rowId)).toBe('uploading')
  }, 60_000)

  it('an upload S3 no longer has: 409, and its row is gone', async () => {
    const up = await openUpload()
    const { result } = await withS3(() => { throw s3Error('NoSuchUpload', 404) }, () => complete(up.uploadId))
    expect(result.status).toBe(409)
    expect(result.body.error.details).toEqual({ reason: 'UPLOAD_NOT_OPEN' })
    expect(await statusOf(up.rowId)).toBe('gone')
  }, 60_000)

  it('S3 having trouble: 503, try again, the upload kept', async () => {
    const up = await openUpload()
    const { result } = await withS3(() => { throw s3Error('SlowDown', 503) }, () => complete(up.uploadId))
    expect(result.status).toBe(503)
    expect(result.body.error.details).toEqual({ reason: 'STORAGE_UNAVAILABLE' })
    expect(await statusOf(up.rowId)).toBe('uploading')
  }, 60_000)

  it('an empty parts list is refused before S3 is asked', async () => {
    const up = await openUpload()
    const { result, sent } = await withS3(() => { throw s3Error('MalformedXML', 400) }, () => complete(up.uploadId, []))
    expect(result.status).toBe(400)
    expect(sent.map((c) => c.name)).not.toContain('CompleteMultipartUploadCommand')
  }, 60_000)
})

describe('a part under 5 MiB before the last', () => {
  it('is refused when it is sent, and the last part may be small', async () => {
    const up = await openUpload()
    const small = await withS3(() => ({}), () => putPart(up.uploadId, 1, 2, 1024 * 1024))
    expect(small.result.status).toBe(400)
    expect(small.result.body.error.details).toEqual({ reason: 'PART_TOO_SMALL' })
    expect(small.sent.map((c) => c.name)).not.toContain('UploadPartCommand')
    const last = await withS3(() => ({}), () => putPart(up.uploadId, 2, 2, 1024))
    expect(last.result.status).toBe(200)
    expect(last.sent.map((c) => c.name)).toContain('UploadPartCommand')
  }, 60_000)
})

/**
 * Uploading a part S3 refuses says why, too: every refusal was answered 500
 * with S3's own message.
 */
describe('a part S3 refuses', () => {
  const MiB = 1024 * 1024
  const noCompletion = () => ({})

  it('an upload S3 no longer has: 409, and its row is gone', async () => {
    const up = await openUpload()
    const { result } = await withS3(noCompletion, () => putPart(up.uploadId, 2, 2, 1024), () => { throw s3Error('NoSuchUpload', 404) })
    expect(result.status).toBe(409)
    expect(result.body.error).toMatchObject({ code: 'CONFLICT', details: { reason: 'UPLOAD_NOT_OPEN' } })
    expect(await statusOf(up.rowId)).toBe('gone')
  }, 60_000)

  it('a mistake in the part: 400, and the upload stays open', async () => {
    const up = await openUpload()
    const { result } = await withS3(noCompletion, () => putPart(up.uploadId, 1, 2, 5 * MiB), () => { throw s3Error('InvalidArgument', 400) })
    expect(result.status).toBe(400)
    expect(result.body.error).toMatchObject({ code: 'BAD_REQUEST', details: { reason: 'INVALID_PART' } })
    expect(await statusOf(up.rowId)).toBe('uploading')
  }, 60_000)

  it('S3 having trouble: 503, send the part again, the upload kept', async () => {
    const up = await openUpload()
    const { result } = await withS3(noCompletion, () => putPart(up.uploadId, 2, 2, 1024), () => { throw s3Error('InternalError', 500) })
    expect(result.status).toBe(503)
    expect(result.body.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', details: { reason: 'STORAGE_UNAVAILABLE' } })
    expect(await statusOf(up.rowId)).toBe('uploading')
  }, 60_000)

  it('never answers with S3’s own words', async () => {
    const up = await openUpload()
    const { result } = await withS3(noCompletion, () => putPart(up.uploadId, 2, 2, 1024), () => { throw s3Error('AccessDenied', 403) })
    expect(result.status).toBe(503)
    expect(JSON.stringify(result.body)).not.toContain('S3 says')
  }, 60_000)
})

describe('S3 multipart bucket file rules, size limits, and assembled measurement (#1110)', () => {
  async function initiateS3(body: Record<string, unknown>) {
    const { POST } = await import('@/app/api/v1/[projectId]/storage/upload-multipart/route')
    return withS3(
      () => ({}),
      async () => {
        const res = await POST(
          new NextRequest(`http://test.local/api/v1/${projectId}/storage/upload-multipart?action=initiate`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-api-key': serviceKey },
            body: JSON.stringify(body),
          }),
          { params: Promise.resolve({ projectId }) },
        )
        return { status: res.status, body: await res.json() }
      },
    )
  }

  it('rejects blocked executables, disallowed MIME types, oversized files, and non-integer contentLength before S3 CreateMultipartUploadCommand', async () => {
    const bucket = await prisma.storageBucket.create({
      data: {
        name: `images-cap-${crypto.randomBytes(4).toString('hex')}`,
        projectId,
        maxFileSizeBytes: BigInt(1024 * 1024),
        allowedMimeTypes: ['image/png', 'image/jpeg'],
        allowedExtensions: ['.png', '.jpg'],
        blockExecutables: true,
      },
    })

    const exe = await initiateS3({ bucket: bucket.name, filename: 'payload.exe', contentType: 'application/octet-stream', contentLength: 2048 })
    expect(exe.result.status).toBe(400)
    expect(exe.result.body.error.details.reason).toBe('EXECUTABLE_BLOCKED')
    expect(exe.sent.map((c) => c.name)).not.toContain('CreateMultipartUploadCommand')

    const wrongType = await initiateS3({ bucket: bucket.name, filename: 'clip.mp4', contentType: 'video/mp4', contentLength: 2048 })
    expect(wrongType.result.status).toBe(400)
    expect(wrongType.result.body.error.details.reason).toBe('EXTENSION_NOT_ALLOWED')
    expect(wrongType.sent.map((c) => c.name)).not.toContain('CreateMultipartUploadCommand')

    const mimeOnlyBucket = await prisma.storageBucket.create({
      data: {
        name: `mime-only-${crypto.randomBytes(4).toString('hex')}`,
        projectId,
        maxFileSizeBytes: BigInt(1024 * 1024),
        allowedMimeTypes: ['image/png'],
        allowedExtensions: [],
        blockExecutables: true,
      },
    })
    const wrongMime = await initiateS3({ bucket: mimeOnlyBucket.name, filename: 'clip.mp4', contentType: 'video/mp4', contentLength: 2048 })
    expect(wrongMime.result.status).toBe(400)
    expect(wrongMime.result.body.error.details.reason).toBe('MIME_TYPE_NOT_ALLOWED')
    expect(wrongMime.sent.map((c) => c.name)).not.toContain('CreateMultipartUploadCommand')

    const tooBig = await initiateS3({ bucket: bucket.name, filename: 'photo.png', contentType: 'image/png', contentLength: 2 * 1024 * 1024 })
    expect(tooBig.result.status).toBe(413)
    expect(tooBig.result.body.error.details.reason).toBe('FILE_TOO_LARGE')
    expect(tooBig.sent.map((c) => c.name)).not.toContain('CreateMultipartUploadCommand')

    const fractional = await initiateS3({ bucket: bucket.name, filename: 'photo.png', contentType: 'image/png', contentLength: 1.5 })
    expect(fractional.result.status).toBe(400)
    expect(fractional.sent.map((c) => c.name)).not.toContain('CreateMultipartUploadCommand')

    // application/octet-stream infers MIME from extension like signed-upload (#590).
    const allowed = await initiateS3({ bucket: bucket.name, filename: 'photo.png', contentType: 'application/octet-stream', contentLength: 2048 })
    expect(allowed.result.status).toBe(200)
    expect(allowed.sent.map((c) => c.name)).toContain('CreateMultipartUploadCommand')
  }, 60_000)

  it('rejects S3 complete and deletes the assembled object when HeadObject size exceeds bucket maxFileSizeBytes', async () => {
    const bucket = await prisma.storageBucket.create({
      data: {
        name: `capped-${crypto.randomBytes(4).toString('hex')}`,
        projectId,
        maxFileSizeBytes: BigInt(1024),
        allowedMimeTypes: ['image/png'],
        allowedExtensions: ['.png'],
      },
    })
    const uploadId = crypto.randomUUID()
    const s3Key = `projects/${projectId}/buckets/${bucket.name}/${uploadId}/photo.png`
    const row = await prisma.storageFile.create({
      data: {
        bucketId: bucket.id,
        projectId,
        name: `photo-${uploadId.slice(0, 8)}.png`,
        path: s3Key,
        size: BigInt(512),
        mimeType: 'image/png',
        isPublic: false,
        metadata: { uploadId, s3UploadId: `S3-${uploadId}`, s3Key, status: 'uploading' },
      },
      select: { id: true },
    })

    const { S3Client } = await import('@aws-sdk/client-s3')
    const sent: string[] = []
    const send = jest.spyOn(S3Client.prototype, 'send').mockImplementation(async (cmd: any) => {
      const name = cmd?.constructor?.name
      sent.push(name)
      if (name === 'CompleteMultipartUploadCommand') return { ETag: '"done"' }
      if (name === 'HeadObjectCommand') return { ContentLength: 4096 }
      return {}
    })
    try {
      const res = await complete(uploadId)
      expect(res.status).toBe(413)
      expect(res.body.error.details.reason).toBe('FILE_TOO_LARGE')
      expect(sent).toContain('HeadObjectCommand')
      expect(sent).toContain('DeleteObjectCommand')
      expect(await statusOf(row.id)).toBe('gone')
    } finally {
      send.mockRestore()
    }
  }, 60_000)

  it('records and meters the real HeadObject ContentLength on S3 complete even for non-policy buckets', async () => {
    const uploadId = crypto.randomUUID()
    const s3Key = `projects/${projectId}/buckets/videos/${uploadId}/real-size.mp4`
    const row = await prisma.storageFile.create({
      data: {
        bucketId,
        projectId,
        name: `real-${uploadId.slice(0, 8)}.mp4`,
        path: s3Key,
        size: BigInt(100),
        mimeType: 'video/mp4',
        isPublic: false,
        metadata: { uploadId, s3UploadId: `S3-${uploadId}`, s3Key, status: 'uploading' },
      },
      select: { id: true },
    })

    const { S3Client } = await import('@aws-sdk/client-s3')
    const send = jest.spyOn(S3Client.prototype, 'send').mockImplementation(async (cmd: any) => {
      const name = cmd?.constructor?.name
      if (name === 'CompleteMultipartUploadCommand') return { ETag: '"real"' }
      if (name === 'HeadObjectCommand') return { ContentLength: 654321 }
      return {}
    })
    try {
      const res = await complete(uploadId)
      expect(res.status).toBe(200)
      const saved = await prisma.storageFile.findUnique({ where: { id: row.id }, select: { size: true } })
      expect(saved?.size).toBe(BigInt(654321))
    } finally {
      send.mockRestore()
    }
  }, 60_000)

  /** Complete with S3 answering `head` when it is asked what it put together. */
  async function completeMeasured(uploadId: string, head: () => unknown) {
    const { S3Client } = await import('@aws-sdk/client-s3')
    const sent: Array<{ name: string; input: any }> = []
    const send = jest.spyOn(S3Client.prototype, 'send').mockImplementation(async (cmd: any) => {
      const name = cmd?.constructor?.name
      sent.push({ name, input: cmd.input })
      return name === 'HeadObjectCommand' ? head() : {}
    })
    try {
      return { ...(await complete(uploadId)), sent }
    } finally {
      send.mockRestore()
    }
  }

  it.each([
    ['S3 does not answer', () => { throw s3Error('InternalError', 500) }],
    ['S3 gives no size', () => ({})],
  ])('stores nothing on the declared size alone: %s', async (_when, head) => {
    const up = await openUpload()
    const res = await completeMeasured(up.uploadId, head)
    expect(res.status).toBe(503)
    expect(res.sent.find((c) => c.name === 'DeleteObjectCommand')?.input).toMatchObject({ Key: up.s3Key })
    expect(await statusOf(up.rowId)).toBe('gone')
  }, 60_000)

  it('refuses an assembled file the plan has no room for, and removes it', async () => {
    const up = await openUpload()
    quotaCheck.mockImplementationOnce(async (_project, size) => {
      throw new QuotaExceededError(`no room for ${size}`, {} as any)
    })
    const res = await completeMeasured(up.uploadId, () => ({ ContentLength: 7 * 1024 * 1024 }))
    expect(res.status).toBe(413)
    expect(res.body.error).toMatchObject({ code: 'PLAN_LIMIT_EXCEEDED', message: `no room for ${7 * 1024 * 1024}` })
    expect(res.sent.map((c) => c.name)).toContain('DeleteObjectCommand')
    expect(await statusOf(up.rowId)).toBe('gone')
  }, 60_000)

  it('leaves no file behind when the plan cannot be read', async () => {
    const up = await openUpload()
    quotaCheck.mockRejectedValueOnce(new Error('database away'))
    const res = await completeMeasured(up.uploadId, () => ({ ContentLength: 1024 }))
    expect(res.status).toBe(503)
    expect(res.sent.map((c) => c.name)).toContain('DeleteObjectCommand')
    expect(await statusOf(up.rowId)).toBe('gone')
  }, 60_000)

  it('gives a file sent without a type the one its extension names, on both drivers', async () => {
    const bucket = await prisma.storageBucket.create({ data: { name: `clips-${crypto.randomBytes(4).toString('hex')}`, projectId, allowedMimeTypes: ['video/mp4'], allowedExtensions: [] } })
    const body = { bucket: bucket.name, filename: 'clip.mp4', contentType: 'application/octet-stream', contentLength: 2048 }
    const typeOf = async (uploadId: string) =>
      (await prisma.storageFile.findFirst({ where: { projectId, metadata: { path: ['uploadId'], equals: uploadId } } }))?.mimeType

    const onS3 = await initiateS3(body)
    expect(onS3.result.status).toBe(200)
    expect(onS3.sent.find((c) => c.name === 'CreateMultipartUploadCommand')?.input.ContentType).toBe('video/mp4')
    expect(await typeOf(onS3.result.body.data.uploadId)).toBe('video/mp4')

    process.env.STORAGE_DRIVER = 'local'
    try {
      const local = await initiateS3(body)
      expect(local.result.body.data.driver).toBe('local')
      expect(await typeOf(local.result.body.data.uploadId)).toBe('video/mp4')
    } finally {
      process.env.STORAGE_DRIVER = 's3'
    }
  }, 60_000)

  it.each([-1, 0, 1.5, '2048', 1e300])('refuses a contentLength of %p before anything is opened', async (contentLength) => {
    const { result, sent } = await initiateS3({ filename: 'photo.png', contentType: 'image/png', contentLength, bucket: 'videos' })
    expect(result.status).toBe(400)
    expect(sent).toEqual([])
  }, 60_000)
})
