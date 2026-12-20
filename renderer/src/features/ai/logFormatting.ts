export function formatDuration(durationMs?: number): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return '未记录'
  return `${durationMs / 1000}s`
}

const finishReasons = new Map([
  ['tool-calls', '调用工具'],
  ['stop', '正常结束'],
  ['length', '达到长度上限'],
  ['content-filter', '内容过滤'],
  ['error', '生成出错'],
  ['other', '其他'],
  ['unknown', '未知']
])

export function formatFinishReason(reason?: string): string {
  return reason ? finishReasons.get(reason) ?? reason : '—'
}
