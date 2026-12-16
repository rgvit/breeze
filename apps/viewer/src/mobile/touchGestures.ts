// Pure coordinate and gesture helpers, shared by the mobile UI and its tests.
export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
export const TAP_SLOP = 12;
export const LONG_PRESS_MS = 550;

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function fitRect(box: Size, frame: Size) {
  const scale = Math.min(box.width / frame.width, box.height / frame.height);
  const width = frame.width * scale, height = frame.height * scale;
  return { scale, width, height, x: (box.width - width) / 2, y: (box.height - height) / 2 };
}

export function moveCursor(cursor: Point, delta: Point, scale: number, frame: Size): Point {
  return {
    x: clamp(cursor.x + delta.x / scale, 0, frame.width - 1),
    y: clamp(cursor.y + delta.y / scale, 0, frame.height - 1),
  };
}

export function classifyPress(duration: number, travel: number, cancelled: boolean): 'left' | 'right' | null {
  if (cancelled || travel > TAP_SLOP) return null;
  return duration >= LONG_PRESS_MS ? 'right' : 'left';
}

export function pairGeometry(a: Point, b: Point) {
  return { center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
}

// Keep the content pixel beneath the original midpoint under the current
// midpoint after sizing the video. Both midpoint coordinates are viewport-local.
export function pinchScroll(scroll: Point, oldCenter: Point, newCenter: Point, ratio: number): Point {
  return { x: (scroll.x + oldCenter.x) * ratio - newCenter.x,
    y: (scroll.y + oldCenter.y) * ratio - newCenter.y };
}
