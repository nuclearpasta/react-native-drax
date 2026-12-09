import { act, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Platform } from 'react-native';
import { create } from 'react-test-renderer';

import { useCallbackDispatch } from '../hooks/useCallbackDispatch';
import { useSortableList } from '../hooks/useSortableList';
import { SortableContainer } from '../SortableContainer';
import { SortableItem } from '../SortableItem';
import type { DraxViewProps, SortableListHandle, SpatialEntry } from '../types';

// A press that starts right around a drop's snap end must drag the row it
// pressed. Cells are index-keyed (as in DraxList), and the native touch stays
// with the cell it began on. The flush after the parent's echo renders another
// item in that cell; if it lands between touch-down and the long-press
// activation, the drag picks up the new item (B pressed, C dragged).
// Same harness as SortableContainer.reorderAtRelease.test.tsx, with cells
// keyed and recorded by index.

const mockDraxProps = new Map<string, DraxViewProps>();
jest.mock('../DraxView', () => ({
  DraxView: (props: DraxViewProps & { children?: ReactNode }) => {
    const payload = props.payload as { index?: number } | undefined;
    const id = props.monitoring ? props.id ?? '' : `cell${payload?.index}`;
    mockDraxProps.set(id, props);
    props.registration?.({ id, measure: () => {} } as never);
    return props.children ?? null;
  },
}));

interface MockSnap { to: unknown; cb?: (finished: boolean) => void }
const isMockSnap = (v: unknown): v is MockSnap => typeof v === 'object' && v !== null && 'mockSnap' in v;
jest.mock('react-native-reanimated', () => {
  const { useState: useStateMock } = jest.requireActual('react');
  return {
    __esModule: true,
    default: { View: ({ children }: { children?: ReactNode }) => children ?? null },
    useSharedValue: <T,>(value: T) => useStateMock(() => ({ value }))[0],
    useDerivedValue: () => ({ value: false }),
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => false,
    measure: () => null,
    withDelay: (_d: number, a: unknown) => a,
    withTiming: (to: unknown, _c: unknown, cb?: (f: boolean) => void) => ({ mockSnap: true, to, cb }),
    withSpring: <T,>(v: T) => v,
    Easing: { linear: undefined },
  };
});
// The web tests' drags would add window touch listeners (none in jest).
jest.mock('../webTouchScroll', () => ({ setWebTouchScrollBlocked: () => {} }));
const mockUIQueue: (() => void)[] = [];
const mockJSQueue: (() => void)[] = [];
jest.mock('react-native-worklets', () => ({
  runOnUI: <A extends unknown[]>(fn: (...a: A) => void) => (...a: A) => { mockUIQueue.push(() => fn(...a)); },
  runOnJS: <A extends unknown[]>(fn: (...a: A) => void) => (...a: A) => { mockJSQueue.push(() => fn(...a)); },
}));

const makeHoverPositionSV = () => {
  let current: unknown = { x: 0, y: 0 };
  let snap: MockSnap | undefined;
  return {
    get value() { return current; },
    set value(next: unknown) {
      const running = snap; snap = undefined; running?.cb?.(false);
      if (isMockSnap(next)) snap = next; else current = next;
    },
    finishSnap() { const r = snap!; snap = undefined; current = r.to; r.cb?.(true); },
    get snapTarget() { return snap?.to; },
  };
};
const sv = <T,>(value: T) => ({ value });
const ROW = 50;
const KEYS = ['A', 'B', 'C', 'D', 'E'];
const entry = (id: string, parentIndex: number, x: number, y: number, w: number, h: number, monitor = false) =>
  ({ id, x, y, width: w, height: h, parentIndex, receptive: !monitor, monitoring: monitor, draggable: !monitor } as SpatialEntry);
const spatial = (keys: string[] = KEYS) => [
  entry('list', -1, 0, 0, 100, ROW * keys.length, true),
  ...keys.map((_k, i) => entry(`cell${i}`, 0, 0, i * ROW, 100, ROW)),
];
const mockCtx = {
  hoverReadySV: sv(false), dragPhaseSV: sv<string>('idle'), draggedIdSV: sv(''), receiverIdSV: sv(''),
  rejectedReceiverIdSV: sv(''), hoverPositionSV: makeHoverPositionSV(), dragAbsolutePositionSV: sv({ x: 0, y: 0 }),
  hoverDimsSV: sv({ x: 0, y: 0 }), spatialIndexSV: sv(spatial()), scrollOffsetsSV: sv([] as { x: number; y: number }[]),
  grabOffsetSV: sv({ x: 0, y: 0 }), startPositionSV: sv({ x: 0, y: 0 }), rootOffsetSV: sv({ x: 0, y: 0 }),
  needsUpdatesSV: sv(false),
  rootViewRef: { current: null }, hoverClearDeferredRef: { current: false },
  setHoverContent: (content: ReactNode) => {
    if (content != null) mockUIQueue.push(() => { mockCtx.dragPhaseSV.value = 'dragging'; mockCtx.hoverReadySV.value = true; });
  },
  handleDragStart: (() => {}) as ReturnType<typeof useCallbackDispatch>['handleDragStart'],
  handleReceiverChange: (() => {}) as ReturnType<typeof useCallbackDispatch>['handleReceiverChange'],
  handleDragEnd: (() => {}) as ReturnType<typeof useCallbackDispatch>['handleDragEnd'],
};
jest.mock('../hooks/useDraxContext', () => ({ useDraxContext: () => mockCtx }));

