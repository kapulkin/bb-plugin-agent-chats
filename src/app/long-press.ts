// Long press on touch screens, where hover actions never show, and right-click
// with a mouse: both open an element's actions. Used by the chat tree's rows
// and the chat view's messages.
import { useEffect, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

/** How long a touch must stay down, without moving, to open an element's actions. */
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;

/**
 * Long press on touch screens (no hover there, so a row's action buttons
 * never show) and right-click with a mouse both call `onLongPress`. `consume`
 * tells the click that ends a long press not to open the chat as well.
 */
export function useLongPress(onLongPress: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const cancel = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    origin.current = null;
  };
  useEffect(() => cancel, []);
  return {
    consume: () => {
      const wasLongPress = fired.current;
      fired.current = false;
      return wasLongPress;
    },
    handlers: {
      onPointerDown: (event: ReactPointerEvent) => {
        if (event.pointerType === "mouse") return;
        fired.current = false;
        origin.current = { x: event.clientX, y: event.clientY };
        timer.current = setTimeout(() => {
          timer.current = null;
          fired.current = true;
          onLongPress();
        }, LONG_PRESS_MS);
      },
      onPointerMove: (event: ReactPointerEvent) => {
        const start = origin.current;
        if (start !== null && Math.hypot(event.clientX - start.x, event.clientY - start.y) > LONG_PRESS_SLOP_PX) cancel();
      },
      onPointerUp: cancel,
      onPointerCancel: cancel,
      onContextMenu: (event: { preventDefault(): void }) => {
        // Mobile browsers also raise this on a long press; the menu just stays open.
        event.preventDefault();
        cancel();
        onLongPress();
      },
    },
  };
}
