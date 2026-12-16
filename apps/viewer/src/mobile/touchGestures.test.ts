import { describe, expect, it } from 'vitest';
import { classifyPress, fitRect, moveCursor, pairGeometry, pinchScroll } from './touchGestures';

describe('mobile gestures', () => {
  it('fits a widescreen frame in portrait without counting black bars', () => {
    expect(fitRect({ width: 400, height: 800 }, { width: 1600, height: 900 }))
      .toEqual({ scale: .25, width: 400, height: 225, x: 0, y: 287.5 });
  });
  it('moves in remote pixel coordinates and clamps edges', () => {
    expect(moveCursor({ x: 100, y: 100 }, { x: 10, y: -20 }, .25, { width: 1600, height: 900 }))
      .toEqual({ x: 140, y: 20 });
    expect(moveCursor({ x: 1590, y: 5 }, { x: 20, y: -20 }, .25, { width: 1600, height: 900 }))
      .toEqual({ x: 1599, y: 0 });
  });
  it('classifies taps, held taps, movement and cancellation', () => {
    expect(classifyPress(100, 2, false)).toBe('left');
    expect(classifyPress(650, 3, false)).toBe('right');
    expect(classifyPress(100, 20, false)).toBeNull();
    expect(classifyPress(650, 20, false)).toBeNull();
    expect(classifyPress(100, 1, true)).toBeNull();
  });
  it('anchors a pinch and pans at constant scale', () => {
    expect(pairGeometry({ x: 0, y: 0 }, { x: 60, y: 80 }))
      .toEqual({ center: { x: 30, y: 40 }, distance: 100 });
    expect(pinchScroll({ x: 40, y: 50 }, { x: 100, y: 150 }, { x: 110, y: 130 }, 2))
      .toEqual({ x: 170, y: 270 });
    expect(pinchScroll({ x: 40, y: 50 }, { x: 100, y: 150 }, { x: 110, y: 130 }, 1))
      .toEqual({ x: 30, y: 70 });
  });
});
