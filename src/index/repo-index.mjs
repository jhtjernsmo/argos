// One repository's index, opened once and kept fresh: changed files are re-indexed before a query.

import { updateIndex } from './indexer.mjs'
import { indexPath, openIndex } from './store.mjs'

const REFRESH_MIN_MS = 1500 // queries closer together than this reuse the last refresh

export function openRepoIndex(root, { file = indexPath(root), log = () => {} } = {}) {
  const db = openIndex(file)
  let last = 0
  let running = null
  return {
    db,
    root,
    file,
    /** Re-indexes changed files unless that was done a moment ago. */
    refresh({ force = false } = {}) {
      if (running) return running
      if (!force && Date.now() - last < REFRESH_MIN_MS) return Promise.resolve(null)
      running = updateIndex(root, db)
        .then((stats) => {
          last = Date.now()
          if (stats.parsed || stats.removed) log(`indexed ${stats.parsed} changed, ${stats.removed} removed files in ${stats.ms} ms`)
          return stats
        })
        .finally(() => {
          running = null
        })
      return running
    },
    close: () => db.close(),
  }
}
