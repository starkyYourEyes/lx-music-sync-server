import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { throttle } from './common'
import { syncLog } from './log4js'

/**
 * 先写临时文件并刷盘，再替换原文件：写到一半断电、磁盘写满时，原文件不受影响
 */
export const writeFileAtomic = async(filename: string, data: string) => {
  const temporary = `${filename}.${randomUUID()}.tmp`
  try {
    const file = await fs.promises.open(temporary, 'wx', 0o600)
    try {
      await file.writeFile(data, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    await fs.promises.rename(temporary, filename)
  } catch (error) {
    await fs.promises.unlink(temporary).catch(() => {})
    throw error
  }
}

/**
 * 和 writeFileAtomic 一样，只是没有刷盘：断电前还要用 flushFile 刷过，内容才不会丢
 */
export const replaceFileSync = (filename: string, data: string) => {
  const temporary = `${filename}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, data, { flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, filename)
  } catch (error) {
    fs.rmSync(temporary, { force: true })
    throw error
  }
}

export const flushFile = async(filename: string) => {
  let file: fs.promises.FileHandle
  try {
    file = await fs.promises.open(filename, 'r+')
  } catch (error) {
    // 已经被人删掉了
    if ((error as NodeJS.ErrnoException).code == 'ENOENT') return
    throw error
  }
  try {
    await file.sync()
  } finally {
    await file.close()
  }
}

/**
 * 读取 JSON 文件，不存在或者内容不完整时返回 null。不完整的文件会改名留着，以便人工恢复。
 * 其他读取错误照常抛出：这时文件可能还是好的，不能当作没有
 */
export const readJSONFile = <T>(filename: string, isValid: (data: any) => boolean): T | null => {
  let content: string
  try {
    content = fs.readFileSync(filename, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code != 'ENOENT') throw error
    return null
  }
  try {
    const data = JSON.parse(content)
    if (isValid(data)) return data
  } catch { /* 错误信息里会带上文件的内容，不能写进日志 */ }
  const backup = `${filename}.corrupt-${Date.now()}`
  fs.renameSync(filename, backup)
  syncLog.error('Damaged file moved to', backup)
  return null
}

/**
 * 延迟保存：短时间内多次调用只保存一次，上一次写完才开始下一次。
 * 保存失败时只记日志，等下次调用再存
 */
export const createSaver = (filename: string, save: () => Promise<void>) => {
  let isSaving = false
  let isChanged = false
  const saver = throttle(() => {
    if (isSaving) {
      isChanged = true
      return
    }
    isSaving = true
    void save().catch(error => {
      syncLog.error('Save failed', filename, error)
    }).finally(() => {
      isSaving = false
      if (!isChanged) return
      isChanged = false
      saver()
    })
  })
  return saver
}
