// A new pairing can replay orphan metadata after its last baseline was collected.
// A fixed-size Bloom filter remembers retired IDs. A possible match waits for
// list:1 membership on the originating peer, so a collision never deletes its edit.
import { createHash } from 'node:crypto'

const bytes = 8192
function offsets(id: string) {
  const hash = createHash('sha256').update(id).digest()
  return [0, 2, 4, 6].map(offset => hash.readUInt16LE(offset))
}

export function readDeletionFilter(encoded: string): Buffer {
  const bits = Buffer.from(encoded, 'base64')
  if (bits.length != bytes || bits.toString('base64') != encoded) throw new Error('Invalid playlist deletion filter')
  return bits
}

export function containsDeletion(bits: Buffer, id: string) {
  return offsets(id).every(bit => (bits[bit >> 3] & (1 << (bit % 8))) != 0)
}

export function addDeletions(previous: Buffer | undefined, ids: string[]) {
  const bits = previous ? Buffer.from(previous) : Buffer.alloc(bytes)
  for (const id of ids) {
    for (const bit of offsets(id)) bits[bit >> 3] |= 1 << (bit % 8)
  }
  return bits
}