const Dispatcher = () => {
  const dispatch = useCallbackDispatch({
    ...mockCtx,
    getViewEntry: (id: string) => {
      const props = mockDraxProps.get(id);
      if (!props) return undefined;
      const entries = mockCtx.spatialIndexSV.value;
      const index = entries.findIndex((e) => e.id === id);
      const e = entries[index]!;
      return { id, parentId: entries[e.parentIndex]?.id, spatialIndex: index,
        measurements: { x: e.x, y: e.y, width: e.width, height: e.height }, props };
    },
    hoverStylesRef: { current: null },
    droppedItemsRef: { current: new Map() },
  } as never);
  Object.assign(mockCtx, dispatch);
  return null;
};

let sortable: SortableListHandle<string>;
const onDragStart = jest.fn();
const List = ({ onReorder, echo }: { onReorder: jest.Mock; echo: boolean }) => {
  const [data, setData] = useState<string[]>(KEYS);
  const handle = useSortableList({
    id: 'list', data, keyExtractor: (i) => i, onDragStart,
    onReorder: (event) => { onReorder(event); if (echo) setData(event.data); },
  });
  useLayoutEffect(() => { sortable = handle; });
  return (
    <SortableContainer sortable={handle} scrollRef={{ current: null }}>
      {handle.data.map((item, index) => (
        <SortableItem key={`cell${index}`} sortable={handle} index={index}>{item}</SortableItem>
      ))}
    </SortableContainer>
  );
};

const settle = () => act(() => {
  for (let g = 0; g < 200; g++) {
    if (mockUIQueue.length) mockUIQueue.shift()!();
    else if (mockJSQueue.length) mockJSQueue.shift()!();
    else if (jest.getTimerCount()) jest.runOnlyPendingTimers();
    else return;
  }
  throw new Error('queues did not settle');
});

// Re-measure every row at its slot in `keys` (what layout does after a data change).
const measureAll = (keys: string[]) => {
  mockCtx.spatialIndexSV.value = spatial(keys);
  act(() => keys.forEach((_k, i) => mockDraxProps.get(`cell${i}`)!.onMeasure!({ x: 0, y: i * ROW, width: 100, height: ROW } as never)));
  act(() => mockDraxProps.get('list')!.onMeasure!({ x: 0, y: 0, width: 100, height: ROW * keys.length } as never));
  settle();
};

let root: ReturnType<typeof create> | undefined;
const setup = (echo = true) => {
  mockDraxProps.clear();
  onDragStart.mockClear();
  const onReorder = jest.fn();
  act(() => { root = create(<><Dispatcher /><List onReorder={onReorder} echo={echo} /></>); });
  measureAll(KEYS);
  return { onReorder };
};
afterEach(() => { act(() => root?.unmount()); root = undefined; });
beforeAll(() => { jest.useFakeTimers(); });

// Slot centres; slot 0 is grabbed at y 40 to stay out of the 10% auto-scroll band.
const slot = (s: number) => ({ x: 50, y: s === 0 ? 40 : s * ROW + ROW / 2 });
let receiver = '';
const start = (id: string, pos: { x: number; y: number }) => {
  receiver = '';
  mockCtx.draggedIdSV.value = id;
  mockCtx.grabOffsetSV.value = { x: 50, y: ROW / 2 };
  mockCtx.startPositionSV.value = pos;
  mockCtx.hoverPositionSV.value = pos;
  act(() => mockCtx.handleDragStart(id, pos, { x: 0, y: 0 }));
  settle();
};
const move = (pos: { x: number; y: number }, newReceiver: string) => {
  mockCtx.hoverPositionSV.value = pos;
  act(() => mockCtx.handleReceiverChange(receiver, newReceiver, pos, ['list']));
  receiver = newReceiver;
  settle();
};
/** Drag A from slot 0 down two slots and release; the snap is still running. */
const dragADownTwoAndRelease = () => {
  start('cell0', slot(0));
  move(slot(0), 'cell0');
  move(slot(1), 'cell1');
  move(slot(2), 'cell2');
  mockCtx.dragPhaseSV.value = 'releasing'; // set by useDragGesture before handleDragEnd
  act(() => mockCtx.handleDragEnd('cell0', receiver, false, ['list']));
  receiver = '';
  settle();
};
// The second settle drains the UI work queued by the flush render.
const finishSnap = () => { act(() => mockCtx.hoverPositionSV.finishSnap()); settle(); settle(); };
const MOVED = ['B', 'C', 'A', 'D', 'E'];

// RN touch events on the list container (they bubble up from the rows).
// `touches` is every touch on the screen; `changedTouches` the one that changed.
const touch = (type: 'onTouchStart' | 'onTouchEnd' | 'onTouchCancel', touches: number, id = 0) => {
  act(() => mockDraxProps.get('list')![type]?.({
    nativeEvent: { touches: Array(touches).fill({}), changedTouches: [{ identifier: id }] },
  } as never));
  settle();
};

