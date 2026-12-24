import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

/**
 * 先写临时文件并刷盘，再替换原文件：写到一半断电、磁盘写满时，原文件不受影响
 */
export const writeFileAtomic = async(filename: string, data: string) => {
  const temporary = `${filename}.${randomUUID()}.tmp`
  try {
    const file = await fs.open(temporary, 'wx', 0o600)
    try {
      await file.writeFile(data, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    await fs.rename(temporary, filename)
  } catch (error) {
    await fs.unlink(temporary).catch(() => {})
    throw error
  }
}
