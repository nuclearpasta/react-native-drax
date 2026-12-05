import type { ReactNode, RefObject } from 'react';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { StyleSheet } from 'react-native';
import type { GestureResponderEvent, StyleProp, ViewStyle } from 'react-native';
import type { SharedValue } from 'react-native-reanimated';
import Reanimated, { useAnimatedStyle, withTiming } from 'react-native-reanimated';
import { runOnJS, runOnUI } from 'react-native-worklets';
import { DraxView } from './DraxView';
import { useDraxContext } from './hooks/useDraxContext';
import { useWebScrollFreeze } from './hooks/useWebScrollFreeze';
import type { AutoScrollTimer } from './autoScrollTimer';
import { startAutoScrollTimer, stopAutoScrollTimer } from './autoScrollTimer';
import { ITEM_SHIFT_ANIMATION_DURATION } from './params';
import { useSortableBoardContext } from './SortableBoardContext';
import type {
  DropIndicatorProps,
  Position,
  DraxDragEventData,
  DraxMonitorDragDropEventData,
  DraxMonitorEndEventData,
  DraxMonitorEventData,
  DraxProtocolDragEndResponse,
  DraxViewProps,
  SortableItemMeasurement,
  SortableListHandle,
} from './types';
import {
  AutoScrollDirection,
  isSortableItemPayload,
  isWithCancelledFlag,
} from './types';

/**
 * Touch sensor jitter threshold in pixels.
 * Computes actual finger displacement from drag start and ignores
 * reorder when the finger hasn't meaningfully moved.
 */
const FINGER_JITTER_THRESHOLD = 5;

/** Offset from the hover centre (where drag events are measured) to the finger. */
function fingerFromCentre(eventData: DraxDragEventData) {
  const { grabOffset, measurements } = eventData.dragged;
  if (!measurements) return undefined;
  return {
    x: grabOffset.x - measurements.width / 2,
    y: grabOffset.y - measurements.height / 2,
  };
}

/**
 * How far the finger has moved since pickup (L1). `dragTranslation` runs from
 * the finger's start to the hover centre, so shift it back onto the finger.
 */
function computeFingerDisplacement(eventData: DraxDragEventData): number {
  const shift = fingerFromCentre(eventData);
  if (!shift) return Infinity;
  return (
    Math.abs(eventData.dragTranslation.x + shift.x) +
    Math.abs(eventData.dragTranslation.y + shift.y)
  );
}

export interface SortableContainerProps {
  sortable: SortableListHandle<any>;
  scrollRef: RefObject<any>;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
  draxViewProps?: Partial<DraxViewProps>;
  renderDropIndicator?: (props: DropIndicatorProps) => ReactNode;
}

