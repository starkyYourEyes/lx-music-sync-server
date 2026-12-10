// Portable profile normalization shared with the desktop and mobile listProfile:1 implementations.
const isRecord = value => value != null && typeof value == 'object' && !Array.isArray(value)
const isPortableCover = value => {
  if (typeof value != 'string' || value.length > 2048) return false
  return value == '' || /^https?:\/\/[^/@\s?#]+(?::\d+)?(?:[/?#][^\s]*)?$/i.test(value)
}
const normalizeProfile = value => {
  if (!isRecord(value)) return {}
  const result = {}
  if (typeof value.description == 'string') result.description = value.description.slice(0, 4000)
  if (isPortableCover(value.coverUrl)) result.coverUrl = value.coverUrl
  if (value.group == 'mine' || value.group == 'external') result.group = value.group
  if (Number.isSafeInteger(value.createdAt) && value.createdAt >= 0) result.createdAt = value.createdAt
  return result
}
module.exports = { isRecord, isPortableCover, normalizeProfile }
