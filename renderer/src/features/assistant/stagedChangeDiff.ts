import { diffRows } from '@shared/text-diff'
import type { TextDiffRow } from '@shared/text-diff'
import type { StagedChange } from '@shared/assistant-runtime'

type DiffInput = Pick<StagedChange, 'id' | 'before' | 'after' | 'status'>
export type StagedChangeDiff = {
  before: string
  after: string
  rows: TextDiffRow[]
  added: string[]
  removed: string[]
}

/** Scoped to the visible component; status changes reuse results and removed items are released. */
export function buildStagedChangeDiffs(
  changes: readonly DiffInput[],
  previous: ReadonlyMap<string, StagedChangeDiff>
): Map<string, StagedChangeDiff> {
  const next = new Map<string, StagedChangeDiff>()
  for (const change of changes) {
    if (change.status === 'streaming') continue
    const cached = previous.get(change.id)
    if (cached && cached.before === change.before && cached.after === change.after) {
      next.set(change.id, cached)
      continue
    }
    const rows = diffRows(change.before, change.after)
    next.set(change.id, {
      before: change.before,
      after: change.after,
      rows,
      added: rows.filter((row) => row.type === 'add').slice(0, 3).map((row) => row.line),
      removed: rows.filter((row) => row.type === 'del').slice(0, 3).map((row) => row.line)
    })
  }
  return next
}
