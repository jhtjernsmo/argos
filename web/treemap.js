// Squarified treemap (Bruls, Huizing and van Wijk): lays out weighted items in a rectangle
// with boxes as close to square as the weights allow. Pure, shared by the page and the tests.

function worst(row, side, scale) {
  const areas = row.map((i) => i.value * scale)
  const sum = areas.reduce((a, b) => a + b, 0)
  const max = Math.max(...areas)
  const min = Math.min(...areas)
  return Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min))
}

/**
 * Lays out `items` ({ value, ... }) in the rectangle and returns new objects with x, y, w, h.
 * Items with no value are left out.
 */
export function squarify(items, rect) {
  const rest = items.filter((i) => i.value > 0).sort((a, b) => b.value - a.value)
  const total = rest.reduce((s, i) => s + i.value, 0)
  if (!total || rect.w <= 0 || rect.h <= 0) return []
  const scale = (rect.w * rect.h) / total
  let { x, y, w, h } = rect
  const out = []
  while (rest.length) {
    const side = Math.min(w, h)
    let row = [rest.shift()]
    while (rest.length && worst([...row, rest[0]], side, scale) <= worst(row, side, scale)) row = [...row, rest.shift()]
    const sum = row.reduce((s, i) => s + i.value * scale, 0)
    let offset = 0
    if (w >= h) {
      const cw = sum / h
      for (const i of row) {
        const ih = (i.value * scale) / cw
        out.push({ ...i, x, y: y + offset, w: cw, h: ih })
        offset += ih
      }
      x += cw
      w -= cw
    } else {
      const rh = sum / w
      for (const i of row) {
        const iw = (i.value * scale) / rh
        out.push({ ...i, x: x + offset, y, w: iw, h: rh })
        offset += iw
      }
      y += rh
      h -= rh
    }
  }
  return out
}