export const SortableContainer = ({
  sortable,
  scrollRef,
  style,
  children,
  draxViewProps,
  renderDropIndicator,
}: SortableContainerProps) => {
  const {
    id,
    horizontal,
    numColumns,
    draggedItem,
    rawData,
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
    onDragStart: onDragStartCallback,
    onDragPositionChange: onDragPositionChangeCallback,
    onDragEnd: onDragEndCallback,
    onExternalDrop,
    onReorder,
    getMeasurementByOriginalIndex,
    dropTargetPositionSV,
    dropTargetVisibleSV,
    draggedDisplayIndexRef,
    dragStartIndexRef,
    initPendingOrder,
    commitVisualOrder,
    computeShiftsForOrder,
    pendingOrderRef,
    committedOrderRef,
    committedShiftsRef,
    cancelDrag,
    shiftsRef,
    shiftsJSRef,
    instantClearSV,
    shiftsValidSV,
    getSlotFromPosition,
    keyExtractor,
    itemMeasurements,
  } = sortable._internal;

  // Access hover SharedValues from DraxContext for deferred clearing.
  const {
    hoverReadySV,
    dragPhaseSV,
    draggedIdSV,
    hoverPositionSV,
    hoverClearDeferredRef,
    setHoverContent,
  } = useDraxContext();

  const boardContext = useSortableBoardContext();

  useEffect(() => {
    if (!boardContext) return;
    boardContext.registerColumn(id, sortable._internal);
    return () => boardContext.unregisterColumn(id);
  }, [boardContext, id, sortable._internal]);

  const itemCount = rawData.length;
  const scrollStateRef = useRef(AutoScrollDirection.None);
  const scrollTimerRef = useRef<AutoScrollTimer>({});
  const draggedToIndex = useRef<number | undefined>(undefined);
  /** Key of this list's row being dragged; its index can go stale if `data`
   *  changes mid-drag, and DraxList's cells are keyed by index. */
  const draggedKeyRef = useRef<string | undefined>(undefined);
  const jitterExceededRef = useRef(false);
  // Track last receiver that triggered a reorder to prevent oscillation.
  // After moveDraggedItem inserts at position R, the receiver shifts to R-1.
  // Next frame, same receiver at R-1 would move backward — skip it.
  const lastMoveReceiverRef = useRef<number | undefined>(undefined);
  const lastMoveDirectionRef = useRef<number>(0); // +1 forward, -1 backward
  /** The gap a foreign drag has open: its index and what it was built from. */
  const foreignGapRef = useRef<
    { index: number; base: Record<string, Position>; data: unknown[] } | undefined
  >(undefined);


  const { freeze: freezeScroll, unfreeze: unfreezeScroll } = useWebScrollFreeze(scrollRef);

  /** Set when handleInternalDragEnd sent onReorder at release. */
  const reorderSentAtReleaseRef = useRef(false);

  /** The reorder the current drag makes, or undefined if it made none. */
  const getReorderEvent = () => {
    const startIdx = dragStartIndexRef.current;
    const endIdx = draggedDisplayIndexRef.current;
    const pending = pendingOrderRef.current;
    if (startIdx === undefined || endIdx === undefined
      || startIdx === endIdx || pending.length === 0) return undefined;
    const draggedOrigIdx = pending[endIdx];
    const displacedOrigIdx = pending[startIdx];
    return {
      data: pending
        .map((idx) => rawData[idx])
        .filter((item): item is any => item !== undefined),
      fromIndex: startIdx,
      toIndex: endIdx,
      fromItem: draggedOrigIdx !== undefined ? rawData[draggedOrigIdx] as any : undefined as any,
      toItem: displacedOrigIdx !== undefined ? rawData[displacedOrigIdx] as any : undefined as any,
      isExternalDrag: false,
    };
  };

  // ── Finalize drag (called after snap animation completes) ──────────

  const finalizeDrag = () => {
    unfreezeScroll();
    sortable._internal.dragActiveRef.current = false;
    const sentAtRelease = reorderSentAtReleaseRef.current;
    reorderSentAtReleaseRef.current = false;

    if (boardContext?.boardInternal.transferState.current?.targetId) {
      boardContext.boardInternal.finalizeTransfer?.();
      return;
    }

    // Build final data BEFORE clearing refs
    const reorderEvent = getReorderEvent();

    if (reorderEvent) {
      const pending = pendingOrderRef.current;
      {
        // ── PERMANENT SHIFTS: blink-free for all contexts ──
        const finalShifts = computeShiftsForOrder(pending) ?? {};
        commitVisualOrder();

        // Clear JS-thread refs BEFORE the runOnUI block.
        draggedDisplayIndexRef.current = undefined;
        dragStartIndexRef.current = undefined;
        pendingOrderRef.current = [];

        hoverClearDeferredRef.current = true;
        shiftsJSRef.current = finalShifts;
        runOnUI((_shifts: Record<string, Position>) => {
          'worklet';
          instantClearSV.value = true;
          shiftsValidSV.value = true;
          shiftsRef.value = _shifts;
          draggedItem.value = -1;
          // Only while this drag is still 'releasing'. A newer drag's
          // onActivate resets the phase to 'idle' and owns these values.
          if (dragPhaseSV.value === 'releasing') {
            draggedIdSV.value = '';
            hoverPositionSV.value = { x: 0, y: 0 };
            runOnJS(setHoverContent)(null);
          }
          hoverReadySV.value = false;
          dragPhaseSV.value = 'idle';
        })(finalShifts);

        requestAnimationFrame(() => {
          if (!sentAtRelease) onReorder(reorderEvent);
          if (boardContext) {
            // Board keeps the delay: the hover covers the transfer transition.
            setTimeout(() => {
              sortable._internal.flushVisualOrder();
            }, 300);
          } else {
            // Request the flush synchronously; it is applied when the
            // parent's echoed data renders, never under an active drag.
            sortable._internal.flushVisualOrder();
          }
        });
      }
    } else {
      // No reorder — cancel drag: revert to committed shifts + make item visible.
      cancelDrag();
      resetDraggedItem();
    }
  };

  // Register finalizeDrag via the stable ref so SortableItem always
  // calls the latest version, even if it has a stale _internal reference
  // (e.g., after MATCH path skips FlatList re-render).
  useLayoutEffect(() => {
    const ref = sortable._internal.onItemSnapEndRef;
    ref.current = finalizeDrag;
    return () => {
      // Only clear our own registration: a newer render may already own it.
      if (ref.current === finalizeDrag) ref.current = undefined;
    };
  }, [sortable._internal, finalizeDrag]);

  // ── Auto-scroll ─────────────────────────────────────────────────────

  const doScroll = () => {
    const containerMeasurements = containerMeasurementsRef.current;
    const contentSize = contentSizeRef.current;
    if (!scrollRef.current || !containerMeasurements || !contentSize) return;

    let containerLength: number;
    let contentLength: number;
    let prevOffset: number;
    if (horizontal) {
      containerLength = containerMeasurements.width;
      contentLength = contentSize.x;
      prevOffset = scrollPositionJSRef.current.x;
    } else {
      containerLength = containerMeasurements.height;
      contentLength = contentSize.y;
      prevOffset = scrollPositionJSRef.current.y;
    }

    const jumpLength = containerLength * autoScrollJumpRatio;
    let offset: number | undefined;
    if (scrollStateRef.current === AutoScrollDirection.Forward) {
      const maxOffset = contentLength - containerLength;
      if (prevOffset < maxOffset) {
        offset = Math.min(prevOffset + jumpLength, maxOffset);
      }
    } else if (scrollStateRef.current === AutoScrollDirection.Back) {
      if (prevOffset > 0) {
        offset = Math.max(prevOffset - jumpLength, 0);
      }
    }

    if (offset !== undefined) {
      if (scrollRef.current.scrollToOffset) {
        // FlatList / FlashList / LegendList
        scrollRef.current.scrollToOffset({ offset });
      } else if (scrollRef.current.scrollTo) {
        // ScrollView
        scrollRef.current.scrollTo(
          horizontal ? { x: offset } : { y: offset },
        );
      }
      if (scrollRef.current.flashScrollIndicators) {
        scrollRef.current.flashScrollIndicators();
      }
    }
  };

  const startScroll = () => {
    startAutoScrollTimer(
      scrollTimerRef.current,
      doScroll,
      autoScrollIntervalLength,
      autoScrollInitialDelay
    );
  };

  const stopScroll = () => {
    stopAutoScrollTimer(scrollTimerRef.current);
  };

  /**
   * Insertion index (0 to itemCount) for a foreign drop at a content position,
   * or undefined when no measured row decides it. A virtualized list only
   * measures its mounted rows, and getSlotFromPosition then clamps to the
   * measured rows (lists) or keeps the slot (grids), which is right for an
   * own drag but not for an insert. Then only the measured row under the drop counts
   * (for a list, its gap to a measured next row too; before the first row and
   * after the last row count when those rows are measured).
   */
  const getExternalDropIndex = (pos: Position): number | undefined => {
    const grid = numColumns > 1;
    const isAfter = (meas: SortableItemMeasurement) =>
      horizontal || grid
        ? pos.x > meas.x + meas.width / 2
        : pos.y > meas.y + meas.height / 2;
    const measurements = Array.from({ length: itemCount }, (_, i) =>
      getMeasurementByOriginalIndex(i)
    );
    const main = (p: { x: number; y: number }) => (horizontal ? p.x : p.y);
    if (measurements.every((meas) => meas !== undefined)) {
      // Past the far edge of the last row: append. getSlotFromPosition keeps
      // the last row there, and a grid's isAfter only checks x.
      const farEdge = Math.max(
        ...measurements.map((m) => main(m) + (horizontal ? m.width : m.height))
      );
      if (main(pos) > farEdge) return itemCount;
      // A list indexes through the per-row loop below, which skips hidden
      // (zero-size) rows; only a grid uses the uniform slots.
      if (grid) {
        const slot = getSlotFromPosition(pos, itemCount);
        const meas = measurements[slot];
        return slot + (meas && isAfter(meas) ? 1 : 0);
      }
    }
    for (let i = 0; i < itemCount; i++) {
      const meas = measurements[i];
      if (!meas) continue;
      let hit: boolean;
      if (grid) {
        hit =
          pos.x >= meas.x && pos.x <= meas.x + meas.width &&
          pos.y >= meas.y && pos.y <= meas.y + meas.height;
      } else {
        const start = main(meas);
        const next = measurements[i + 1];
        const end =
          i === itemCount - 1
            ? Infinity
            : next
              ? main(next)
              : start + (horizontal ? meas.width : meas.height);
        hit = (i === 0 || main(pos) >= start) && main(pos) < end;
      }
      if (hit) return i + (isAfter(meas) ? 1 : 0);
    }
    return undefined;
  };
  // Stop auto-scrolling on unmount (a pending delay would otherwise start an
  // interval on an unmounted list). The timer object is never replaced.
  useEffect(() => {
    const timer = scrollTimerRef.current;
    return () => stopAutoScrollTimer(timer);
  }, []);

  // ── Undo the pending move ───────────────────────────────────────────

  /** Puts the dragged item back at its start slot and neighbours back at
   *  their committed shifts, so finalizeDrag commits nothing. */
  const restoreStartOrder = () => {
    if (dragStartIndexRef.current === undefined) return;
    initPendingOrder();
    draggedDisplayIndexRef.current = dragStartIndexRef.current;
    shiftsJSRef.current = committedShiftsRef.current;
    shiftsRef.value = committedShiftsRef.current;
    // Forget the last move, so the oscillation guard in onMonitorDragOver
    // does not block a move back in after re-entry.
    lastMoveReceiverRef.current = undefined;
    lastMoveDirectionRef.current = 0;
  };

  // ── Foreign-drag gap ────────────────────────────────────────────────

  /** Display slot of data index `index` (a splice point) in the committed order. */
  const getGapSlot = (index: number) => {
    const order = committedOrderRef.current.length > 0
      ? committedOrderRef.current
      : rawData.map((_, i) => i);
    // `index` is a data-array toIndex (splice point). Map it to the display
    // slot of that data index in `order` so the gap opens where
    // data.splice(toIndex, 0, item) will land when the parent has not echoed
    // onReorder (committedOrder !== identity). Append (toIndex === length)
    // has no entry in `order` → open at the end.
    const pos = order.indexOf(index);
    return { order, displayIndex: pos >= 0 ? pos : order.length };
  };

  /**
   * The row gap, from the first two adjacent rendered rows; if none (hidden
   * rows between every visible pair), from any two successive visible rows
   * by position.
   */
  const getRowGap = (): number => {
    for (let i = 0; i + 1 < itemCount; i++) {
      const a = getMeasurementByOriginalIndex(i);
      const b = getMeasurementByOriginalIndex(i + 1);
      if (a && b && a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0) {
        // Zero or overlapping first adjacent pair: fall through to successive
        // visible rows by position (same as the pre-extract inline logic).
        const g = horizontal ? b.x - a.x - a.width : b.y - a.y - a.height;
        if (g > 0) return g;
        break;
      }
    }
    const visible: SortableItemMeasurement[] = [];
    for (let i = 0; i < itemCount; i++) {
      const m = getMeasurementByOriginalIndex(i);
      if (m && m.width > 0 && m.height > 0) visible.push(m);
    }
    visible.sort((a, b) => (horizontal ? a.x - b.x : a.y - b.y));
    for (let i = 0; i + 1 < visible.length; i++) {
      const a = visible[i]!;
      const b = visible[i + 1]!;
      const g = horizontal ? b.x - a.x - a.width : b.y - a.y - a.height;
      if (g > 0) return g;
    }
    return 0;
  };

  /**
   * Open a gap at data-array `index` (`toIndex`) for a foreign drag, as 0.11
   * did: every display row from the matching slot on shifts by the dragged
   * view's size plus the row gap. Only rows are shifted, so unmeasured
   * (unrendered) rows don't matter. Lists only, not grids.
   */
  const openForeignGap = (index: number, size: number) => {
    const base = committedShiftsRef.current;
    const gap = foreignGapRef.current;
    if (gap && gap.index === index && gap.base === base && gap.data === rawData) return;
    foreignGapRef.current = { index, base, data: rawData };
    const { order, displayIndex } = getGapSlot(index);
    const rowGap = getRowGap();
    const delta = size + rowGap;
    const shifts = { ...base };
    for (let d = displayIndex; d < order.length; d++) {
      const origIdx = order[d]!;
      const item = rawData[origIdx];
      if (item === undefined) continue;
      const key = keyExtractor(item, origIdx);
      const held = base[key] ?? { x: 0, y: 0 };
      shifts[key] = horizontal
        ? { x: held.x + delta, y: held.y }
        : { x: held.x, y: held.y + delta };
    }
    instantClearSV.value = false;
    shiftsJSRef.current = shifts;
    shiftsRef.value = shifts;
  };

  /**
   * Root position where a foreign drop at data index `index` lands: the gap,
   * as in 0.11 (DraxList.js:298-313 snaps to the receiving row's unshifted
   * top-left, the slot the gap opened at). That is the committed position of
   * the first visible row at or after the gap slot, or, at the end, the
   * position after the last visible row before it. Undefined when no
   * measured row decides it.
   */
  const getForeignGapSnapTarget = (index: number): Position | undefined => {
    const container = containerMeasurementsRef.current;
    if (!container) return undefined;
    const { order, displayIndex } = getGapSlot(index);
    const base = committedShiftsRef.current;
    /** Committed (visual) rect of the row at display slot `d`, if measured. */
    const rowAt = (d: number) => {
      const origIdx = order[d]!;
      const item = rawData[origIdx];
      const meas = getMeasurementByOriginalIndex(origIdx);
      if (item === undefined || !meas) return undefined;
      const held = base[keyExtractor(item, origIdx)] ?? { x: 0, y: 0 };
      return { ...meas, x: meas.x + held.x, y: meas.y + held.y };
    };
    let pos: Position | undefined;
    for (let d = displayIndex; d < order.length && !pos; d++) {
      const row = rowAt(d);
      if (!row) break;
      if (row.width > 0 && row.height > 0) pos = { x: row.x, y: row.y };
    }
    for (let d = displayIndex - 1; d >= 0 && !pos; d--) {
      const row = rowAt(d);
      if (!row) break;
      if (row.width > 0 && row.height > 0) {
        const rowGap = getRowGap();
        pos = horizontal
          ? { x: row.x + row.width + rowGap, y: row.y }
          : { x: row.x, y: row.y + row.height + rowGap };
      }
    }
    if (!pos) return undefined;
    return {
      x: container.x + pos.x - scrollPositionJSRef.current.x,
      y: container.y + pos.y - scrollPositionJSRef.current.y,
    };
  };

  const closeForeignGap = () => {
    if (!foreignGapRef.current) return;
    foreignGapRef.current = undefined;
    instantClearSV.value = false;
    shiftsJSRef.current = committedShiftsRef.current;
    shiftsRef.value = committedShiftsRef.current;
  };

  // ── Internal drag end handler ───────────────────────────────────────

  const handleInternalDragEnd = (
    eventData:
      | DraxMonitorEventData
      | DraxMonitorEndEventData
      | DraxMonitorDragDropEventData,
    totalDragEnd: boolean
  ): DraxProtocolDragEndResponse => {
    scrollStateRef.current = AutoScrollDirection.None;
    stopScroll();
    unfreezeScroll();
    dropTargetVisibleSV.value = false;
    closeForeignGap();

    const cancelled = isWithCancelledFlag(eventData) && eventData.cancelled;

    // A cancelled drag (e.g. the app went to the background mid-drag) is not
    // a reorder: restore the start order so the item snaps back to its slot
    // and finalizeDrag commits nothing. Neighbours animate back to their
    // committed slots with the snap (instantClearSV is false once the drag
    // has moved); finalizeDrag clears the drag state once the snap ends.
    if (cancelled && totalDragEnd) restoreStartOrder();

    const { dragged, receiver } = eventData;
    const draggedPayload = isSortableItemPayload(dragged.payload)
      ? dragged.payload
      : undefined;
    const externalDrag = dragged.parentId !== id || !draggedPayload;

    const fromIndex = dragStartIndexRef.current ?? draggedPayload?.index ?? 0;
    const fromOriginalIndex = draggedPayload?.originalIndex ?? fromIndex;
    const fromItem = externalDrag ? undefined : rawData[fromOriginalIndex];

    const receiverPayload = isSortableItemPayload(receiver?.payload)
      ? receiver?.payload
      : undefined;
    const toPayload =
      receiver?.parentId === id ? receiverPayload : undefined;
    // Our own row dropped on a receiver outside the list while the list is
    // still a monitor (within the hit-test padding): not a reorder. Only the
    // list itself and its rows (parentId === id) count as inside, so a
    // receptive view nested inside a row (its parent is the row's DraxView)
    // counts as outside the list. A release over nothing within the padding
    // has no receiver and still reorders to the last hovered slot.
    const droppedOutside = totalDragEnd && !cancelled && !boardContext
      && dragged.parentId === id && !!receiver
      && receiver.id !== id && receiver.parentId !== id;
    if (droppedOutside) restoreStartOrder();

    // Opt-in: a foreign view (not a board column item) dropped inside the list.
    // toIndex comes from the drop position, not from drag-over state.
    let externalSnapTarget: Position | undefined;
    if (
      onExternalDrop &&
      totalDragEnd &&
      !cancelled &&
      externalDrag &&
      !boardContext?.boardInternal.columns.has(dragged.parentId ?? '')
    ) {
      // Drag end events measure monitorOffset from the hover's top-left. Index
      // at the hover centre, as drag-over and own reorder do, or at the finger
      // for a 'touch' list (scenario 11: the top-left gave i for a right-half
      // drop and skipped drops near the leading edge).
      const { monitorOffset, monitorOffsetRatio, dragAbsolutePosition } = eventData;
      const touch =
        draxViewProps?.collisionAlgorithm === 'touch'
          ? eventData.dragTouchPosition
          : undefined;
      const point = touch
        ? {
            x: monitorOffset.x + touch.x - dragAbsolutePosition.x,
            y: monitorOffset.y + touch.y - dragAbsolutePosition.y,
          }
        : {
            x: monitorOffset.x + (dragged.measurements?.width ?? 0) / 2,
            y: monitorOffset.y + (dragged.measurements?.height ?? 0) / 2,
          };
      const container = containerMeasurementsRef.current;
      const ratio = container
        ? { x: point.x / (container.width || 1), y: point.y / (container.height || 1) }
        : monitorOffsetRatio;
      if (ratio.x >= 0 && ratio.x <= 1 && ratio.y >= 0 && ratio.y <= 1) {
        const toIndex = getExternalDropIndex({
          x: point.x + scrollPositionJSRef.current.x,
          y: point.y + scrollPositionJSRef.current.y,
        });
        if (toIndex !== undefined) {
          onExternalDrop({ toIndex, payload: dragged.payload, dragged });
          // Over a row the gap was open: land in it, not on the row's centre.
          if (numColumns <= 1 && receiver?.parentId === id) {
            externalSnapTarget = getForeignGapSnapTarget(toIndex);
          }
        }
      }
    }

    if (totalDragEnd) {
      onDragEndCallback?.({
        index: fromIndex,
        item: fromItem as any,
        toIndex: draggedDisplayIndexRef.current,
        cancelled,
      });
    }

    // Reset drag position tracking
    if (draggedToIndex.current !== undefined) {
      if (!totalDragEnd && !externalDrag) {
        onDragPositionChangeCallback?.({
          index: fromIndex,
          item: fromItem as any,
          toIndex: undefined,
          previousIndex: draggedToIndex.current,
        });
      }
      draggedToIndex.current = undefined;
    }

    if (droppedOutside) return undefined;
    if (externalSnapTarget) return externalSnapTarget;

    // User hasn't moved — skip reorder, snap back to origin.
    // Don't clean up here — finalizeDrag handles it after snap completes.
    if (
      toPayload !== undefined &&
      computeFingerDisplacement(eventData) < FINGER_JITTER_THRESHOLD
    ) {
      // The data changed mid-drag (the drag's indices were cleared): the
      // dragged cell may now show another row, so snap back by the row's key.
      const dataChanged = !externalDrag && dragStartIndexRef.current === undefined;
      return dataChanged ? getDraggedRowSnapTarget(fromOriginalIndex) : undefined;
    }

    // Reorder happened — return snap target. Don't commit yet;
    // finalizeDrag commits after the snap animation completes so
    // the hover covers any FlatList re-render.
    if (totalDragEnd && draggedDisplayIndexRef.current !== undefined) {
      // Shifts stay active during snap animation — items remain at their
      // shifted positions. finalizeDrag will set permanent shifts after snap.
      // The dragged item's placeholder moves to its target slot, where the
      // hover lands; finalizeDrag writes the same shifts, so nothing jumps.
      const targetShifts = computeShiftsForOrder(pendingOrderRef.current);
      if (targetShifts) {
        shiftsJSRef.current = targetShifts;
        shiftsRef.value = targetShifts;
      }
      const snapbackTarget = getSnapbackTarget();
      // Report the reorder at release, as 0.11 did (boards still report at
      // snap end). Committing the order now makes the parent's echo match
      // it, so the echo waits for finalizeDrag instead of resetting the drag.
      const reorderEvent = boardContext ? undefined : getReorderEvent();
      if (reorderEvent) {
        commitVisualOrder();
        reorderSentAtReleaseRef.current = true;
        onReorder(reorderEvent);
      }
      return snapbackTarget;
    }

    // Dropped on a receiver outside this sortable list
    if (receiver && receiver.parentId !== id) {
      return undefined;
    }

    // External drag (item from another container) with no reorder — snap back
    // to original position. Without this, getMeasurementByOriginalIndex would
    // look up the wrong item in this container's data by the source index.
    if (externalDrag) {
      return undefined;
    }

    // No receiver — snap back to the dragged item's current position
    return getDraggedRowSnapTarget(fromOriginalIndex);
  };

  /** Absolute position of the dragged row, found by its key (cells may be
   *  keyed by index, so the dragged cell can show another row after a data
   *  change). */
  const getDraggedRowSnapTarget = (fromOriginalIndex: number) => {
    const containerMeasurements = containerMeasurementsRef.current;
    const fromMeas = draggedKeyRef.current !== undefined
      ? itemMeasurements.current.get(draggedKeyRef.current)
      : getMeasurementByOriginalIndex(fromOriginalIndex);
    if (fromMeas && containerMeasurements) {
      return {
        x: containerMeasurements.x + fromMeas.x - scrollPositionJSRef.current.x,
        y: containerMeasurements.y + fromMeas.y - scrollPositionJSRef.current.y,
      };
    }
    return undefined;
  };

  // ── Monitor callbacks ───────────────────────────────────────────────

  const onMonitorDragStart = (eventData: DraxMonitorEventData) => {
    draxViewProps?.onMonitorDragStart?.(eventData);
    jitterExceededRef.current = false;
    lastMoveReceiverRef.current = undefined;
    lastMoveDirectionRef.current = 0;
    // Clear any stale freeze from a previous drag that failed to unfreeze
    // (e.g., fast cross-container gesture where onMonitorDragExit was skipped).
    unfreezeScroll();
    freezeScroll();

    const { dragged } = eventData;
    draggedKeyRef.current = undefined;

    // No guard on draggedItem.value — Reanimated 4 doesn't reliably sync
    // SharedValue writes from runOnUI worklets, so the value may be stale.
    // onMonitorDragStart only fires at the start of a new gesture, so
    // setDraggedItem + initPendingOrder safely overwrite any stale state.

    if (
      dragged.parentId === id &&
      isSortableItemPayload(dragged.payload)
    ) {
      const { index, originalIndex } = dragged.payload;
      setDraggedItem(originalIndex);
      const startItem = rawData[originalIndex];
      if (startItem !== undefined) draggedKeyRef.current = keyExtractor(startItem, originalIndex);
      // Initialize pending order BEFORE setting display index.
      // initPendingOrder copies the committed visual order into pendingOrderRef.
      initPendingOrder();
      // Map FlatList index to committed visual order position.
      // With stableData, FlatList renders original data and permanent shifts
      // handle visual order. The dragged item at FlatList cell `index`
      // may be at a different visual position in the committed order.
      const committed = committedOrderRef.current;
      let displayIndex = index;
      if (committed.length > 0) {
        const pos = committed.indexOf(originalIndex);
        if (pos >= 0) displayIndex = pos;
      }
      draggedDisplayIndexRef.current = displayIndex;
      dragStartIndexRef.current = displayIndex;
      // Item visibility is controlled by hoverReadySV from DraxContext.
      onDragStartCallback?.({
        index: displayIndex,
        item: rawData[originalIndex] as any,
      });
    }
  };

  const updateAutoScroll = (eventData: DraxMonitorEventData) => {
    if (!autoScrollEnabled) {
      scrollStateRef.current = AutoScrollDirection.None;
      stopScroll();
      return;
    }
    // Test the edge band at the finger, as 0.11 did, not at the hover centre:
    // a row cut off at the edge, held by its visible part, must not scroll.
    const { monitorOffset, monitorOffsetRatio } = eventData;
    const shift = fingerFromCentre(eventData);
    const containerLength = horizontal
      ? containerMeasurementsRef.current?.width
      : containerMeasurementsRef.current?.height;
    const ratio =
      shift && containerLength
        ? ((horizontal ? monitorOffset.x + shift.x : monitorOffset.y + shift.y) /
          containerLength)
        : horizontal ? monitorOffsetRatio.x : monitorOffsetRatio.y;
    if (ratio > autoScrollBackThreshold && ratio < autoScrollForwardThreshold) {
      scrollStateRef.current = AutoScrollDirection.None;
      stopScroll();
    } else {
      if (ratio >= autoScrollForwardThreshold) {
        scrollStateRef.current = AutoScrollDirection.Forward;
      } else if (ratio <= autoScrollBackThreshold) {
        scrollStateRef.current = AutoScrollDirection.Back;
      }
      startScroll();
    }
  };

  const onMonitorDragOver = (eventData: DraxMonitorEventData) => {
    const { dragged, receiver, monitorOffset } = eventData;
    const draggedPayload = isSortableItemPayload(dragged.payload)
      ? dragged.payload
      : undefined;
    const externalDrag = dragged.parentId !== id || !draggedPayload;
    // A foreign drag (a DraxView, or an item from another list) auto-scrolls
    // this list as in 0.11 (DraxList.js:457-471), unless
    // autoScrollForeignDrags is false. It never reports position changes. An
    // item from another column of the same board is not foreign: it may
    // transfer here. Checked from the drag itself, not from the board's
    // transferState, which the board monitor may set later in the same
    // dispatch.
    const isBoardDrag =
      !!draggedPayload &&
      dragged.parentId !== undefined &&
      !!boardContext?.boardInternal.columns.has(dragged.parentId);
    const foreignDrag = externalDrag && !isBoardDrag;

    // Auto-scroll before the jitter gate: 0.11 did not wait for a 5px move.
    if (foreignDrag && !autoScrollForeignDrags) {
      scrollStateRef.current = AutoScrollDirection.None;
      stopScroll();
    } else {
      updateAutoScroll(eventData);
    }

    const displacement = computeFingerDisplacement(eventData);
    if (!jitterExceededRef.current) {
      if (displacement < FINGER_JITTER_THRESHOLD) {
        draxViewProps?.onMonitorDragOver?.(eventData);
        return;
      }
      jitterExceededRef.current = true;
      // Item visibility is now controlled by hoverReadySV from DraxContext —
      // SortableItem hides when hoverReadySV && draggedIdSV match.
      // No need for setDraggedKey here.
    }

    draxViewProps?.onMonitorDragOver?.(eventData);

    const fromIndex = dragStartIndexRef.current ?? draggedPayload?.index ?? 0;
    const fromItem = externalDrag
      ? undefined
      : rawData[draggedPayload?.originalIndex ?? fromIndex];

    if (typeof draggedItem.value !== 'number' || draggedItem.value < 0) {
      setDraggedItem(itemCount);
    }

    const contentPos = {
      x: monitorOffset.x + scrollPositionJSRef.current.x,
      y: monitorOffset.y + scrollPositionJSRef.current.y,
    };

    if (foreignDrag) {
      // A list that accepts foreign drops opens a gap where the drop would
      // land (the same index onExternalDrop gets). As in 0.11, only while one
      // of its rows is the receiver, so a row that refuses the drag
      // (receptive, dynamicReceptiveCallback) opens no gap. A 'touch' list
      // indexes at the finger, as its drop does, so the gap is where the
      // insert lands even for an off-centre grab. Drag-over events carry no
      // dragTouchPosition, so the finger comes from the grab offset.
      const finger =
        draxViewProps?.collisionAlgorithm === 'touch'
          ? fingerFromCentre(eventData)
          : undefined;
      const gapPos = finger
        ? { x: contentPos.x + finger.x, y: contentPos.y + finger.y }
        : contentPos;
      const toIndex =
        onExternalDrop && numColumns <= 1 && receiver?.parentId === id
          ? getExternalDropIndex(gapPos)
          : undefined;
      const size = dragged.measurements
        ? horizontal ? dragged.measurements.width : dragged.measurements.height
        : undefined;
      if (toIndex !== undefined && size !== undefined) {
        openForeignGap(toIndex, size);
      } else {
        closeForeignGap();
      }
      return;
    }

    // ── Position-based slot detection ──────────────────────────────────
    // Use the hover center's content position. Slot boundaries are based
    // on original layout positions (stable, never shift during drag).
    const targetSlot = getSlotFromPosition(contentPos);

    // Track drag position changes (log only on slot change to avoid per-frame noise)
    if (targetSlot !== draggedToIndex.current) {
      if (!externalDrag) {
        onDragPositionChangeCallback?.({
          toIndex: targetSlot,
          index: fromIndex,
          item: fromItem as any,
          previousIndex: draggedToIndex.current,
        });
      }
      draggedToIndex.current = targetSlot;

      // Update drop indicator
      if (renderDropIndicator) {
        const pending = pendingOrderRef.current;
        const slotOrigIdx = pending.length > targetSlot ? pending[targetSlot] : undefined;
        const toMeas = slotOrigIdx !== undefined
          ? getMeasurementByOriginalIndex(slotOrigIdx)
          : undefined;
        if (toMeas) {
          const currentDragIdx = draggedDisplayIndexRef.current ?? fromIndex;
          const isForward = currentDragIdx < targetSlot;
          if (horizontal) {
            dropTargetPositionSV.value = {
              x: isForward ? toMeas.x + toMeas.width : toMeas.x,
              y: toMeas.y,
            };
          } else {
            dropTargetPositionSV.value = {
              x: toMeas.x,
              y: isForward ? toMeas.y + toMeas.height : toMeas.y,
            };
          }
          dropTargetVisibleSV.value = true;
        }
      } else {
        dropTargetVisibleSV.value = false;
      }
    }

    // Reorder via position-based slot (not receiver-based).
    // Receiver detection uses the spatial index which stores FlatList layout
    // positions. With stableData, these become stale after the first reorder
    // because shifts move items visually but don't update the spatial index.
    const currentDragIdx = draggedDisplayIndexRef.current;
    if (currentDragIdx !== undefined && targetSlot !== currentDragIdx) {
      const direction = Math.sign(targetSlot - currentDragIdx);
      const sameTarget = lastMoveReceiverRef.current === targetSlot;
      const wouldReverse = sameTarget && direction !== 0
        && direction !== lastMoveDirectionRef.current;

      if (!wouldReverse) {
        if (direction !== 0) {
          lastMoveReceiverRef.current = targetSlot;
          lastMoveDirectionRef.current = direction;
        }
        moveDraggedItem(targetSlot);
      }
    }
  };

  const onMonitorDragExit = (eventData: DraxMonitorEventData) => {
    stopScroll();
    handleInternalDragEnd(eventData, false);
    // Our own item left the list: undo its pending move, so a drop outside
    // (or over nothing) does not reorder. Re-entering recomputes the slot on
    // the next drag-over. Board columns transfer items through exit.
    if (eventData.dragged.parentId === id && !boardContext) restoreStartOrder();
    draxViewProps?.onMonitorDragExit?.(eventData);
  };

  const onMonitorDragEnd = (eventData: DraxMonitorEndEventData) => {
    if (boardContext?.boardInternal.transferState.current?.targetId) {
      // A transfer skips handleInternalDragEnd: stop the target column's
      // auto-scroll here, or it scrolls on after release (#337 A3).
      scrollStateRef.current = AutoScrollDirection.None;
      stopScroll();
      unfreezeScroll();
      draxViewProps?.onMonitorDragEnd?.(eventData);
      return undefined;
    }
    const defaultSnapbackTarget = handleInternalDragEnd(eventData, true);
    const providedSnapTarget =
      draxViewProps?.onMonitorDragEnd?.(eventData);

    return providedSnapTarget ?? defaultSnapbackTarget;
  };

  const onMonitorDragDrop = (eventData: DraxMonitorDragDropEventData) => {
    if (boardContext?.boardInternal.transferState.current?.targetId) {
      // A transfer skips handleInternalDragEnd: stop the target column's
      // auto-scroll here, or it scrolls on after release (#337 A3).
      scrollStateRef.current = AutoScrollDirection.None;
      stopScroll();
      unfreezeScroll();
      draxViewProps?.onMonitorDragDrop?.(eventData);
      return undefined;
    }
    const defaultSnapbackTarget = handleInternalDragEnd(eventData, true);
    const providedSnapTarget =
      draxViewProps?.onMonitorDragDrop?.(eventData);

    return providedSnapTarget ?? defaultSnapbackTarget;
  };

  // A touch that may become a drag holds the flush (see flushIfReady),
  // until the last touch that began in this list ends. Tracked by
  // identifier: nativeEvent.touches counts every touch on the screen.
  const listTouchesRef = useRef(new Set<number>());
  const onTouchStart = (event: GestureResponderEvent) => {
    draxViewProps?.onTouchStart?.(event);
    // The only touch on screen: a new sequence, so no earlier touch is still
    // down. Drops an identifier whose end never reached the list (a responder
    // steal can eat it), which would otherwise hold the flush forever.
    const { touches, changedTouches } = event.nativeEvent;
    if (touches.length <= changedTouches.length) listTouchesRef.current.clear();
    for (const t of changedTouches) listTouchesRef.current.add(t.identifier);
    sortable._internal.setPressActive(true);
  };
  const endTouches = (event: GestureResponderEvent) => {
    for (const t of event.nativeEvent.changedTouches) listTouchesRef.current.delete(t.identifier);
    if (listTouchesRef.current.size === 0) sortable._internal.setPressActive(false);
  };
  const onTouchEnd = (event: GestureResponderEvent) => {
    draxViewProps?.onTouchEnd?.(event);
    endTouches(event);
  };
  const onTouchCancel = (event: GestureResponderEvent) => {
    draxViewProps?.onTouchCancel?.(event);
    endTouches(event);
  };

  const handleMeasure = (event: any) => {
    draxViewProps?.onMeasure?.(event);
    containerMeasurementsRef.current = event;
  };

  return (
    <DraxView
      {...draxViewProps}
      style={[draxViewProps?.style, style]}
      id={id}
      isParent
      scrollPosition={scrollPosition}
      monitoring
      onMeasure={handleMeasure}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
      onMonitorDragStart={onMonitorDragStart}
      onMonitorDragOver={onMonitorDragOver}
      onMonitorDragExit={onMonitorDragExit}
      onMonitorDragEnd={onMonitorDragEnd}
      onMonitorDragDrop={onMonitorDragDrop}
    >
      {children}
      {renderDropIndicator && (
        <DropIndicatorOverlay
          dropTargetPositionSV={dropTargetPositionSV}
          dropTargetVisibleSV={dropTargetVisibleSV}
          horizontal={horizontal}
          renderDropIndicator={renderDropIndicator}
        />
      )}
    </DraxView>
  );
};

