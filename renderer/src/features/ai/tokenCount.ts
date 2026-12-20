const compactTokens = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })
const exactTokens = new Intl.NumberFormat('en-US')

export function formatTokenCount(value: number | undefined, exact = false): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
  return (exact ? exactTokens : compactTokens).format(value)
}
