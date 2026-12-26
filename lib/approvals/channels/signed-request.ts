/**
 * The body of a request that must be verified byte for byte, read with a limit:
 * these two addresses are public, and are called by anyone before a signature
 * can be checked. Slack and Discord send a card back with each button pressed,
 * which is a few kilobytes.
 */
const MAX_BYTES = 256 * 1024

/** The exact body, or null when it is larger than Slack or Discord ever sends. */
export async function readSignedBody(req: Request): Promise<string | null> {
  if (Number(req.headers.get('content-length') ?? 0) > MAX_BYTES) return null
  const chunks: Buffer[] = []
  let size = 0
  const reader = req.body?.getReader()
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks).toString('utf8')
}
