import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import { StyleSheet } from 'react-native';
import { useSharedValue } from 'react-native-reanimated';
import { runOnUI } from 'react-native-worklets';

import {
  defaultAutoScrollBackThreshold,
  defaultAutoScrollForwardThreshold,
  defaultAutoScrollInitialDelay,
  defaultAutoScrollIntervalLength,
  defaultAutoScrollJumpRatio,
  defaultListItemLongPressDelay,
} from '../params';
import { packGrid } from '../math';
import type {
  DraxSnapbackTarget,
  DraxViewMeasurements,
  GridItemSpan,
  Position,
  SortableItemMeasurement,
  SortableListHandle,
  SortableListInternal,
  SortablePhantomSlot,
  UseSortableListOptions,
  ViewDimensions,
} from '../types';
import { DraxSnapbackTargetPreset } from '../types';
import { useDraxId } from './useDraxId';

/** Stable identity — avoids FlatList cell unmounting on data reorder. */
function useStableKeyExtractor<T>() {
  return useCallback((_item: T, index: number) => `__drax_${index}`, []);
}

/**
 * Core hook for list-agnostic sortable reordering.
 *
 * During drag, order changes are tracked in a ref (no React re-render)
 * and items are visually repositioned via shift transforms (SharedValues).
 * The data reorder is committed to state only on drop, while the hover
 * view covers any layout transition.
 */