// A touch on a cell, bubbling to the list. pageX/pageY are root-relative here
// (rootOffsetSV is 0,0).
const touchCell = (cell: string, pos: { x: number; y: number }) => {
  const event = { nativeEvent: { pageX: pos.x, pageY: pos.y, touches: [{}], changedTouches: [{ identifier: 0 }] } } as never;
  act(() => {
    mockDraxProps.get(cell)!.onTouchStart?.(event);
    mockDraxProps.get('list')!.onTouchStart?.(event);
  });
  settle();
};
// Gesture Handler's begin on a cell: its own hit test, on the frame it saw.
// `localY` is the finger's offset from the cell's top as drawn on that frame.
const ghBegin = (cell: string, pos: { x: number; y: number }, localY: number, isTouch = true) => {
  act(() => mockDraxProps.get(cell)!.onGestureBegin?.({ finger: pos, grabOffset: { x: pos.x, y: localY }, touch: isTouch }));
  settle();
};
const releaseAt = (id: string) => {
  mockCtx.dragPhaseSV.value = 'releasing';
  act(() => mockCtx.handleDragEnd(id, receiver, false, ['list']));
  receiver = '';
  settle();
};

describe('SortableContainer: a press across the post-drop flush keeps its row', () => {
  it('a touch down before the flush drags the row it pressed', () => {
    const { onReorder } = setup();
    dragADownTwoAndRelease();
    expect(onReorder).toHaveBeenCalledWith(expect.objectContaining({ data: MOVED }));
    // Finger down on slot 0 during the snap: cell1 is drawn there (B, shifted up).
    touch('onTouchStart', 1);
    finishSnap();
    // The long press activates on cell1, the cell the touch began on.
    mockCtx.dragPhaseSV.value = 'idle';
    start('cell1', slot(0));
    move(slot(0), 'cell1'); // the first monitor update fires onMonitorDragStart
    expect(onDragStart).toHaveBeenLastCalledWith({ index: 0, item: 'B' });
    expect(mockDraxProps.get('cell1')!.children).toBe('B');
    expect(sortable.data).toEqual(KEYS);
  });

  // Android (#378 fix sweep, r63 at +11 ms): Gesture Handler's begin reaches
  // JS ~10 ms before RN's touch start. A flush (finalizeDrag's rAF) landing
  // between them rendered C into cell1, the cell the press began on.
  it('a gesture begin before the flush holds it until RN\'s touch start arrives', () => {
    setup();
    dragADownTwoAndRelease();
    ghBegin('cell1', slot(0), 40); // cell1 (B) drawn shifted up over slot 0
    finishSnap();
    touchCell('cell1', slot(0));
    expect(sortable.data).toEqual(KEYS);
    mockCtx.dragPhaseSV.value = 'idle';
    start('cell1', slot(0));
    move(slot(0), 'cell1');
    expect(onDragStart).toHaveBeenLastCalledWith({ index: 0, item: 'B' });
  });

  it('applies the flush when the touch ends without a drag', () => {
    setup();
    dragADownTwoAndRelease();
    touch('onTouchStart', 1);
    finishSnap();
    expect(sortable.data).toEqual(KEYS);
    touch('onTouchEnd', 0);
    settle();
    expect(sortable.data).toEqual(MOVED);
    expect(mockDraxProps.get('cell0')!.children).toBe('B');
  });

  it('keeps the flush while another finger is still down', () => {
    setup();
    dragADownTwoAndRelease();
    touch('onTouchStart', 1, 0);
    touch('onTouchStart', 2, 1);
    finishSnap();
    touch('onTouchEnd', 1, 0);
    expect(sortable.data).toEqual(KEYS);
    touch('onTouchCancel', 0, 1);
    expect(sortable.data).toEqual(MOVED);
  });

  it('applies the flush when the list\'s touch ends while a finger is down elsewhere', () => {
    setup();
    dragADownTwoAndRelease();
    touch('onTouchStart', 2, 1); // finger 0 is down outside the list
    finishSnap();
    expect(sortable.data).toEqual(KEYS);
    touch('onTouchEnd', 1, 1);
    settle();
    expect(sortable.data).toEqual(MOVED);
  });

  // Bugbot (#378): a touch whose end never reached the list (a responder
  // steal) must not hold the flush forever. The next lone touch resets it.
  it('a touch end the list missed does not hold the flush past the next touch', () => {
    setup();
    dragADownTwoAndRelease();
    touch('onTouchStart', 1, 0); // its end is lost
    finishSnap();
    expect(sortable.data).toEqual(KEYS);
    touch('onTouchStart', 1, 1); // the only touch on screen
    touch('onTouchEnd', 0, 1);
    settle();
    expect(sortable.data).toEqual(MOVED);
  });

  it('a touch after the flush drags the row now in that cell', () => {
    setup();
    dragADownTwoAndRelease();
    finishSnap();
    expect(sortable.data).toEqual(MOVED);
    // Hit-tested after the flush rendered: cell0 holds B at slot 0, unshifted.
    touchCell('cell0', slot(0));
    expect(sortable.data).toEqual(MOVED);
    start('cell0', slot(0));
    move(slot(0), 'cell0');
    expect(onDragStart).toHaveBeenLastCalledWith({ index: 0, item: 'B' });
  });

  // Real touch (touch7, gap 0.45 s): the finger lands 60-160 ms after the
  // snap end, on the old tree (cell1 still shows B, shifted up to slot 0),
  // but its touch start reaches JS after the flush ran and rendered cell1 as C.
  it('a touch hit-tested before the flush rendered, seen after it, drags the item it pressed', () => {
    const { onReorder } = setup();
    dragADownTwoAndRelease();
    finishSnap();
    expect(sortable.data).toEqual(MOVED);
    expect(mockDraxProps.get('cell1')!.children).toBe('C');

    touchCell('cell1', slot(0));
    ghBegin('cell1', slot(0), 40); // cell1 drawn at -ROW + ROW = 0
    mockCtx.dragPhaseSV.value = 'idle';
    start('cell1', slot(0));
    move(slot(0), 'cell1');
    expect(onDragStart).toHaveBeenLastCalledWith({ index: 0, item: 'B' });
    move(slot(1), 'cell2');
    releaseAt('cell1');
    touch('onTouchEnd', 0);
    expect(onReorder).toHaveBeenLastCalledWith(expect.objectContaining({
      fromIndex: 0, toIndex: 1, fromItem: 'B', data: ['C', 'B', 'A', 'D', 'E'],
    }));
    finishSnap();
    expect(sortable.data).toEqual(['C', 'B', 'A', 'D', 'E']);
    expect(mockDraxProps.get('cell0')!.children).toBe('C');
    expect(sortable._internal.shiftsRef.value).toEqual({});
  });

  it('a touch seen after the flush ran but before its render commits keeps the old cells', () => {
    setup();
    dragADownTwoAndRelease();
    const event = { nativeEvent: { pageX: slot(0).x, pageY: slot(0).y, touches: [{}], changedTouches: [{ identifier: 0 }] } } as never;
    // One act: the snap end, finalizeDrag's rAF and the flush run, then the
    // touch arrives before React renders the flush.
    act(() => {
      mockCtx.hoverPositionSV.finishSnap();
      for (let g = 0; g < 200 && (mockUIQueue.length || mockJSQueue.length || jest.getTimerCount()); g++) {
        if (mockUIQueue.length) mockUIQueue.shift()!();
        else if (mockJSQueue.length) mockJSQueue.shift()!();
        else jest.runOnlyPendingTimers();
      }
      expect(mockDraxProps.get('cell1')!.children).toBe('B'); // not rendered yet
      mockDraxProps.get('cell1')!.onTouchStart?.(event);
      mockDraxProps.get('list')!.onTouchStart!(event);
      mockDraxProps.get('cell1')!.onGestureBegin?.({ finger: slot(0), grabOffset: { x: slot(0).x, y: 40 }, touch: true });
    });
    settle();
    expect(sortable.data).toEqual(KEYS);
    expect(mockDraxProps.get('cell1')!.children).toBe('B');
    expect(sortable._internal.shiftsRef.value.B).toEqual({ x: 0, y: -ROW });
    mockCtx.dragPhaseSV.value = 'idle';
    start('cell1', slot(0));
    move(slot(0), 'cell1');
    expect(onDragStart).toHaveBeenLastCalledWith({ index: 0, item: 'B' });
  });

  // Rows of different heights: the flush moves cell1's origin (A's 100 px row
  // is no longer above it), so cell1's layout + B's shift misses where B was.
  it('a touch hit-tested before the flush finds the old row with variable heights', () => {
    const heights: Record<string, number> = { A: 100, B: 50, C: 50, D: 50, E: 50 };
    const tops = (keys: string[]) => keys.map((_k, i) => keys.slice(0, i).reduce((y, k) => y + heights[k]!, 0));
    const layout = (keys: string[]) => {
      const y = tops(keys);
      mockCtx.spatialIndexSV.value = [
        entry('list', -1, 0, 0, 100, 300, true),
        ...keys.map((k, i) => entry(`cell${i}`, 0, 0, y[i]!, 100, heights[k]!)),
      ];
      return y;
    };
    setup();
    const y = layout(KEYS);
    act(() => KEYS.forEach((k, i) => mockDraxProps.get(`cell${i}`)!.onMeasure!({ x: 0, y: y[i], width: 100, height: heights[k] } as never)));
    act(() => mockDraxProps.get('list')!.onMeasure!({ x: 0, y: 0, width: 100, height: 300 } as never));
    settle();
    // Grabbed 25 px from A's top: the finger stays out of the 10% scroll band.
    start('cell0', { x: 50, y: 60 });
    move({ x: 50, y: 60 }, 'cell0');
    move({ x: 50, y: 125 }, 'cell1');
    move({ x: 50, y: 175 }, 'cell2');
    releaseAt('cell0');
    finishSnap();
    expect(sortable.data).toEqual(MOVED);
    layout(MOVED); // cell1 (C) is now laid out at 50-100
    // B was drawn at 0-50 (layout 100 + shift -100); the touch began on cell1
    // at y 35, out of the 30 px auto-scroll band (it scrolls before the jitter gate).
    touchCell('cell1', { x: 50, y: 35 });
    ghBegin('cell1', { x: 50, y: 35 }, 35);
    expect(sortable.data).toEqual(KEYS);
    mockCtx.dragPhaseSV.value = 'idle';
    start('cell1', { x: 50, y: 35 });
    move({ x: 50, y: 35 }, 'cell1');
    expect(onDragStart).toHaveBeenLastCalledWith({ index: 0, item: 'B' });
  });

  // /reorderable-list (touch13, 2/22 at gap 0.50-0.55): rows of different
  // heights, A dropped two slots down, then a press on B at the top lifted A.
  // The flush's Fabric commit can mount a frame before its shift clear runs,
  // so each cell shows its new item at its new layout with the old item's
  // shift: cell2 (A, laid out at 110) still carries C's -80 and covers 30-110.
  // The touch begins on cell2 there; neither A (cell2 now) nor C (cell2
  // before) was under the finger, so the press must not drag cell2.
  it('a touch hit-tested on the frame the flush mounted does not drag a row it missed', () => {
    const heights: Record<string, number> = { A: 80, B: 50, C: 60, D: 80, E: 50 };
    const tops = (keys: string[]) => keys.map((_k, i) => keys.slice(0, i).reduce((y, k) => y + heights[k]!, 0));
    setup();
    const y = tops(KEYS);
    mockCtx.spatialIndexSV.value = [
      entry('list', -1, 0, 0, 100, 320, true),
      ...KEYS.map((k, i) => entry(`cell${i}`, 0, 0, y[i]!, 100, heights[k]!)),
    ];
    act(() => KEYS.forEach((k, i) => mockDraxProps.get(`cell${i}`)!.onMeasure!({ x: 0, y: y[i], width: 100, height: heights[k] } as never)));
    act(() => mockDraxProps.get('list')!.onMeasure!({ x: 0, y: 0, width: 100, height: 320 } as never));
    settle();
    start('cell0', { x: 50, y: 60 });
    move({ x: 50, y: 60 }, 'cell0');
    move({ x: 50, y: 115 }, 'cell1');
    move({ x: 50, y: 170 }, 'cell2');
    releaseAt('cell0');
    finishSnap();
    expect(sortable.data).toEqual(MOVED);
    // The rows have not re-measured yet (spatial index still pre-flush).
    // Finger on B (0-50), inside cell2's mounted-frame rect (30-110), outside
    // C's pre-flush rect (50-110) and cell2's layout (110-190).
    touchCell('cell2', { x: 50, y: 40 });
    ghBegin('cell2', { x: 50, y: 40 }, 10); // cell2 drawn at 110 - 80 = 30
    expect(sortable.data).toEqual(MOVED);
    expect(mockDraxProps.get('cell2')!.draggable).toBe(false);
    expect(mockDraxProps.get('cell0')!.draggable).not.toBe(false);
    act(() => mockDraxProps.get('cell2')!.onTouchEnd?.({ nativeEvent: {} } as never));
    touch('onTouchEnd', 0);
    expect(mockDraxProps.get('cell2')!.draggable).not.toBe(false);
  });

  // Android (#378, 3/67 at gap 0.50 s): the flush mounts a frame before its
  // shift clear. A touch-down on the flip between them was hit-tested by RN on
  // the mount-only frame (cell1 still shifted up over slot 0) and by Gesture
  // Handler on the cleared frame (cell0 at its layout). The undo followed RN's
  // cell1, which put A back into cell0, and the long press lifted cell0 (A).
  it('a touch whose responder is the shifted cell but whose gesture began on the cleared cell drags the row under the finger', () => {
    setup();
    dragADownTwoAndRelease();
    finishSnap(); // cell0 = B, cell1 = C, shifts cleared
    expect(sortable.data).toEqual(MOVED);
    touchCell('cell1', slot(0)); // RN target from the mount-only frame
    ghBegin('cell0', slot(0), 40); // drawn at its layout (0)
    mockCtx.dragPhaseSV.value = 'idle';
    start('cell0', slot(0));
    move(slot(0), 'cell0');
    expect(onDragStart).toHaveBeenLastCalledWith({ index: 0, item: 'B' });
    expect(sortable.data).toEqual(MOVED);
  });

  // Web (#378 review, /reorderable-list): a press during the snap holds the
  // flush, so the next drag runs on the unflushed data with permanent shifts.
  // Its slots must be the rows as drawn (B 0-50, C 50-110), not stableData's
  // layout (A 0-80): over C at y 75 the drag stayed in slot 0 and dropped
  // without a reorder.
  it('a drag while the press holds the flush uses the rows as drawn (variable heights)', () => {
    const heights: Record<string, number> = { A: 80, B: 50, C: 60, D: 70, E: 60 };
    const { onReorder } = setup();
    let y = 0;
    const tops = KEYS.map((k) => { const t = y; y += heights[k]!; return t; });
    mockCtx.spatialIndexSV.value = [
      entry('list', -1, 0, 0, 100, 320, true),
      ...KEYS.map((k, i) => entry(`cell${i}`, 0, 0, tops[i]!, 100, heights[k]!)),
    ];
    act(() => KEYS.forEach((k, i) => mockDraxProps.get(`cell${i}`)!.onMeasure!({ x: 0, y: tops[i], width: 100, height: heights[k] } as never)));
    act(() => mockDraxProps.get('list')!.onMeasure!({ x: 0, y: 0, width: 100, height: 320 } as never));
    settle();
    start('cell0', { x: 50, y: 60 });
    move({ x: 50, y: 60 }, 'cell0');
    move({ x: 50, y: 115 }, 'cell1');
    move({ x: 50, y: 170 }, 'cell2');
    releaseAt('cell0');
    touch('onTouchStart', 1); // web: RN touch only, no gesture begin
    finishSnap();
    expect(sortable.data).toEqual(KEYS); // the flush is held
    mockCtx.dragPhaseSV.value = 'idle';
    start('cell1', { x: 50, y: 35 });
    move({ x: 50, y: 35 }, 'cell1');
    expect(onDragStart).toHaveBeenLastCalledWith({ index: 0, item: 'B' });
    move({ x: 50, y: 75 }, 'cell2'); // over C, drawn at 50-110
    releaseAt('cell1');
    expect(onReorder).toHaveBeenLastCalledWith(expect.objectContaining({ data: ['C', 'B', 'A', 'D', 'E'] }));
    finishSnap();
    touch('onTouchEnd', 0);
    expect(sortable.data).toEqual(['C', 'B', 'A', 'D', 'E']);
  });

  it('a tap that undid the flush lets it apply when it ends', () => {
    setup();
    dragADownTwoAndRelease();
    finishSnap();
    touchCell('cell1', slot(0));
    ghBegin('cell1', slot(0), 40);
    // The flush is undone: cell1 shows B again, at its permanent shift.
    expect(sortable.data).toEqual(KEYS);
    expect(mockDraxProps.get('cell1')!.children).toBe('B');
    expect(sortable._internal.shiftsRef.value.B).toEqual({ x: 0, y: -ROW });
    touch('onTouchEnd', 0);
    settle(); // the flush render's shift clear
    expect(sortable.data).toEqual(MOVED);
    expect(mockDraxProps.get('cell0')!.children).toBe('B');
    expect(sortable._internal.shiftsRef.value).toEqual({});
  });

  // Android (#378 review, /reorderable-list 2/69 at a 0.50 s hold): no
  // gesture begin reached JS for the press that lifted C. A new callback on
  // every render changes the gesture worklets' closure, and Reanimated then
  // re-registers the event handler on the UI thread; the flush re-renders
  // every row, and a begin that landed between the unregister and the
  // register was dropped. The callback must keep its identity.
  it('keeps the gesture-begin callback across the flush render', () => {
    setup();
    dragADownTwoAndRelease();
    const before = mockDraxProps.get('cell1')!.onGestureBegin;
    expect(before).toBeDefined();
    finishSnap();
    expect(mockDraxProps.get('cell1')!.children).toBe('C'); // rendered again
    expect(mockDraxProps.get('cell1')!.onGestureBegin).toBe(before);
  });

  describe('web', () => {
    const nativeOS = Platform.OS;
    // The page's pointer listeners (none in jest; window is globalThis).
    type Listener = (event: { pointerId: number; pointerType: string }) => void;
    const listeners = new Map<string, Set<Listener>>();
    const win = globalThis as Record<string, unknown>;
    beforeEach(() => {
      Platform.OS = 'web';
      listeners.clear();
      win.addEventListener = (type: string, l: Listener) => {
        listeners.set(type, (listeners.get(type) ?? new Set()).add(l));
      };
      win.removeEventListener = (type: string, l: Listener) => listeners.get(type)?.delete(l);
    });
    afterEach(() => {
      Platform.OS = nativeOS;
      delete win.addEventListener;
      delete win.removeEventListener;
    });
    // A window pointer event, as the browser dispatches it (capture phase).
    const pointer = (type: 'pointerdown' | 'pointerup' | 'pointercancel', pointerId: number, pointerType: 'mouse' | 'touch') => {
      act(() => [...(listeners.get(type) ?? [])].forEach((l) => l({ pointerId, pointerType })));
      settle();
    };
    // The mouse goes down on a row: the window sees pointerdown, then Gesture
    // Handler's begin reaches JS.
    const mouseDown = (cell: string) => {
      pointer('pointerdown', 1, 'mouse');
      ghBegin(cell, slot(0), 40, false);
    };
    const mouseUp = () => pointer('pointerup', 1, 'mouse');

    // #378 review (Chromium mobile g350 C 3/30; Safari zz-ctl C 14/14 with
    // the press +35..+37 ms after onSnapEnd): flushIfReady runs in a frame,
    // React commits the flush in a later task and the shift clear lands a
    // frame after that. A touch dispatched in between is hit-tested on the
    // old DOM (cell1 is B, shifted up over slot 0), then cell1 renders C and
    // the long press lifted C.
    it('a touch hit-tested on the old DOM while the flush commits drags the row it pressed', () => {
      setup();
      dragADownTwoAndRelease();
      const event = { nativeEvent: { pageX: slot(0).x, pageY: slot(0).y, touches: [{}], changedTouches: [{ identifier: 0 }] } } as never;
      act(() => {
        mockCtx.hoverPositionSV.finishSnap();
        for (let g = 0; g < 200 && (mockUIQueue.length || mockJSQueue.length || jest.getTimerCount()); g++) {
          if (mockUIQueue.length) mockUIQueue.shift()!();
          else if (mockJSQueue.length) mockJSQueue.shift()!();
          else jest.runOnlyPendingTimers();
        }
        expect(mockDraxProps.get('cell1')!.children).toBe('B'); // not committed yet
        // pointerdown (Gesture Handler's begin), then touchstart.
        mockDraxProps.get('cell1')!.onGestureBegin?.({ finger: slot(0), grabOffset: { x: slot(0).x, y: 40 }, touch: true });
        mockDraxProps.get('list')!.onTouchStart!(event);
      });
      settle();
      expect(sortable.data).toEqual(KEYS);
      expect(mockDraxProps.get('cell1')!.children).toBe('B');
      mockCtx.dragPhaseSV.value = 'idle';
      start('cell1', slot(0));
      move(slot(0), 'cell1');
      expect(onDragStart).toHaveBeenLastCalledWith({ index: 0, item: 'B' });
      touch('onTouchEnd', 0);
    });

    // #388 (Chromium desktop, single column, mouse press 250-400 ms after
    // the drop: C or A lifted in 13/20). A mouse press sends no RN touch
    // events, so only Gesture Handler's begin sees it: the same old-DOM hit
    // test as above must undo the flush, and the release must let it apply.
    it('a mouse press hit-tested on the old DOM while the flush commits drags the row it pressed', () => {
      setup();
      dragADownTwoAndRelease();
      act(() => {
        mockCtx.hoverPositionSV.finishSnap();
        for (let g = 0; g < 200 && (mockUIQueue.length || mockJSQueue.length || jest.getTimerCount()); g++) {
          if (mockUIQueue.length) mockUIQueue.shift()!();
          else if (mockJSQueue.length) mockJSQueue.shift()!();
          else jest.runOnlyPendingTimers();
        }
        expect(mockDraxProps.get('cell1')!.children).toBe('B'); // not committed yet
        pointer('pointerdown', 1, 'mouse');
        mockDraxProps.get('cell1')!.onGestureBegin?.({ finger: slot(0), grabOffset: { x: slot(0).x, y: 40 }, touch: false });
      });
      settle();
      expect(mockDraxProps.get('cell1')!.children).toBe('B');
      mockCtx.dragPhaseSV.value = 'idle';
      start('cell1', slot(0));
      move(slot(0), 'cell1');
      expect(onDragStart).toHaveBeenLastCalledWith({ index: 0, item: 'B' });
    });

    it('a mouse press holds the flush until the mouse is released', () => {
      setup();
      dragADownTwoAndRelease();
      mouseDown('cell1');
      finishSnap();
      expect(sortable.data).toEqual(KEYS);
      mouseUp();
      expect(sortable.data).toEqual(MOVED);
      expect(mockDraxProps.get('cell0')!.children).toBe('B');
    });

    // Bugbot on #405 (touch-capable laptop, reproduced 3/3 by review): the
    // mouse is held on a row during the flush, a touch taps elsewhere and
    // lifts. That touch's pointerup is not the mouse's release.
    it('a touch tap while the mouse is held does not end the mouse press', () => {
      setup();
      dragADownTwoAndRelease();
      mouseDown('cell1');
      finishSnap();
      pointer('pointerdown', 7, 'touch');
      pointer('pointerup', 7, 'touch');
      expect(sortable.data).toEqual(KEYS);
      mouseUp();
      expect(sortable.data).toEqual(MOVED);
    });

    // Bugbot on #405: Gesture Handler's begin reaches JS after the mouse is
    // already up. Its release is gone, so the press ends now, not on a later
    // pointer's release.
    it('a mouse press whose begin reaches JS after the release does not hold the flush', () => {
      setup();
      dragADownTwoAndRelease();
      pointer('pointerdown', 1, 'mouse');
      pointer('pointerup', 1, 'mouse');
      ghBegin('cell1', slot(0), 40, false);
      finishSnap();
      expect(sortable.data).toEqual(MOVED);
    });
  });
});

