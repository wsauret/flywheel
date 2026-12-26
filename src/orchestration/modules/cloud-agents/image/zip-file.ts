import { open } from "node:fs/promises"
import { crc32 } from "node:zlib"

interface ZipEntry {
  readonly name: string
  readonly content: Blob
}

/** Writes a zip file at `path` whose entries are stored as they are, because their content is compressed already. Each one
 *  is read in parts, so a file of any size takes little memory.
 *  @throws {RangeError} When the file would be over 4 GB, which this form of a zip cannot hold. */
export async function writeZipFile(path: string, entries: readonly ZipEntry[]): Promise<void> {
  const file = await open(path, "w")
  try {
    const directory: Buffer[] = []
    let offset = 0
    const write = async (bytes: Uint8Array): Promise<void> => {
      await file.writeFile(bytes)
      offset += bytes.byteLength
    }
    for (const { name, content } of entries) {
      let checksum = 0
      for await (const chunk of content.stream()) checksum = crc32(chunk, checksum)
      const text = Buffer.from(name)
      /** The fields that the header of an entry and its line in the directory share. */
      const fields = Buffer.alloc(26)
      fields.writeUInt16LE(20, 0)
      // The name is UTF-8, and the date is the first day that the form can state.
      fields.writeUInt16LE(0x0800, 2)
      fields.writeUInt16LE((1 << 5) | 1, 8)
      fields.writeUInt32LE(checksum, 10)
      fields.writeUInt32LE(content.size, 14)
      fields.writeUInt32LE(content.size, 18)
      fields.writeUInt16LE(text.byteLength, 22)
      const line = Buffer.alloc(46)
      line.writeUInt32LE(0x02014b50, 0)
      line.writeUInt16LE(20, 4)
      fields.copy(line, 6)
      line.writeUInt32LE(offset, 42)
      directory.push(line, text)
      await write(Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), fields, text]))
      for await (const chunk of content.stream()) await write(chunk)
    }
    const start = offset
    const lines = Buffer.concat(directory)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(entries.length, 8)
    end.writeUInt16LE(entries.length, 10)
    end.writeUInt32LE(lines.byteLength, 12)
    end.writeUInt32LE(start, 16)
    await write(Buffer.concat([lines, end]))
  } finally {
    await file.close()
  }
}