export const useSortableList = <T,>(
  options: UseSortableListOptions<T>
): SortableListHandle<T> => {
  const {
    data: rawData,
    keyExtractor,
    onReorder,
    horizontal = false,
    numColumns = 1,
    reorderStrategy = 'insert',
    longPressDelay = defaultListItemLongPressDelay,
    lockToMainAxis = false,
    autoScrollEnabled = true,
    autoScrollIntervalLength = defaultAutoScrollIntervalLength,
    autoScrollInitialDelay = defaultAutoScrollInitialDelay,
    autoScrollJumpRatio = defaultAutoScrollJumpRatio,
    autoScrollBackThreshold = defaultAutoScrollBackThreshold,
    autoScrollForwardThreshold = defaultAutoScrollForwardThreshold,
    autoScrollForeignDrags = true,
    animationConfig = 'default',
    getItemSpan,
    inactiveItemStyle,
    draggedItemStyle,
    itemEntering,
    itemExiting,
    onDragStart,
    onDragPositionChange,
    onDragEnd,
    onExternalDrop,
  } = options;

  const id = useDraxId(options.id);

  // ── Fixed items tracking ────────────────────────────────────────────
  const fixedKeys = useRef<Set<string>>(new Set());

  // ── SharedValues (UI-thread state) ────────────────────────────────
  const draggedItem = useSharedValue<number | undefined>(undefined);
  const dropTargetPositionSV = useSharedValue<{ x: number; y: number }>({ x: 0, y: 0 });
  const dropTargetVisibleSV = useSharedValue(false);

  /**
   * Per-item shift transforms keyed by item key.
   * Written from JS thread during drag, read on UI thread via useAnimatedStyle.
   */
  const shiftsRef = useSharedValue<Record<string, Position>>({});
  /**
   * JS-thread mirror of shiftsRef, set next to every JS-side shifts write.
   * JS reads use this instead of `shiftsRef.value`: a JS `.value =` write is
   * applied on the UI thread asynchronously, so a JS read can return the
   * previous value (and warns when it happens during a React render).
   */
  const shiftsJSRef = useRef<Record<string, Position>>({});

  /**
   * When true, SortableItem applies shifts with duration 0 (instant).
   * Set during reorder commit so items don't animate from old shift→0
   * while the FlatList re-renders (which would cause a double-offset flash).
   * Reset at the start of the next drag session.
   */
  const instantClearSV = useSharedValue(false);

  /**
   * When false, SortableItem ignores all shifts (treats them as 0).
   * Written SYNCHRONOUSLY from useLayoutEffect (direct JSI write) when
   * rawData changes, so the animated style picks it up in the same UI
   * frame as the Fabric commit. This prevents the 1-frame blink where
   * cells show new content but the animated style still has stale shifts.
   */
  const shiftsValidSV = useSharedValue(true);

  // ── JS-thread state ───────────────────────────────────────────────
  const [originalIndexes, setOriginalIndexes] = useState<number[]>([]);

  /**
   * Buffered FlatList data. Only updated on external data changes, NOT on
   * accepted reorders. This ensures FlatList never re-renders on reorder
   * commit, eliminating the Fabric-vs-Reanimated race that caused the blink.
   */
  const [stableData, setStableData] = useState(rawData);

  // Always-current rawData for deferred flushVisualOrder
  const rawDataRef = useRef(rawData);
  rawDataRef.current = rawData;

  const itemMeasurements = useRef<Map<string, SortableItemMeasurement>>(
    new Map()
  );
  const layoutPositionedRef = useRef(false);
  const containerMeasurementsRef = useRef<DraxViewMeasurements | undefined>(
    undefined
  );
  const contentSizeRef = useRef<Position | undefined>(undefined);
  const scrollPosition = useSharedValue<Position>({ x: 0, y: 0 });
  /** JS-thread mirror of scrollPosition (see shiftsJSRef). */
  const scrollPositionJSRef = useRef<Position>({ x: 0, y: 0 });

  // ── Drag tracking (refs, no re-render) ────────────────────────────
  const draggedDisplayIndexRef = useRef<number | undefined>(undefined);
  const dragStartIndexRef = useRef<number | undefined>(undefined);
  /** finalizeDrag, registered by SortableContainer. A ref because `_internal`
   *  is rebuilt every render, so SortableItem must read it at call time. */
  const onItemSnapEndRef = useRef<(() => void) | undefined>(undefined);
  /** True from an item's onDragStart until finalizeDrag. Set synchronously
   *  in handleDragStart, before the first monitor update seeds
   *  pendingOrderRef (that needs finger movement), so a deferred flush
   *  never lands under a drag that has not moved yet. */
  const dragActiveRef = useRef(false);
  /** A touch is down in the list (it may become a drag after the long press). */
  const pressActiveRef = useRef(false);
  /** Unblocks cells that onItemTouchStart blocked, when the press ends. */
  const pressBlockReleasesRef = useRef<(() => void)[]>([]);
  /** The gesture begin's grab offset of a press that undid the flush, for its
   *  drag start (SortableItem). */
  const undoneGrabRef = useRef<{ index: number; grabOffset: Position } | undefined>(undefined);
  /**
   * Pending reorder during drag. Tracks the desired display order
   * as indices into rawData. Updated by moveDraggedItem (ref, not state).
   */
  const pendingOrderRef = useRef<number[]>([]);

  /**
   * Committed visual order — the pending order from the last completed drag.
   * FlatList data is NOT changed on reorder; items are positioned entirely
   * via shifts. This ref allows the next drag to start from the visual state.
   * Empty means FlatList data matches the visual order (identity).
   */
  const committedOrderRef = useRef<number[]>([]);
  /** Shifts corresponding to the committed visual order (for cancel revert). */
  const committedShiftsRef = useRef<Record<string, Position>>({});
  /** Item keys in committed visual order — detects when parent data matches. */
  const committedKeyOrderRef = useRef<string[]>([]);
  /** Cross-container: phantom slot for incoming items */
  const phantomRef = useRef<SortablePhantomSlot | undefined>(undefined);
  /** Cross-container: off-screen shifts for transferred items */
  const ghostShiftsRef = useRef<Record<string, Position>>({});
  /** When true, the next useLayoutEffect RESET skips the sync shiftsValidSV=false
   *  write. Set by board-path finalizeDrag which keeps the hover visible to cover
   *  the transition — the sync write would prematurely zero shifts on other items. */
  const skipShiftsInvalidationRef = useRef(false);

  // ── Handle data changes ──────────────────────────────────────────────
  // With permanent shifts, FlatList data is NOT changed on reorder.
  // When rawData changes (parent updated state after onReorder, or external
  // data change), check if it matches the committed visual order. If so,
  // clear shifts (items now at correct FlatList positions). Otherwise reset.
  useLayoutEffect(() => {
    // Always keep originalIndexes as identity — permanent shifts handle visual order.
    setOriginalIndexes((prev) => {
      const isIdentity = prev.length === rawData.length && prev.every((v, i) => v === i);
      if (isIdentity) return prev;
      return rawData.length > 0 ? [...Array(rawData.length).keys()] : [];
    });

    if (committedKeyOrderRef.current.length > 0 && matchesCommittedKeys(rawData)) {
      // Parent accepted our reorder — permanent shifts already show this
      // order. Swap stableData now only if a flush was requested.
      flushIfReady();
      return;
    }

    // A row drag in progress holds indices into the old data. If the data
    // really changed (its keys, not just the array's identity), drop its
    // pending move, so finalizeDrag cancels instead of sending onReorder with
    // the old order mapped onto the new data.
    const previous = stableDataRef.current;
    const sameKeys = rawData.length === previous.length && rawData.every(
      (item, i) => keyExtractor(item, i) === keyExtractor(previous[i]!, i)
    );
    if (dragStartIndexRef.current !== undefined) {
      if (sameKeys) {
        // A refetch: keep the drag's live shifts (and committed state) so
        // rows that already slid aside don't jump back under the hover.
        setStableData(rawData);
        return;
      }
      pendingOrderRef.current = [];
      dragStartIndexRef.current = undefined;
      draggedDisplayIndexRef.current = undefined;
    }

    // External data change or initial mount — update stableData and reset.
    // (A re-run with the flushed data, e.g. an inline keyExtractor, keeps it.)
    if (rawData !== lastFlushRef.current?.next) lastFlushRef.current = undefined;
    setStableData(rawData);
    committedOrderRef.current = [];
    committedKeyOrderRef.current = [];
    committedShiftsRef.current = {};
    ghostShiftsRef.current = {};
    if (skipShiftsInvalidationRef.current) {
      // Board-path reorder: hover covers the transition.
      skipShiftsInvalidationRef.current = false;
      instantClearSV.value = true;
      shiftsJSRef.current = {};
      shiftsRef.value = {};
    } else {
      // External data change: invalidate shifts immediately so the animated
      // style reads zero shifts in the same frame as the Fabric commit.
      shiftsValidSV.value = false;
      shiftsJSRef.current = {};
      runOnUI(() => {
        'worklet';
        instantClearSV.value = true;
        shiftsRef.value = {};
        shiftsValidSV.value = true;
      })();
    }
  }, [rawData, keyExtractor, shiftsRef, instantClearSV, shiftsValidSV]);


  // ── Helpers ─────────────────────────────────────────────────────────

  const getMeasurementByOriginalIndex = (
    originalIndex: number
  ): SortableItemMeasurement | undefined => {
    const item = stableData[originalIndex];
    if (item === undefined) return undefined;
    const key = keyExtractor(item, originalIndex);
    return itemMeasurements.current.get(key);
  };

  // Alias for internal use
  const getMeasForOrigIdx = getMeasurementByOriginalIndex;

  /** Get the span for an item at the given original data index */
  const getSpanForOrigIdx = (origIdx: number): GridItemSpan => {
    if (!getItemSpan) return { colSpan: 1, rowSpan: 1 };
    const item = stableData[origIdx];
    if (item === undefined) return { colSpan: 1, rowSpan: 1 };
    return getItemSpan(item, origIdx);
  };

  /**
   * Derive grid geometry (cell size + gaps) from current measurements.
   * Only used when getItemSpan is provided and numColumns > 1.
   */
  const deriveGridGeometry = (): {
    cellWidth: number;
    cellHeight: number;
    colGap: number;
    rowGap: number;
    startX: number;
    startY: number;
  } | undefined => {
    if (!getItemSpan || originalIndexes.length === 0) return undefined;

    const firstOrigIdx = originalIndexes[0];
    const startMeas = firstOrigIdx !== undefined ? getMeasForOrigIdx(firstOrigIdx) : undefined;
    if (!startMeas) return undefined;

    // Pack original order to know grid positions for gap derivation
    const origPacking = packGrid(
      originalIndexes.length,
      numColumns,
      (displayIdx) => getSpanForOrigIdx(originalIndexes[displayIdx]!),
    );

    // Find cell dimensions from measurements of items with span 1
    let cellWidth: number | undefined;
    let cellHeight: number | undefined;

    for (let i = 0; i < originalIndexes.length; i++) {
      const origIdx = originalIndexes[i]!;
      const span = getSpanForOrigIdx(origIdx);
      const meas = getMeasForOrigIdx(origIdx);
      if (!meas) continue;
      if (span.colSpan === 1 && cellWidth === undefined) cellWidth = meas.width;
      if (span.rowSpan === 1 && cellHeight === undefined) cellHeight = meas.height;
      if (cellWidth !== undefined && cellHeight !== undefined) break;
    }

    // Fallback: derive from first item divided by its span
    if (cellWidth === undefined || cellHeight === undefined) {
      const firstSpan = getSpanForOrigIdx(firstOrigIdx!);
      if (cellWidth === undefined) cellWidth = startMeas.width / firstSpan.colSpan;
      if (cellHeight === undefined) cellHeight = startMeas.height / firstSpan.rowSpan;
    }

    // Derive column gap from two items at different grid columns
    let colGap = 0;
    for (let i = 0; i < origPacking.positions.length && colGap === 0; i++) {
      for (let j = i + 1; j < origPacking.positions.length; j++) {
        const pi = origPacking.positions[i]!;
        const pj = origPacking.positions[j]!;
        if (pi.col !== pj.col) {
          const mi = getMeasForOrigIdx(originalIndexes[i]!);
          const mj = getMeasForOrigIdx(originalIndexes[j]!);
          if (mi && mj) {
            const colDiff = Math.abs(pj.col - pi.col);
            const xDiff = Math.abs(mj.x - mi.x);
            colGap = xDiff / colDiff - cellWidth;
            break;
          }
        }
      }
    }

    // Derive row gap from two items at different grid rows
    let rowGap = 0;
    for (let i = 0; i < origPacking.positions.length && rowGap === 0; i++) {
      for (let j = i + 1; j < origPacking.positions.length; j++) {
        const pi = origPacking.positions[i]!;
        const pj = origPacking.positions[j]!;
        if (pi.row !== pj.row) {
          const mi = getMeasForOrigIdx(originalIndexes[i]!);
          const mj = getMeasForOrigIdx(originalIndexes[j]!);
          if (mi && mj) {
            const rowDiff = Math.abs(pj.row - pi.row);
            const yDiff = Math.abs(mj.y - mi.y);
            rowGap = yDiff / rowDiff - cellHeight;
            break;
          }
        }
      }
    }

    return {
      cellWidth,
      cellHeight,
      colGap: Math.max(colGap, 0),
      rowGap: Math.max(rowGap, 0),
      startX: startMeas.x,
      startY: startMeas.y,
    };
  };

  // ── Shift application (merges ghost shifts for cross-container) ──

  const applyShifts = (shifts: Record<string, Position> | undefined) => {
    if (!shifts) return;
    const ghosts = ghostShiftsRef.current;
    const next = Object.keys(ghosts).length > 0 ? { ...shifts, ...ghosts } : shifts;
    shiftsJSRef.current = next;
    shiftsRef.value = next;
  };

  // ── Shift computation ─────────────────────────────────────────────

  /**
   * Compute the gap between items from current FlatList measurements.
   * Uses the first two items in originalIndexes to detect separator/padding.
   */
  const computeItemGap = (): number => {
    if (originalIndexes.length < 2) return 0;
    const meas0 = getMeasForOrigIdx(originalIndexes[0]!);
    const meas1 = getMeasForOrigIdx(originalIndexes[1]!);
    if (!meas0 || !meas1) return 0;

    if (numColumns > 1) {
      // Grid: gap between rows (check items in different rows)
      const firstRowEnd = Math.min(numColumns, originalIndexes.length);
      if (originalIndexes.length > firstRowEnd) {
        const lastInRow0 = getMeasForOrigIdx(originalIndexes[firstRowEnd - 1]!);
        const firstInRow1 = getMeasForOrigIdx(originalIndexes[firstRowEnd]!);
        if (lastInRow0 && firstInRow1) {
          return horizontal
            ? firstInRow1.x - (lastInRow0.x + lastInRow0.width)
            : firstInRow1.y - (lastInRow0.y + lastInRow0.height);
        }
      }
      return 0;
    }

    // List: gap = nextItem.y - (thisItem.y + thisItem.height)
    return horizontal
      ? meas1.x - (meas0.x + meas0.width)
      : meas1.y - (meas0.y + meas0.height);
  };

  /**
   * Virtualized single-column lists: FlatList only mounts (and so measures)
   * the rows in its render window. These helpers work from the measured rows
   * alone; they are used only when some row is unmeasured, so a fully
   * measured list keeps the exact layout math below.
   */
  const mainPos = (m: SortableItemMeasurement) => (horizontal ? m.x : m.y);
  const mainSize = (m: SortableItemMeasurement) => (horizontal ? m.width : m.height);

  /** Row gap from the first two adjacent measured, non-empty rows (else 0). */
  const computeSparseItemGap = (): number => {
    for (let i = 0; i + 1 < originalIndexes.length; i++) {
      const a = getMeasForOrigIdx(originalIndexes[i]!);
      const b = getMeasForOrigIdx(originalIndexes[i + 1]!);
      if (a && b && a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0) {
        return Math.max(0, mainPos(b) - mainPos(a) - mainSize(a));
      }
    }
    return 0;
  };

  /**
   * Main-axis shift that moves the row at display slot `i` of `order` from
   * its FlatList slot to its slot in `order`. Only the rows that change
   * sides of it count: every other row is before it in both orders (or in
   * neither), so its size cancels out. That is why unmeasured rows outside
   * the moved range don't matter. An unmeasured row that does change sides
   * counts at the mean measured size. Returns undefined for a row that has
   * no FlatList slot.
   */
  const makeSparseShift = (order: number[], phantom?: SortablePhantomSlot) => {
    const sizes = new Map<number, number>();
    let total = 0;
    let measuredCount = 0;
    for (const origIdx of originalIndexes) {
      const m = getMeasForOrigIdx(origIdx);
      if (!m) continue;
      sizes.set(origIdx, mainSize(m));
      total += mainSize(m);
      measuredCount++;
    }
    const estimate = measuredCount > 0 ? total / measuredCount : 0;
    const sizeOf = (origIdx: number) => sizes.get(origIdx) ?? estimate;
    const gap = computeSparseItemGap();

    // Prefix sums: FlatList (original) layout and the new order.
    const flatSlot = new Map<number, number>();
    const flatPrefix: number[] = [0];
    originalIndexes.forEach((origIdx, p) => {
      flatSlot.set(origIdx, p);
      flatPrefix.push(flatPrefix[p]! + sizeOf(origIdx));
    });
    const newPrefix: number[] = [0];
    order.forEach((origIdx, i) => newPrefix.push(newPrefix[i]! + sizeOf(origIdx)));
    const phantomSize = phantom
      ? (horizontal ? phantom.width : phantom.height) + gap
      : 0;

    return (i: number): number | undefined => {
      const origIdx = order[i];
      const p = origIdx !== undefined ? flatSlot.get(origIdx) : undefined;
      if (p === undefined) return undefined;
      const phantomShift = phantom && phantom.atDisplayIndex <= i ? phantomSize : 0;
      return newPrefix[i]! - flatPrefix[p]! + gap * (i - p) + phantomShift;
    };
  };

  /** Single-column shifts from measured rows only (see makeSparseShift). */
  const computeSparseShifts = (
    order: number[],
    skipIndex?: number,
    phantom?: SortablePhantomSlot,
  ): Record<string, Position> => {
    const shiftAt = makeSparseShift(order, phantom);
    const newShifts: Record<string, Position> = {};
    for (let i = 0; i < order.length; i++) {
      if (skipIndex !== undefined && i === skipIndex) continue;
      const origIdx = order[i]!;
      const item = stableData[origIdx];
      if (item === undefined || !getMeasForOrigIdx(origIdx)) continue;
      const d = shiftAt(i);
      if (d === undefined || Math.abs(d) <= 0.5) continue;
      newShifts[keyExtractor(item, origIdx)] = horizontal ? { x: d, y: 0 } : { x: 0, y: d };
    }
    return newShifts;
  };

  /**
   * Compute shifts for items in the given order. Returns a map of
   * item key → {x, y} shift, or undefined if measurements are missing.
   *
   * @param order Array of original data indices in desired display order
   * @param skipIndex Optional display index to skip (dragged item during drag)
   */
  const computeShiftsForOrder = (
    order: number[],
    skipIndex?: number,
    phantom?: SortablePhantomSlot,
  ): Record<string, Position> | undefined => {
    if (order.length === 0) return undefined;

    const measurements = order.map((origIdx) => getMeasForOrigIdx(origIdx));
    const missingShiftIdx = measurements.findIndex((m) => !m);
    if (missingShiftIdx >= 0) {
      return numColumns <= 1 ? computeSparseShifts(order, skipIndex, phantom) : undefined;
    }

    const gap = computeItemGap();

    const firstOrigIdx = originalIndexes[0];
    const startMeas = firstOrigIdx !== undefined ? getMeasForOrigIdx(firstOrigIdx) : undefined;
    if (!startMeas) {
      return undefined;
    }

    const targetPositions = new Map<number, Position>();

    if (numColumns <= 1) {
      let cursor = horizontal ? startMeas.x : startMeas.y;
      let displaySlot = 0;
      for (let i = 0; i < order.length; i++) {
        // Reserve space for phantom before laying out this item
        if (phantom && displaySlot === phantom.atDisplayIndex) {
          cursor += (horizontal ? phantom.width : phantom.height) + gap;
          displaySlot++;
        }
        const meas = measurements[i]!;
        if (horizontal) {
          targetPositions.set(i, { x: cursor, y: startMeas.y });
          cursor += meas.width + gap;
        } else {
          targetPositions.set(i, { x: startMeas.x, y: cursor });
          cursor += meas.height + gap;
        }
        displaySlot++;
      }
    } else if (getItemSpan) {
      // ── Mixed-size grid: bin-pack items into a 2D occupancy grid ──
      const geo = deriveGridGeometry();
      if (!geo) return undefined;

      const packing = packGrid(
        order.length,
        numColumns,
        (displayIdx) => getSpanForOrigIdx(order[displayIdx]!),
      );

      for (let i = 0; i < order.length; i++) {
        const gp = packing.positions[i]!;
        targetPositions.set(i, {
          x: geo.startX + gp.col * (geo.cellWidth + geo.colGap),
          y: geo.startY + gp.row * (geo.cellHeight + geo.rowGap),
        });
      }
    } else {
      // ── Uniform grid: col = i % numColumns ──
      let cursorY = startMeas.y;
      const colXPositions: number[] = [];
      for (let c = 0; c < numColumns && c < originalIndexes.length; c++) {
        const colMeas = getMeasForOrigIdx(originalIndexes[c]!);
        colXPositions.push(colMeas ? colMeas.x : 0);
      }
      for (let i = 0; i < order.length; i++) {
        const col = i % numColumns;
        targetPositions.set(i, { x: colXPositions[col] ?? 0, y: cursorY });
        if (col === numColumns - 1 || i === order.length - 1) {
          const rowStart = i - col;
          let rowHeight = 0;
          for (let j = rowStart; j <= i; j++) {
            rowHeight = Math.max(rowHeight, measurements[j]!.height);
          }
          cursorY += rowHeight + gap;
        }
      }
    }

    const newShifts: Record<string, Position> = {};
    for (let i = 0; i < order.length; i++) {
      if (skipIndex !== undefined && i === skipIndex) continue;
      const origIdx = order[i]!;
      const item = stableData[origIdx];
      if (item === undefined) continue;
      const key = keyExtractor(item, origIdx);
      const currentMeas = getMeasForOrigIdx(origIdx);
      if (!currentMeas) continue;
      const target = targetPositions.get(i);
      if (!target) continue;
      const dx = target.x - currentMeas.x;
      const dy = target.y - currentMeas.y;
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        newShifts[key] = { x: dx, y: dy };
      }
    }
    return newShifts;
  };

  /**
   * Compute and apply shifts during drag. The dragged item is skipped and
   * keeps its drag-start (committed) shift, so its placeholder holds still
   * at the slot it was picked up from.
   */
  const computeShifts = () => {
    // Live shifts animate. Set here, not at drag start: a flush that just
    // cleared the shifts instantly must not turn into an animation when a
    // drag starts in the next frames, or rows are measured mid-animation.
    instantClearSV.value = false;
    const pending = pendingOrderRef.current;
    const dragIdx = draggedDisplayIndexRef.current;
    const shifts = computeShiftsForOrder(pending, dragIdx, phantomRef.current ?? undefined);
    const origIdx = dragIdx !== undefined ? pending[dragIdx] : undefined;
    const item = origIdx !== undefined ? stableData[origIdx] : undefined;
    if (shifts && origIdx !== undefined && item !== undefined) {
      const key = keyExtractor(item, origIdx);
      const held = committedShiftsRef.current[key];
      if (held) {
        applyShifts({ ...shifts, [key]: held });
        return;
      }
    }
    applyShifts(shifts);
  };

  // ── Reorder during drag (ref-only, no state) ─────────────────────

  const moveDraggedItem = (toDisplayIndex: number) => {
    const fromIdx = draggedDisplayIndexRef.current;
    if (fromIdx === undefined || fromIdx === toDisplayIndex) return;

    // Don't move to a fixed item's position
    const prev = pendingOrderRef.current;
    if (prev.length === 0) return;
    const targetOrigIdx = prev[toDisplayIndex];
    if (targetOrigIdx !== undefined) {
      const targetItem = stableData[targetOrigIdx];
      if (targetItem !== undefined) {
        const targetKey = keyExtractor(targetItem, targetOrigIdx);
        if (fixedKeys.current.has(targetKey)) return;
      }
    }

    let newOrder: number[];
    if (reorderStrategy === 'swap') {
      newOrder = [...prev];
      const temp = newOrder[fromIdx];
      newOrder[fromIdx] = newOrder[toDisplayIndex]!;
      newOrder[toDisplayIndex] = temp!;
    } else {
      newOrder = [...prev];
      const [removed] = newOrder.splice(fromIdx, 1);
      if (removed !== undefined) {
        newOrder.splice(toDisplayIndex, 0, removed);
      }
    }

    pendingOrderRef.current = newOrder;
    draggedDisplayIndexRef.current = toDisplayIndex;

    // Update visual shifts
    computeShifts();
  };

  // ── Commit visual order (permanent shifts, no FlatList data change) ──

  /**
   * Store the current pending order as the committed visual order.
   * Called after drag ends — FlatList data is NOT changed. Items stay
   * at their FlatList positions and shifts provide the visual reorder.
   */
  const commitVisualOrder = () => {
    const pending = pendingOrderRef.current;
    if (pending.length === 0) return;

    committedOrderRef.current = [...pending];
    committedKeyOrderRef.current = pending.map((origIdx) => {
      const item = stableData[origIdx];
      return item !== undefined ? keyExtractor(item, origIdx) : '';
    });
    // Store final shifts (all items including formerly-dragged) for cancel revert.
    const finalShifts = computeShiftsForOrder(pending);
    committedShiftsRef.current = finalShifts ?? {};
  };

  /** Flag: next stableData change should clear shifts via runOnUI */
  const pendingShiftFlushRef = useRef(false);
  /** Flag: flushVisualOrder was called and has not been applied yet */
  const flushRequestedRef = useRef(false);
  /** Flag: next stableData change re-applies the permanent shifts (onItemTouchStart) */
  const pendingShiftRestoreRef = useRef(false);
  /** The last applied flush, until the next touch checks it (onItemTouchStart). */
  const lastFlushRef = useRef<{
    prev: T[];
    next: T[];
    order: number[];
    keys: string[];
    shifts: Record<string, Position>;
    measurements: Map<string, SortableItemMeasurement>;
  } | undefined>(undefined);
  const stableDataRef = useRef(stableData);
  stableDataRef.current = stableData;

  /** Whether `data` is in the committed visual order, compared by key. */
  const matchesCommittedKeys = (data: readonly T[]) => {
    const committedKeys = committedKeyOrderRef.current;
    if (committedKeys.length !== data.length) return false;
    for (let i = 0; i < data.length; i++) {
      const item = data[i];
      if (item === undefined || keyExtractor(item, i) !== committedKeys[i]) {
        return false;
      }
    }
    return true;
  };

  /**
   * Flush permanent shifts: update stableData to match rawData and clear
   * shifts, so FlatList cells move to their real positions (touch hit
   * testing, renderItem indexes). Applied only once the parent has echoed
   * the latest reorder (rawData differs from stableData and is in the
   * committed key order; an earlier echo is not enough). Uncontrolled
   * parents never echo, so they keep the committed order and permanent
   * shifts. Never applied during a drag: pendingOrderRef indexes into
   * stableData. Nor while a touch is down: cells are index-keyed, so the
   * flush renders another item in the cell under the finger, and a long
   * press that began on that cell would drag the new item.
   */
  const flushIfReady = () => {
    if (!flushRequestedRef.current) return;
    if (dragActiveRef.current || pressActiveRef.current
      || pendingOrderRef.current.length > 0) return;
    const currentRawData = rawDataRef.current;
    if (currentRawData === stableDataRef.current) return;
    if (
      committedKeyOrderRef.current.length > 0 &&
      !matchesCommittedKeys(currentRawData)
    ) {
      return;
    }
    flushRequestedRef.current = false;
    lastFlushRef.current = {
      prev: stableDataRef.current,
      next: currentRawData,
      order: committedOrderRef.current,
      keys: committedKeyOrderRef.current,
      shifts: committedShiftsRef.current,
      measurements: new Map(itemMeasurements.current),
    };
    pendingShiftRestoreRef.current = false;
    committedOrderRef.current = [];
    committedKeyOrderRef.current = [];
    committedShiftsRef.current = {};
    pendingShiftFlushRef.current = true;
    setStableData(currentRawData);
    // Shift clearing is queued from the useLayoutEffect below, in the
    // commit that renders the flush. That does not make them atomic on
    // screen: on Android the Fabric mount can show a frame before the clear
    // (each cell's new item with the old item's shift), see onItemTouchStart.
  };

  const flushVisualOrder = () => {
    flushRequestedRef.current = true;
    flushIfReady();
  };

  /**
   * A touch that reaches JS after a flush may have been hit-tested before the
   * flush rendered natively: it began on index-keyed cell `index` while that
   * cell still showed its old item at its permanent shift, and the long press
   * would then drag the cell's new item (pressed B, dragged C). Where the cell
   * was drawn on the frame Gesture Handler hit-tested tells which frame that
   * was. At its layout: the flush had rendered, keep it. At the old item's
   * pre-flush rect: undo the flush, so the cell shows the item that was under
   * the finger again, and keep it requested: setPressActive holds it until
   * the touch ends. The visual order is the same either way.
   *
   * The flush's Fabric commit can also land a frame before its shift clear:
   * each cell then shows its new item at its new layout with the old item's
   * shift. With rows of different sizes that puts a cell under the finger
   * whose item was under it in neither tree (B pressed at the top, A lifted).
   * Returns true for a cell drawn there: it must not drag this touch.
   *
   * Driven by Gesture Handler's begin, not RN's touch start: the long press
   * lifts the cell Gesture Handler picked, and on the frame between the mount
   * and the clear RN's responder can be another cell (#378, Android).
   */
  const onItemTouchStart = (
    index: number,
    getGeometry: () => { drawn: Position; grabOffset: Position; layout: Position & ViewDimensions; origin: Position } | undefined,
    unblock: () => void
  ): boolean => {
    // A press is down. Gesture Handler's begin reaches JS before RN's touch
    // start (the container's setPressActive): hold the flush from here, or a
    // flush landing between them renders another item in this cell.
    pressActiveRef.current = true;
    undoneGrabRef.current = undefined;
    const flushed = lastFlushRef.current;
    if (!flushed) return false;
    lastFlushRef.current = undefined;
    if (dragActiveRef.current || pendingOrderRef.current.length > 0
      || committedOrderRef.current.length > 0 || rawDataRef.current !== flushed.next) return false;
    const oldItem = flushed.prev[index];
    const newItem = flushed.next[index];
    const oldKey = oldItem !== undefined ? keyExtractor(oldItem, index) : undefined;
    const shift = oldKey !== undefined ? flushed.shifts[oldKey] : undefined;
    if (!shift || (Math.abs(shift.x) < 1 && Math.abs(shift.y) < 1)) return false;
    const geometry = getGeometry();
    if (!geometry) return false;
    const { drawn, origin } = geometry;
    // Root-relative positions from the pre-flush measurements: the cell is
    // laid out where the new item was drawn before the flush (its measurement
    // + shift), and the old item was drawn at its measurement + shift. The
    // cell's own spatial entry is its pre-flush layout until it re-measures.
    // Rows of different sizes move the cell's origin, so the old item's own
    // shift alone is only right for equal rows (the fallback when either row
    // is unmeasured).
    const oldM = flushed.measurements.get(oldKey!);
    const newKey = newItem !== undefined ? keyExtractor(newItem, index) : undefined;
    const newM = newKey !== undefined ? flushed.measurements.get(newKey) : undefined;
    const newShift = (newKey !== undefined && flushed.shifts[newKey]) || { x: 0, y: 0 };
    const layout = oldM && newM
      ? { x: origin.x + newM.x + newShift.x, y: origin.y + newM.y + newShift.y }
      : geometry.layout;
    const old = oldM && newM
      ? { x: origin.x + oldM.x + shift.x, y: origin.y + oldM.y + shift.y }
      : { x: layout.x + shift.x, y: layout.y + shift.y };
    // The frame mounted before the clear: the new layout, the old shift.
    // Equal rows: the same as `old`, and the undo shows the same item there.
    const mounted = { x: layout.x + shift.x, y: layout.y + shift.y };
    const dist = (p: Position) => Math.abs(drawn.x - p.x) + Math.abs(drawn.y - p.y);
    if (dist(layout) <= Math.min(dist(old), dist(mounted))) return false;
    if (dist(mounted) < dist(old)) {
      pressBlockReleasesRef.current.push(unblock);
      return true;
    }
    // The undo draws the old item where the begin saw it, a render and a UI
    // frame from now; the long press can activate first and measure the cell
    // at its own layout (#393). Its drag takes the begin's grab offset.
    undoneGrabRef.current = { index, grabOffset: geometry.grabOffset };
    committedOrderRef.current = flushed.order;
    committedKeyOrderRef.current = flushed.keys;
    committedShiftsRef.current = flushed.shifts;
    flushRequestedRef.current = true;
    shiftsJSRef.current = flushed.shifts;
    if (pendingShiftFlushRef.current) {
      // Not rendered yet: the shifts were never cleared.
      pendingShiftFlushRef.current = false;
    } else {
      pendingShiftRestoreRef.current = true;
    }
    setStableData(flushed.prev);
    return false;
  };

  const setPressActive = (active: boolean) => {
    pressActiveRef.current = active;
    if (!active) {
      const releases = pressBlockReleasesRef.current;
      pressBlockReleasesRef.current = [];
      for (const release of releases) release();
    }
    // A frame later: when the press became a drag, its handleDragStart
    // (dragActiveRef) may reach JS after the touch cancel.
    if (!active) requestAnimationFrame(flushIfReady);
  };

  // When flushVisualOrder updates stableData, clear shifts from the same
  // commit phase. The runOnUI worklet and the Fabric commit are both queued
  // from this useLayoutEffect, but they are not atomic on screen: on Android
  // the mount can show one frame with each cell's new item at the old
  // item's shift before the clear lands (a visible blink, #378).
  useLayoutEffect(() => {
    if (pendingShiftFlushRef.current) {
      pendingShiftFlushRef.current = false;
      shiftsJSRef.current = {};
      runOnUI(() => {
        'worklet';
        instantClearSV.value = true;
        shiftsRef.value = {};
      })();
    } else if (pendingShiftRestoreRef.current) {
      // onItemTouchStart undid the flush: put the permanent shifts back.
      pendingShiftRestoreRef.current = false;
      runOnUI((_shifts: Record<string, Position>) => {
        'worklet';
        instantClearSV.value = true;
        shiftsRef.value = _shifts;
      })(committedShiftsRef.current);
    }
  }, [stableData, instantClearSV, shiftsRef]);

  // ── Drag state methods ─────────────────────────────────────────────

  const setDraggedItem = (index: number) => {
    draggedItem.value = index;
  };

  const resetDraggedItem = () => {
    draggedItem.value = -1;
    draggedDisplayIndexRef.current = undefined;
    dragStartIndexRef.current = undefined;
    pendingOrderRef.current = [];
    // A cancelled drag may have deferred a flush for an echo that
    // arrived mid-drag; apply it now that the drag is over. Deferred a
    // frame: when a new drag cancels this one's snap, finalizeDrag runs
    // inside its handleDragStart, before its onMonitorDragStart fills
    // pendingOrderRef, so a sync flush would land under the new drag.
    requestAnimationFrame(flushIfReady);
  };

  /**
   * Initialize pending order from current originalIndexes at drag start.
   */
  const initPendingOrder = () => {
    lastFlushRef.current = undefined;
    // Start from the committed visual order (what the user sees),
    // NOT originalIndexes (always identity with permanent shifts).
    const committed = committedOrderRef.current;
    pendingOrderRef.current = committed.length > 0
      ? [...committed]
      : [...originalIndexes];
  };

  /**
   * Cancel drag without reorder — clears shifts instantly and makes item visible.
   * Used when the drag ends but no reorder happened (item snaps back to origin).
   */
  const cancelDrag = () => {
    instantClearSV.value = true;
    // Revert to committed shifts from the previous drag (if any).
    // If no previous drag, clears to empty (identity positions).
    shiftsJSRef.current = committedShiftsRef.current;
    shiftsRef.value = committedShiftsRef.current;
  };

  // ── Cross-container phantom slot methods ────────────────────────────

  const setPhantomSlot = (atDisplayIndex: number, width: number, height: number) => {
    if (pendingOrderRef.current.length === 0) {
      const committed = committedOrderRef.current;
      pendingOrderRef.current = committed.length > 0
        ? [...committed]
        : [...originalIndexes];
    }
    instantClearSV.value = false;
    phantomRef.current = { atDisplayIndex, width, height };
    const shifts = computeShiftsForOrder(
      pendingOrderRef.current,
      undefined,
      phantomRef.current,
    );
    applyShifts(shifts);
  };

  const clearPhantomSlot = () => {
    phantomRef.current = undefined;
    instantClearSV.value = false;
    const shifts = computeShiftsForOrder(pendingOrderRef.current);
    if (shifts !== undefined) {
      applyShifts(shifts);
    } else {
      shiftsJSRef.current = committedShiftsRef.current;
      shiftsRef.value = committedShiftsRef.current;
    }
    pendingOrderRef.current = [];
  };

  const ejectDraggedItem = () => {
    const dragIdx = draggedDisplayIndexRef.current;
    if (dragIdx === undefined) return;
    const pending = pendingOrderRef.current;
    if (pending.length === 0 || dragIdx >= pending.length) return;
    const newOrder = [...pending];
    newOrder.splice(dragIdx, 1);
    pendingOrderRef.current = newOrder;
    instantClearSV.value = false;
    applyShifts(computeShiftsForOrder(newOrder));
    draggedDisplayIndexRef.current = undefined;
  };

  const reinjectDraggedItem = (displayIndex: number, originalIndex: number) => {
    const pending = pendingOrderRef.current;
    if (pending.length === 0) {
      const committed = committedOrderRef.current;
      pendingOrderRef.current = committed.length > 0
        ? [...committed]
        : [...originalIndexes];
    }
    const newOrder = [...pendingOrderRef.current];
    newOrder.splice(displayIndex, 0, originalIndex);
    pendingOrderRef.current = newOrder;
    draggedDisplayIndexRef.current = displayIndex;
    instantClearSV.value = false;
    computeShifts();
  };

  const getPhantomSnapTarget = (): DraxSnapbackTarget => {
    const containerMeasurements = containerMeasurementsRef.current;
    if (!containerMeasurements) return DraxSnapbackTargetPreset.Default;
    const phantom = phantomRef.current;
    if (!phantom) return DraxSnapbackTargetPreset.Default;
    const pending = pendingOrderRef.current;

    if (pending.length === 0) {
      return {
        x: containerMeasurements.x - scrollPositionJSRef.current.x,
        y: containerMeasurements.y - scrollPositionJSRef.current.y,
      };
    }

    const gap = computeItemGap();
    const firstOrigIdx = originalIndexes[0];
    const startMeas = firstOrigIdx !== undefined ? getMeasForOrigIdx(firstOrigIdx) : undefined;
    if (!startMeas) return DraxSnapbackTargetPreset.Default;

    let cursor = horizontal ? startMeas.x : startMeas.y;
    let displaySlot = 0;

    for (let i = 0; i < pending.length; i++) {
      if (displaySlot === phantom.atDisplayIndex) {
        const phantomPos = horizontal
          ? { x: cursor, y: startMeas.y }
          : { x: startMeas.x, y: cursor };
        return {
          x: containerMeasurements.x + phantomPos.x - scrollPositionJSRef.current.x,
          y: containerMeasurements.y + phantomPos.y - scrollPositionJSRef.current.y,
        };
      }
      const meas = getMeasForOrigIdx(pending[i]!);
      if (!meas) return DraxSnapbackTargetPreset.Default;
      cursor += (horizontal ? meas.width : meas.height) + gap;
      displaySlot++;
    }

    // Phantom at end
    const phantomPos = horizontal
      ? { x: cursor, y: startMeas.y }
      : { x: startMeas.x, y: cursor };
    return {
      x: containerMeasurements.x + phantomPos.x - scrollPositionJSRef.current.x,
      y: containerMeasurements.y + phantomPos.y - scrollPositionJSRef.current.y,
    };
  };

  /**
   * Compute the display slot (index) from a container-local content position.
   * Used when dragging over empty space (no receiver hit) to determine
   * which slot the dragged item should occupy.
   */
  const getSlotFromPosition = (
    contentPos: Position,
    slotCount = pendingOrderRef.current.length
  ): number => {
    if (slotCount === 0) return 0;

    // Use ORIGINAL layout positions for stable slot boundaries.
    // Key insight: slot boundaries must NOT shift when items are reordered
    // during drag. Using pending-order measurements causes oscillation:
    // move changes boundaries → same position maps to new slot → another
    // move → boundaries shift again → gap keeps running from the finger.
    // Original layout positions are fixed throughout the drag.
    // A list whose committed order is not flushed yet (a press holds the
    // flush, or an uncontrolled parent) draws that order at its permanent
    // shifts: its slots are those rows as drawn, so rows of different sizes
    // keep their own boundaries. The committed order is fixed during a drag.
    const committed = numColumns <= 1 ? committedOrderRef.current : [];
    const measurements = committed.length === originalIndexes.length
      ? committed.map((origIdx) => {
        const meas = getMeasForOrigIdx(origIdx);
        const item = stableData[origIdx];
        const shift = item !== undefined ? committedShiftsRef.current[keyExtractor(item, origIdx)] : undefined;
        return meas && shift ? { ...meas, x: meas.x + shift.x, y: meas.y + shift.y } : meas;
      })
      : originalIndexes.map((origIdx) => getMeasForOrigIdx(origIdx));
    const missingIdx = measurements.findIndex((m) => !m);
    if (missingIdx >= 0) {
      if (numColumns > 1) return draggedDisplayIndexRef.current ?? 0;
      // Virtualized list: only the measured (mounted) rows decide, each at
      // its own original layout position. Before the first measured row the
      // slot is that row; past the last measured row, the last one.
      const sparseGap = computeSparseItemGap();
      const pos = horizontal ? contentPos.x : contentPos.y;
      const count = Math.min(measurements.length, slotCount);
      let last: number | undefined;
      for (let i = 0; i < count; i++) {
        const meas = measurements[i];
        if (!meas) continue;
        if (pos < mainPos(meas) + mainSize(meas) + sparseGap / 2) return i;
        last = i;
      }
      return last ?? draggedDisplayIndexRef.current ?? 0;
    }

    const gap = computeItemGap();

    // Use the shorter of measurements and slotCount to avoid out-of-bounds access.
    const itemCount = Math.min(measurements.length, slotCount);
    if (itemCount === 0) return 0;

    if (numColumns <= 1) {
      // Single-column list — find which slot the position falls in.
      // Boundary is at the gap midpoint between adjacent items, making
      // forward and backward equally responsive (distance = size/2 + gap/2).
      // Using item centers (50%) would be asymmetric: the hover center
      // starts AT the forward boundary but a full item-height from the
      // backward boundary, making forward too sensitive and backward too sluggish.
      const firstMeas = measurements[0];
      if (!firstMeas) return 0;
      let cursor = horizontal ? firstMeas.x : firstMeas.y;

      for (let i = 0; i < itemCount; i++) {
        const meas = measurements[i];
        if (!meas) continue;
        const size = horizontal ? meas.width : meas.height;
        const boundary = cursor + size + gap / 2; // midpoint of gap after item
        const pos = horizontal ? contentPos.x : contentPos.y;

        if (pos < boundary) return i;
        cursor += size + gap;
      }
      return itemCount - 1;
    } else if (getItemSpan) {
      // ── Mixed-size grid: map finger to cell, then to display index ──
      const geo = deriveGridGeometry();
      if (!geo) return draggedDisplayIndexRef.current ?? 0;

      // Pack original order (stable positions during drag)
      const origPacking = packGrid(
        itemCount,
        numColumns,
        (displayIdx) => getSpanForOrigIdx(originalIndexes[displayIdx]!),
      );

      // Find which grid cell the finger is in
      const cellCol = Math.max(0, Math.min(
        Math.floor((contentPos.x - geo.startX + geo.colGap / 2) / (geo.cellWidth + geo.colGap)),
        numColumns - 1,
      ));
      const cellRow = Math.max(0, Math.floor(
        (contentPos.y - geo.startY + geo.rowGap / 2) / (geo.cellHeight + geo.rowGap),
      ));

      // Build cell → display index map (all cells each item occupies)
      const cellOwner = new Map<string, number>();
      for (let i = 0; i < origPacking.positions.length && i < itemCount; i++) {
        const pos = origPacking.positions[i]!;
        const span = getSpanForOrigIdx(originalIndexes[i]!);
        for (let r = 0; r < span.rowSpan; r++) {
          for (let c = 0; c < span.colSpan; c++) {
            cellOwner.set(`${pos.row + r},${pos.col + c}`, i);
          }
        }
      }

      // Direct cell hit
      const owner = cellOwner.get(`${cellRow},${cellCol}`);
      if (owner !== undefined) return Math.min(owner, slotCount - 1);

      // Empty cell — find nearest item by center distance
      let minDist = Infinity;
      let nearest = 0;
      for (let i = 0; i < origPacking.positions.length && i < itemCount; i++) {
        const meas = measurements[i];
        if (!meas) continue;
        const cx = meas.x + meas.width / 2;
        const cy = meas.y + meas.height / 2;
        const dist = Math.abs(contentPos.x - cx) + Math.abs(contentPos.y - cy);
        if (dist < minDist) {
          minDist = dist;
          nearest = i;
        }
      }
      return Math.min(nearest, slotCount - 1);
    } else {
      // ── Uniform grid — find row then column ──
      const firstMeas = measurements[0];
      if (!firstMeas) return 0;
      let cursorY = firstMeas.y;

      // Find row — use full row boundary (not center) so the bottom
      // half of a row doesn't spill into the next row.
      let targetRow = 0;
      const totalRows = Math.ceil(itemCount / numColumns);
      for (let row = 0; row < totalRows; row++) {
        const rowStart = row * numColumns;
        const rowEnd = Math.min(rowStart + numColumns, itemCount);
        let rowHeight = 0;
        for (let col = rowStart; col < rowEnd; col++) {
          const colMeas = measurements[col];
          if (colMeas) rowHeight = Math.max(rowHeight, colMeas.height);
        }
        if (contentPos.y < cursorY + rowHeight + gap / 2) {
          targetRow = row;
          break;
        }
        cursorY += rowHeight + gap;
        targetRow = row;
      }

      // Find column within row — use gap midpoint for symmetric sensitivity
      const colXPositions: number[] = [];
      for (let c = 0; c < numColumns && c < originalIndexes.length; c++) {
        const origIdx = originalIndexes[c];
        const colMeas = origIdx !== undefined ? getMeasForOrigIdx(origIdx) : undefined;
        colXPositions.push(colMeas ? colMeas.x : 0);
      }
      const firstMeasWidth = firstMeas.width;
      const colGap = numColumns >= 2 && colXPositions.length >= 2
        ? (colXPositions[1] ?? 0) - ((colXPositions[0] ?? 0) + firstMeasWidth)
        : 0;

      let targetCol = 0;
      for (let c = 0; c < numColumns; c++) {
        const colX = colXPositions[c] ?? 0;
        const colMeas = measurements[Math.min(c, measurements.length - 1)];
        if (!colMeas) break;
        const colBoundary = colX + colMeas.width + colGap / 2;
        if (contentPos.x < colBoundary) {
          targetCol = c;
          break;
        }
        targetCol = c;
      }

      return Math.min(targetRow * numColumns + targetCol, slotCount - 1);
    }
  };

  // ── Snapback target ─────────────────────────────────────────────────

  const getSnapbackTarget = (): DraxSnapbackTarget => {
    const containerMeasurements = containerMeasurementsRef.current;
    if (!containerMeasurements) return DraxSnapbackTargetPreset.Default;

    const displayIdx = draggedDisplayIndexRef.current;
    if (displayIdx === undefined) return DraxSnapbackTargetPreset.Default;

    const pending = pendingOrderRef.current;
    if (pending.length === 0) return DraxSnapbackTargetPreset.Default;

    // Compute the target position for the dragged item by laying out
    // items in the pending order and accumulating dimensions.
    // This is the same logic as computeShifts but we only need the
    // position at displayIdx.
    const measurements = pending.map((origIdx) => getMeasForOrigIdx(origIdx));
    if (measurements.some((m) => !m)) {
      // Virtualized single-column list: the dragged row's own FlatList
      // position plus its shift into the target slot.
      const draggedOrigIdx = pending[displayIdx];
      const draggedMeas = draggedOrigIdx !== undefined
        ? getMeasForOrigIdx(draggedOrigIdx)
        : undefined;
      const d = numColumns <= 1 && draggedMeas
        ? makeSparseShift(pending)(displayIdx)
        : undefined;
      if (!draggedMeas || d === undefined) return DraxSnapbackTargetPreset.Default;
      return {
        x: containerMeasurements.x + draggedMeas.x + (horizontal ? d : 0)
          - scrollPositionJSRef.current.x,
        y: containerMeasurements.y + draggedMeas.y + (horizontal ? 0 : d)
          - scrollPositionJSRef.current.y,
      };
    }

    let targetPos: Position;

    const gap = computeItemGap();

    // Use FlatList's actual starting position, not pending[0] which
    // may be the dragged item at the wrong FlatList slot.
    const snapFirstOrigIdx = originalIndexes[0];
    const snapStartMeas = snapFirstOrigIdx !== undefined
      ? getMeasForOrigIdx(snapFirstOrigIdx)
      : undefined;
    if (!snapStartMeas) return DraxSnapbackTargetPreset.Default;

    if (numColumns <= 1) {
      // Single-column list
      let cursor = horizontal ? snapStartMeas.x : snapStartMeas.y;

      for (let i = 0; i < displayIdx; i++) {
        const meas = measurements[i]!;
        cursor += (horizontal ? meas.width : meas.height) + gap;
      }

      targetPos = horizontal
        ? { x: cursor, y: snapStartMeas.y }
        : { x: snapStartMeas.x, y: cursor };
    } else if (getItemSpan) {
      // Mixed-size grid — pack items and find target position
      const geo = deriveGridGeometry();
      if (!geo) return DraxSnapbackTargetPreset.Default;

      const packing = packGrid(
        pending.length,
        numColumns,
        (di) => getSpanForOrigIdx(pending[di]!),
      );

      const gp = packing.positions[displayIdx];
      if (!gp) return DraxSnapbackTargetPreset.Default;

      targetPos = {
        x: geo.startX + gp.col * (geo.cellWidth + geo.colGap),
        y: geo.startY + gp.row * (geo.cellHeight + geo.rowGap),
      };
    } else {
      // Uniform grid
      let cursorY = snapStartMeas.y;
      const targetRow = Math.floor(displayIdx / numColumns);
      const targetCol = displayIdx % numColumns;

      for (let row = 0; row < targetRow; row++) {
        const rowStart = row * numColumns;
        const rowEnd = Math.min(rowStart + numColumns, pending.length);
        let rowHeight = 0;
        for (let col = rowStart; col < rowEnd; col++) {
          rowHeight = Math.max(rowHeight, measurements[col]!.height);
        }
        cursorY += rowHeight + gap;
      }

      const colMeas = getMeasForOrigIdx(originalIndexes[targetCol]!);
      targetPos = { x: colMeas ? colMeas.x : 0, y: cursorY };
    }

    return {
      x: containerMeasurements.x + targetPos.x - scrollPositionJSRef.current.x,
      y: containerMeasurements.y + targetPos.y - scrollPositionJSRef.current.y,
    };
  };

  // ── Scroll event handlers ─────────────────────────────────────────

  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { x, y } = event.nativeEvent.contentOffset;
    scrollPositionJSRef.current = { x, y };
    runOnUI((_event: NativeScrollEvent) => {
      'worklet';
      scrollPosition.value = {
        x: _event.contentOffset.x,
        y: _event.contentOffset.y,
      };
    })(event.nativeEvent);
  };

  const onContentSizeChange = (width: number, height: number) => {
    contentSizeRef.current = { x: width, y: height };
  };

  // ── Build the internal object ─────────────────────────────────────
  // Flatten once per render (not memoized): RC1's externalDrop mock has no
  // useMemo dispatcher. Docs tell callers to pass a stable style.
  const internal: SortableListInternal<T> = {
    id,
    horizontal,
    numColumns,
    reorderStrategy,
    longPressDelay,
    lockToMainAxis,
    animationConfig,
    getItemSpan,
    inactiveItemStyle,
    draggedItemStyle: StyleSheet.flatten(draggedItemStyle) ?? undefined,
    itemEntering,
    itemExiting,
    fixedKeys,
    draggedItem,
    itemMeasurements,
    layoutPositionedRef,
    originalIndexes,
    keyExtractor,
    data: stableData,
    rawData: stableData,
    moveDraggedItem,
    getSnapbackTarget,
    setDraggedItem,
    resetDraggedItem,
    scrollPosition,
    scrollPositionJSRef,
    containerMeasurementsRef,
    contentSizeRef,
    autoScrollEnabled,
    autoScrollIntervalLength,
    autoScrollInitialDelay,
    autoScrollJumpRatio,
    autoScrollBackThreshold,
    autoScrollForwardThreshold,
    autoScrollForeignDrags,
    onDragStart,
    onDragPositionChange,
    onDragEnd,
    onExternalDrop,
    onReorder,
    getMeasurementByOriginalIndex,
    dropTargetPositionSV,
    dropTargetVisibleSV,
    onItemSnapEndRef,
    dragActiveRef,
    setPressActive,
    onItemTouchStart,
    undoneGrabRef,
    draggedDisplayIndexRef,
    dragStartIndexRef,
    shiftsRef,
    shiftsJSRef,
    instantClearSV,
    shiftsValidSV,
    initPendingOrder,
    commitVisualOrder,
    flushVisualOrder,
    computeShiftsForOrder,
    committedOrderRef,
    pendingOrderRef,
    cancelDrag,
    getSlotFromPosition,
    phantomRef,
    setPhantomSlot,
    clearPhantomSlot,
    ejectDraggedItem,
    reinjectDraggedItem,
    getPhantomSnapTarget,
    ghostShiftsRef,
    committedShiftsRef,
    skipShiftsInvalidationRef,
  };

  // Stable index-based keyExtractor prevents FlatList from unmounting cells
  // when data reorders. Cells stay at their FlatList index and React updates
  // content in place (no unmount/remount), eliminating the multi-frame blink.
  const stableKeyExtractor = useStableKeyExtractor<T>();

  return {
    data: stableData,
    onScroll,
    onContentSizeChange,
    stableKeyExtractor,
    _internal: internal,
  };
};