// #393: the same press on a 3-column grid (FlatList numColumns). Cells are
// 100x100; the list drags A to slot 1, so cell1 (B) is drawn over slot 0.
describe('SortableContainer: a press across the post-drop flush on a grid', () => {
  const CELL = 100;
  const GRID = ['A', 'B', 'C', 'D', 'E', 'F'];
  const at = (i: number) => ({ x: (i % 3) * CELL, y: Math.floor(i / 3) * CELL });
  const centre = (i: number) => ({ x: at(i).x + CELL / 2, y: at(i).y + CELL / 2 });
  const GridList = ({ onReorder }: { onReorder: jest.Mock }) => {
    const [data, setData] = useState<string[]>(GRID);
    const handle = useSortableList({
      id: 'list', data, keyExtractor: (i) => i, numColumns: 3, onDragStart,
      onReorder: (event) => { onReorder(event); setData(event.data); },
    });
    useLayoutEffect(() => { sortable = handle; });
    return (
      <SortableContainer sortable={handle} scrollRef={{ current: null }}>
        {handle.data.map((item, index) => (
          <SortableItem key={`cell${index}`} sortable={handle} index={index}>{item}</SortableItem>
        ))}
      </SortableContainer>
    );
  };
  const setupGrid = () => {
    mockDraxProps.clear();
    onDragStart.mockClear();
    const onReorder = jest.fn();
    act(() => { root = create(<><Dispatcher /><GridList onReorder={onReorder} /></>); });
    mockCtx.spatialIndexSV.value = [
      entry('list', -1, 0, 0, 3 * CELL, 2 * CELL, true),
      ...GRID.map((_k, i) => entry(`cell${i}`, 0, at(i).x, at(i).y, CELL, CELL)),
    ];
    act(() => GRID.forEach((_k, i) => mockDraxProps.get(`cell${i}`)!.onMeasure!({ ...at(i), width: CELL, height: CELL } as never)));
    act(() => mockDraxProps.get('list')!.onMeasure!({ x: 0, y: 0, width: 3 * CELL, height: 2 * CELL } as never));
    settle();
    return { onReorder };
  };
  // Long-press activation. `drawn` is where the cell is drawn on that frame:
  // Gesture Handler's offset of the finger in the view.
  const activate = (id: string, finger: { x: number; y: number }, drawn: { x: number; y: number }) => {
    receiver = '';
    mockCtx.dragPhaseSV.value = 'idle';
    mockCtx.draggedIdSV.value = id;
    mockCtx.grabOffsetSV.value = { x: finger.x - drawn.x, y: finger.y - drawn.y };
    mockCtx.startPositionSV.value = finger;
    mockCtx.hoverPositionSV.value = drawn;
    act(() => mockCtx.handleDragStart(id, finger, { x: 0, y: 0 }));
    settle();
  };
  // What useDragGesture's onUpdate draws for the finger: the hover's rect.
  const hoverFor = (finger: { x: number; y: number }) => {
    const grab = mockCtx.grabOffsetSV.value;
    return { x: finger.x - grab.x, y: finger.y - grab.y };
  };

  // Native iOS /reorderable-grid (#393, 3/75 at 0.29-0.33 s gaps): Gesture
  // Handler hit-tested the frame before the flush (cell1 is B, drawn over
  // slot 0), so the touch undid the flush. Its long press activated before
  // the restored shift was drawn again: cell1 was measured at its own layout
  // (slot 1), the hover was drawn one column right of the finger and B
  // landed one slot past the target.
  // Drops A on slot 1 and presses cell1, which shows A again after the flush:
  // the press undoes it, so cell1 shows B drawn over slot 0.
  const pressUndone = () => {
    const { onReorder } = setupGrid();
    start('cell0', centre(0));
    move(centre(0), 'cell0');
    move(centre(1), 'cell1');
    releaseAt('cell0');
    expect(onReorder).toHaveBeenLastCalledWith(expect.objectContaining({ data: ['B', 'A', 'C', 'D', 'E', 'F'] }));
    finishSnap();
    expect(mockDraxProps.get('cell1')!.children).toBe('A'); // the flush rendered

    const finger = centre(0);
    touchCell('cell1', finger);
    act(() => mockDraxProps.get('cell1')!.onGestureBegin?.({ finger, grabOffset: { x: CELL / 2, y: CELL / 2 }, touch: true }));
    settle();
    expect(mockDraxProps.get('cell1')!.children).toBe('B'); // undone
    return { onReorder, finger };
  };

  it('a long press that activates before the undo is drawn grabs the tile where it was pressed', () => {
    const { onReorder, finger } = pressUndone();
    activate('cell1', finger, at(1)); // drawn at its layout, without B's shift
    move(finger, 'cell1');
    expect(onDragStart).toHaveBeenLastCalledWith({ index: 0, item: 'B' });
    expect(hoverFor(finger)).toEqual(at(0));

    // Drag B to slot 4: the hover is over slot 4, and so is its receiver.
    const target = centre(4);
    const hover = hoverFor(target);
    const hoverCentre = { x: hover.x + CELL / 2, y: hover.y + CELL / 2 };
    const under = Math.floor(hoverCentre.y / CELL) * 3 + Math.floor(hoverCentre.x / CELL);
    move(hoverCentre, `cell${under}`); // slots 2-5 show their own cells
    releaseAt('cell1');
    touch('onTouchEnd', 0);
    expect(onReorder).toHaveBeenLastCalledWith(expect.objectContaining({
      fromItem: 'B', fromIndex: 0, toIndex: 4, data: ['A', 'C', 'D', 'E', 'B', 'F'],
    }));
  });

  // The finger drifts while the long press runs. The tile stays where it is
  // drawn, under the finger: the grab offset is the finger at activation minus
  // the cell's position, whether or not the undo was drawn at activation.
  it.each([
    ['before', at(1)],
    ['after', at(0)],
  ])('a long press that activates %s the undo is drawn, with the finger moved, keeps the tile under it', (_when, drawn) => {
    const { finger } = pressUndone();
    const moved = { x: finger.x + 12, y: finger.y + 8 };
    activate('cell1', moved, drawn);
    move(moved, 'cell1');
    expect(onDragStart).toHaveBeenLastCalledWith({ index: 0, item: 'B' });
    expect(hoverFor(moved)).toEqual(at(0));
    expect(mockCtx.grabOffsetSV.value).toEqual({ x: CELL / 2 + 12, y: CELL / 2 + 8 });
  });
});
