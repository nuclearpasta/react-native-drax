import { Platform } from 'react-native';

import type { DraxPanGestureConfig } from '../../compat';
import { useDragGesture } from '../useDragGesture';

// useDragGesture calls no React hooks itself, so it runs as a plain function
// once its two dependencies are mocked: the compat pan hook (to capture the
// callbacks) and the Drax context (plain `{ value }` objects stand in for
// SharedValues). runOnJS calls through synchronously.
let mockConfig: DraxPanGestureConfig;
jest.mock('../../compat', () => ({
  useDraxPanGesture: (c: DraxPanGestureConfig) => {
    mockConfig = c;
    return {};
  },
}));
jest.mock('react-native-reanimated', () => ({ measure: jest.fn(() => null) }));
jest.mock('react-native-worklets', () => ({
  runOnJS: (fn: (...args: unknown[]) => unknown) => fn,
  runOnUI: (fn: (...args: unknown[]) => unknown) => fn,
}));

const sv = <T>(value: T) => ({ value });
const mockHandleDragEnd = jest.fn();
const mockCtx = {
  draggedIdSV: sv(''),
  receiverIdSV: sv(''),
  rejectedReceiverIdSV: sv(''),
  dragPhaseSV: sv('dragging'),
  hoverPositionSV: sv({ x: 0, y: 0 }),
  dragAbsolutePositionSV: sv({ x: 0, y: 0 }),
  spatialIndexSV: sv([]),
  scrollOffsetsSV: sv([]),
  grabOffsetSV: sv({ x: 0, y: 0 }),
  startPositionSV: sv({ x: 0, y: 0 }),
  rootOffsetSV: sv({ x: 0, y: 0 }),
  needsUpdatesSV: sv(false),
  jsPendingSV: sv(false),
  lastMonitorKeySV: sv(''),
  skippedSV: sv(false),
  handleDragStart: jest.fn(),
  handleReceiverChange: jest.fn(),
  handleDragEnd: mockHandleDragEnd,
};
jest.mock('../useDraxContext', () => ({ useDraxInternalContext: () => mockCtx }));

const event = { x: 0, y: 0, absoluteX: 0, absoluteY: 0 };

describe('useDragGesture end callbacks', () => {
  beforeEach(() => {
    mockHandleDragEnd.mockClear();
    mockCtx.draggedIdSV.value = 'item';
    mockCtx.receiverIdSV.value = 'zone';
    mockCtx.dragPhaseSV.value = 'dragging';
    useDragGesture('item', sv(0) as never, true, 250);
  });

  it('drops on a normal end', () => {
    mockConfig.onDeactivate(event, true);
    mockConfig.onFinalize(event, true);
    expect(mockHandleDragEnd).toHaveBeenCalledTimes(1);
    expect(mockHandleDragEnd).toHaveBeenCalledWith('item', 'zone', false, [], { x: 0, y: 0 });
  });

  it('only cancels, never drops, when the gesture is cancelled', () => {
    mockConfig.onDeactivate(event, false);
    mockConfig.onFinalize(event, false);
    expect(mockHandleDragEnd).toHaveBeenCalledTimes(1);
    expect(mockHandleDragEnd).toHaveBeenCalledWith('item', 'zone', true, [], { x: 0, y: 0 });
  });
});

// With no long-press the drag activates on the first move, too late for the
// touchmove listener to cancel the browser's scroll.
describe('useDragGesture web touch-action', () => {
  const nativeOS = Platform.OS;
  afterEach(() => {
    Platform.OS = nativeOS;
  });
  const touchActionFor = (os: typeof Platform.OS, ...args: unknown[]) => {
    Platform.OS = os;
    (useDragGesture as (...a: unknown[]) => unknown)('item', sv(0), ...args);
    return mockConfig.touchAction;
  };

  it('lets the browser scroll before a long-press', () => {
    expect(touchActionFor('web', true, 250)).toBe('pan-y');
    expect(touchActionFor('web', true, 250, false, true)).toBe('pan-x');
  });

  it('is none without a long-press delay', () => {
    expect(touchActionFor('web', true, 0)).toBe('none');
  });

  it('keeps pan-y on a disabled gesture without a long-press delay', () => {
    expect(touchActionFor('web', false, 0)).toBe('pan-y');
    expect(touchActionFor('web', false, 0, false, true)).toBe('pan-x');
  });

  it('is unset on native', () => {
    expect(touchActionFor('ios', true, 0)).toBeUndefined();
  });
});
