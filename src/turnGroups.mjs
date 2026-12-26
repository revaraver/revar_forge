// Half-open ranges. Only the branch containing the active turn is expanded.
// A short final range uses the smallest decimal unit that can contain it.
function partition(start, end, step, active, result) {
  for (let i = start; i < end; i += step) {
    const next = Math.min(i + step, end)
    let unit = step
    while (unit / 10 >= next - i) unit /= 10
    if (unit > 1 && i <= active && active < next) {
      partition(i, next, unit / 10, active, result)
    } else {
      result.push({ start: i, end: next, unit })
    }
  }
  return result
}

export function turnMarkers(count, active) {
  let step = 1
  if (count > 24) while (step * 10 < count) step *= 10
  return partition(0, count, step, active, [])
}

export function turnChildren({ start, end, unit }) {
  return unit === 1 ? [] : partition(start, end, unit / 10, -1, [])
}