/** Extracted so useAnimatedStyle is always called when the component mounts. */
const DropIndicatorOverlay = ({
  dropTargetPositionSV,
  dropTargetVisibleSV,
  horizontal,
  renderDropIndicator,
}: {
  dropTargetPositionSV: SharedValue<Position>;
  dropTargetVisibleSV: SharedValue<boolean>;
  horizontal: boolean;
  renderDropIndicator: (props: DropIndicatorProps) => ReactNode;
}) => {
  const indicatorStyle = useAnimatedStyle(() => {
    const pos = dropTargetPositionSV.value;
    const visible = dropTargetVisibleSV.value;
    return {
      opacity: visible ? 1 : 0,
      transform: [
        { translateX: withTiming(pos.x, { duration: ITEM_SHIFT_ANIMATION_DURATION }) },
        { translateY: withTiming(pos.y, { duration: ITEM_SHIFT_ANIMATION_DURATION }) },
      ] as const,
    };
  });

  return (
    <Reanimated.View
      style={[dropIndicatorStyles.container, indicatorStyle]}
      pointerEvents="none"
    >
      {renderDropIndicator({ visible: true, horizontal })}
    </Reanimated.View>
  );
};

const dropIndicatorStyles = StyleSheet.create({
  container: {
    position: 'absolute',
    top: 0,
    left: 0,
  },
});
