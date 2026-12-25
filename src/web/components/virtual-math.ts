/**
 * Pure fixed-row-height virtual list windowing math (zero React/JSX, Node 24 native .ts testable).
 */
export interface VirtualWindowInput {
  readonly totalCount: number
  readonly rowHeight: number
  readonly viewportHeight: number
  readonly scrollTop: number
  readonly overscan?: number
}

export interface VirtualWindow {
  readonly startIndex: number
  readonly endIndex: number
  readonly offsetTop: number
  readonly totalHeight: number
  readonly visibleCount: number
}

export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindow {
  const totalCount = Math.max(0, Math.floor(input.totalCount))
  const rowHeight = Math.max(1, input.rowHeight)
  const viewportHeight = Math.max(0, input.viewportHeight)
  const overscan = Math.max(0, Math.floor(input.overscan ?? 4))
  const totalHeight = totalCount * rowHeight

  if (totalCount === 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      offsetTop: 0,
      totalHeight: 0,
      visibleCount: 0,
    }
  }

  const maxScrollTop = Math.max(0, totalHeight - viewportHeight)
  const clampedScrollTop = Math.min(Math.max(0, input.scrollTop), maxScrollTop)
  const firstVisible = Math.floor(clampedScrollTop / rowHeight)
  const visibleRows = Math.max(1, Math.ceil(viewportHeight / rowHeight))
  const startIndex = Math.max(0, firstVisible - overscan)
  const endIndex = Math.min(totalCount, firstVisible + visibleRows + overscan)

  return {
    startIndex,
    endIndex,
    offsetTop: startIndex * rowHeight,
    totalHeight,
    visibleCount: Math.max(0, endIndex - startIndex),
  }
}
