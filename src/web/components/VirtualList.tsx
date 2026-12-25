/**
 * Lightweight fixed-row-height virtualized list supporting 5,000+ rows at <16ms render.
 * Pure windowing math is exported for direct unit testing.
 */
import { useMemo, useState, type ReactNode } from 'react'
import { computeVirtualWindow, type VirtualWindow, type VirtualWindowInput } from './virtual-math.ts'

export { computeVirtualWindow, type VirtualWindow, type VirtualWindowInput }

export interface VirtualListProps<T> {
  readonly items: readonly T[]
  readonly rowHeight: number
  readonly height: number
  readonly overscan?: number
  readonly getKey: (item: T, index: number) => string
  readonly renderItem: (item: T, index: number) => ReactNode
  readonly empty?: ReactNode
  readonly ariaLabel?: string
}

export function VirtualList<T>({
  items,
  rowHeight,
  height,
  overscan = 5,
  getKey,
  renderItem,
  empty,
  ariaLabel,
}: VirtualListProps<T>) {
  const [scrollTop, setScrollTop] = useState(0)

  const win = useMemo(
    () => computeVirtualWindow({
      totalCount: items.length,
      rowHeight,
      viewportHeight: height,
      scrollTop,
      overscan,
    }),
    [items.length, rowHeight, height, scrollTop, overscan],
  )

  if (items.length === 0) {
    return <>{empty ?? null}</>
  }

  const slice = items.slice(win.startIndex, win.endIndex)

  return (
    <div
      className="dsho-v3-vlist"
      style={{ height: Math.min(height, win.totalHeight) }}
      role="list"
      aria-label={ariaLabel}
      onScroll={(event) => {
        const nextTop = event.currentTarget.scrollTop
        if (nextTop !== scrollTop) setScrollTop(nextTop)
      }}
    >
      <div className="dsho-v3-vlist-spacer" style={{ height: win.totalHeight }}>
        <div
          className="dsho-v3-vlist-window"
          style={{ transform: `translateY(${win.offsetTop}px)` }}
        >
          {slice.map((item, idx) => {
            const absoluteIndex = win.startIndex + idx
            return (
              <div
                key={getKey(item, absoluteIndex)}
                role="listitem"
                style={{ height: rowHeight }}
              >
                {renderItem(item, absoluteIndex)}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
