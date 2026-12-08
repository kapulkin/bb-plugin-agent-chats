// A windowed list for long conversations: only rows near the visible area
// are rendered, the rest are spacers of their measured (or estimated)
// height. Rows are measured as they render; a row above the visible area
// that changes height moves the scroll position by the same amount, so what
// the reader sees stays put. The browser's own scroll anchoring is off on the
// scroller (`overflow-anchor: none`), so the two never adjust twice.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";

/** Rows at or below this count render in full, as short chats always have. */
export const WINDOW_MIN_ROWS = 60;
/** Space between rows, as `space-y-3` gives the full list. */
export const ROW_GAP = 12;
/** The viewport height assumed when the scroller reports none (before layout, or in tests). */
const FALLBACK_VIEWPORT = 800;

export interface WindowRow {
  key: string;
  /** Expected height before the row has been measured. */
  estimate: number;
}

/** First index whose row ends below `y`. */
function indexAt(offsets: number[], y: number): number {
  let low = 0;
  let high = offsets.length - 2;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (offsets[middle + 1]! <= y) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, low);
}

/**
 * The window over `rows` for `scroller`: which rows render, the spacer
 * heights around them, a ref callback that measures a rendered row, and
 * `offsetOf` / `scrollToKey` for jumps. `followEnd` keeps the scroller at the
 * bottom while it is true.
 */
export function useRowWindow(rows: WindowRow[], scroller: RefObject<HTMLDivElement | null>, followEnd: RefObject<boolean>) {
  const heights = useRef(new Map<string, number>());
  const [version, setVersion] = useState(0);
  const [view, setView] = useState({ top: 0, height: 0 });

  const offsets = useMemo(() => {
    const result = [0];
    for (const row of rows) result.push(result.at(-1)! + (heights.current.get(row.key) ?? row.estimate + ROW_GAP));
    return result;
    // `version` changes when a measurement does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, version]);
  const indexOfKey = useMemo(() => new Map(rows.map((row, index) => [row.key, index])), [rows]);
  const latest = useRef({ offsets, indexOfKey });
  latest.current = { offsets, indexOfKey };

  const viewport = view.height > 0 ? view.height : FALLBACK_VIEWPORT;
  const overscan = Math.max(600, viewport * 1.5);
  // While following the end, the window is the end: no first render of rows the pin scrolls away from.
  const top = followEnd.current ? Math.max(0, offsets.at(-1)! - viewport) : view.top;
  const first = rows.length === 0 ? 0 : indexAt(offsets, Math.max(0, top - overscan));
  const last = rows.length === 0 ? -1 : indexAt(offsets, top + viewport + overscan);

  // Measure rendered rows; a change above the first visible row shifts the scroll position with it.
  const observer = useRef<ResizeObserver | null>(null);
  const pending = useRef<Map<Element, number>>(new Map());
  const frame = useRef<number | null>(null);
  const flush = useCallback(() => {
    frame.current = null;
    const element = scroller.current;
    const { offsets: currentOffsets, indexOfKey: currentIndex } = latest.current;
    const visibleFirst = element === null ? 0 : indexAt(currentOffsets, element.scrollTop);
    let shift = 0;
    let changed = false;
    for (const [target, height] of pending.current) {
      const key = (target as HTMLElement).dataset.rowKey;
      if (key === undefined || height <= 0) continue;
      const before = heights.current.get(key);
      if (before === height) continue;
      const index = currentIndex.get(key);
      const old = before ?? (index === undefined ? height : currentOffsets[index + 1]! - currentOffsets[index]!);
      heights.current.set(key, height);
      changed = true;
      if (index !== undefined && index < visibleFirst) shift += height - old;
    }
    pending.current.clear();
    if (!changed) return;
    setVersion((value) => value + 1);
    if (element !== null) {
      if (followEnd.current) {
        requestAnimationFrame(() => {
          element.scrollTop = element.scrollHeight;
        });
      } else if (shift !== 0) {
        element.scrollTop += shift;
      }
    }
  }, [scroller, followEnd]);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const height = entry.borderBoxSize?.[0]?.blockSize ?? (entry.target as HTMLElement).getBoundingClientRect().height;
        pending.current.set(entry.target, Math.round(height));
      }
      if (frame.current === null) frame.current = requestAnimationFrame(flush);
    });
    return () => {
      observer.current?.disconnect();
      observer.current = null;
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, [flush]);
  const measure = useCallback((element: HTMLElement | null) => {
    if (element === null) return;
    observer.current?.observe(element);
  }, []);

  // Track the scroll position and viewport, at most once a frame.
  const scrollFrame = useRef<number | null>(null);
  const onScroll = useCallback(() => {
    if (scrollFrame.current !== null) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null;
      const element = scroller.current;
      if (element !== null) setView({ top: element.scrollTop, height: element.clientHeight });
    });
  }, [scroller]);
  // The viewport, from a resize observer rather than a layout effect: reading the size in a
  // layout effect forced a layout and a second synchronous render on every page of history
  // (measured, 2026-11-25). Also follows the phone keyboard opening and closing.
  useEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    setView({ top: element.scrollTop, height: element.clientHeight });
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(() => setView({ top: element.scrollTop, height: element.clientHeight }));
    resize.observe(element);
    return () => resize.disconnect();
  }, [scroller]);

  const offsetOf = useCallback((key: string) => {
    const index = latest.current.indexOfKey.get(key);
    return index === undefined ? null : latest.current.offsets[index]!;
  }, []);
  /** Scroll so the row starts at the top; again once rows around it are measured. */
  const scrollToKey = useCallback(
    (key: string) => {
      const go = () => {
        const element = scroller.current;
        const offset = offsetOf(key);
        if (element !== null && offset !== null) element.scrollTop = offset;
      };
      go();
      requestAnimationFrame(() => {
        go();
        requestAnimationFrame(go);
      });
    },
    [scroller, offsetOf],
  );

  return {
    first,
    last,
    before: offsets[first] ?? 0,
    after: Math.max(0, (offsets.at(-1) ?? 0) - (offsets[last + 1] ?? 0)),
    measure,
    onScroll,
    offsetOf,
    scrollToKey,
  };
}

/** The windowed rows: spacers around the rendered ones, each wrapped to be measured. */
export function WindowedRows({
  rows,
  window,
  render,
}: {
  rows: WindowRow[];
  window: ReturnType<typeof useRowWindow>;
  render: (index: number) => ReactNode;
}) {
  const shown: ReactNode[] = [];
  for (let index = window.first; index <= window.last && index < rows.length; index += 1) {
    const row = rows[index]!;
    shown.push(
      <div key={row.key} ref={window.measure} data-row-key={row.key} style={{ paddingBottom: ROW_GAP }}>
        {render(index)}
      </div>,
    );
  }
  return (
    <>
      <div aria-hidden style={{ height: window.before }} />
      {shown}
      <div aria-hidden style={{ height: window.after }} />
    </>
  );
}
