import type { ReactNode } from 'react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ViewStyle } from 'react-native';
import { Platform } from 'react-native';
import type { SharedValue } from 'react-native-reanimated';
import { useDerivedValue, useSharedValue } from 'react-native-reanimated';
import { runOnUI } from 'react-native-worklets';
import Reanimated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

import { DraxView } from './DraxView';
import { useDraxContext } from './hooks/useDraxContext';
import { computeResetStyle } from './hooks/useViewStyles';
import { computeAbsolutePositionWorklet } from './math';
import type { SortableItemContextValue } from './SortableItemContext';
import { SortableItemContext } from './SortableItemContext';
import type { ResolvedAnimationConfig } from './params';
import { resolveAnimationConfig } from './params';
import type {
  DraxGestureBeginEvent,
  DraxViewMeasurementHandler,
  DraxViewProps,
  Position,
  SortableItemMeasurement,
  SortableListHandle,
} from './types';

const DEFAULT_DRAGGED_ITEM_STYLE: ViewStyle = { opacity: 0 };

interface WebPointerEvent {
  pointerId: number;
  pointerType: string;
}
interface WebWindow {
  addEventListener: (type: string, listener: (event: WebPointerEvent) => void, capture: boolean) => void;
  removeEventListener: (type: string, listener: (event: WebPointerEvent) => void, capture: boolean) => void;
}

// Web: every pointer down now, from capture-phase window listeners installed
// on the first web SortableItem render (before any press). Gesture Handler's
// begin carries no pointerId and reaches JS later, so a mouse press finds its
// pointer here: the last non-touch pointer that went down.
const downPointers = new Set<number>();
let lastNonTouchPointer: number | undefined;
let trackedAdd: WebWindow['addEventListener'] | undefined;
const trackWebPointers = () => {
  const win = (globalThis as { window?: WebWindow }).window;
  if (!win?.addEventListener || trackedAdd === win.addEventListener) return;
  trackedAdd = win.addEventListener;
  win.addEventListener('pointerdown', (event) => {
    downPointers.add(event.pointerId);
    if (event.pointerType !== 'touch') lastNonTouchPointer = event.pointerId;
  }, true);
  const released = (event: WebPointerEvent) => { downPointers.delete(event.pointerId); };
  win.addEventListener('pointerup', released, true);
  win.addEventListener('pointercancel', released, true);
};

/** Web: ends a mouse press when the pointer that began it goes up, or now if it already did. */
const onWebPointerEnd = (onEnd: () => void) => {
  const win = (globalThis as { window?: WebWindow }).window;
  const id = lastNonTouchPointer;
  if (!win || id === undefined || !downPointers.has(id)) {
    onEnd();
    return;
  }
  const end = (event: WebPointerEvent) => {
    if (event.pointerId !== id) return;
    win.removeEventListener('pointerup', end, true);
    win.removeEventListener('pointercancel', end, true);
    onEnd();
  };
  win.addEventListener('pointerup', end, true);
  win.addEventListener('pointercancel', end, true);
};

/**
 * Isolated hook for SortableItem animated style.
 * Kept separate so the worklet closure only contains SharedValues —
 * never React refs from the component scope.
 */
function useSortableItemStyle(
  hoverReadySV: SharedValue<boolean>,
  draggedIdSV: SharedValue<string>,
  viewIdSV: SharedValue<string>,
  shiftsValidSV: SharedValue<boolean>,
  shiftsRef: SharedValue<Record<string, Position>>,
  instantClearSV: SharedValue<boolean>,
  itemKey: string | undefined,
  animConfig: ResolvedAnimationConfig,
  reducedMotion: boolean,
  inactiveItemStyle?: ViewStyle,
  draggedItemStyle: ViewStyle = DEFAULT_DRAGGED_ITEM_STYLE,
) {
  // Reanimated never unsets a key that leaves the animated style, so every
  // key of the item styles gets an explicit neutral value when not applied.
  const resetStyle = useMemo(
    () => computeResetStyle(null, inactiveItemStyle ?? null, draggedItemStyle),
    [inactiveItemStyle, draggedItemStyle],
  );
  return useAnimatedStyle(() => {
    // Guard: viewIdSV starts as '' before DraxView registers. Without the
    // non-empty check, a newly mounted item would match a cleared draggedIdSV ('')
    // and be hidden (opacity 0) until hoverReadySV clears — visible in cross-container transfers.
    const isDragged = hoverReadySV.value && viewIdSV.value !== '' && draggedIdSV.value === viewIdSV.value;
    const dragActive = draggedIdSV.value !== '';
    const valid = shiftsValidSV.value;
    const shifts = shiftsRef.value;
    const shift = valid && itemKey ? shifts[itemKey] : undefined;
    const instant = instantClearSV.value;
    // When shifts are invalidated (data committing), snap to 0 instantly — no animation.
    // When reduced motion is on, skip all animations.
    const skipAnimation = instant || !valid || reducedMotion;

    const toX = shift?.x ?? 0;
    const toY = shift?.y ?? 0;

    let translateX: number;
    let translateY: number;

    if (skipAnimation) {
      translateX = toX;
      translateY = toY;
    } else if (animConfig.useSpring) {
      const springConfig = {
        damping: animConfig.springDamping,
        stiffness: animConfig.springStiffness,
        mass: animConfig.springMass,
      };
      translateX = withSpring(toX, springConfig);
      translateY = withSpring(toY, springConfig);
    } else {
      const timingConfig = { duration: animConfig.shiftDuration, easing: Easing.linear };
      translateX = withTiming(toX, timingConfig);
      translateY = withTiming(toY, timingConfig);
    }

    // Apply inactive style to non-dragged items while a drag is active
    const isInactive = dragActive && !isDragged;
    const activeStyle = isDragged ? draggedItemStyle : isInactive ? inactiveItemStyle : undefined;
    // User transforms apply after the shift translate.
    const userTransform = Array.isArray(activeStyle?.transform) ? activeStyle.transform : [];

    return {
      opacity: 1,
      ...resetStyle,
      ...activeStyle,
      transform: [{ translateX }, { translateY }, ...userTransform],
    };
  });
}

export interface SortableItemProps extends DraxViewProps {
  sortable: SortableListHandle<any>;
  index: number;
  /** When true, this item cannot be dragged and stays in its position.
   *  Other items will skip over it during reorder. */
  fixed?: boolean;
  children: ReactNode;
}

const SortableItemInner = ({
  sortable,
  index,
  fixed = false,
  children,
  ...draxViewProps
}: SortableItemProps) => {
  const {
    horizontal,
    lockToMainAxis,
    longPressDelay,
    animationConfig,
    inactiveItemStyle,
    draggedItemStyle,
    itemEntering,
    itemExiting,
    shiftsRef,
    shiftsJSRef,
    instantClearSV,
    shiftsValidSV,
    itemMeasurements,
    layoutPositionedRef,
    keyExtractor,
    rawData,
    originalIndexes,
    scrollPositionJSRef,
    onItemSnapEndRef,
    dragActiveRef,
    setPressActive,
    fixedKeys,
    dragStartIndexRef,
    onItemTouchStart,
    undoneDrawnRef,
  } = sortable._internal;

  // Get hoverReadySV and draggedIdSV from DraxContext (provider-level SharedValues)
  const { hoverReadySV, draggedIdSV, spatialIndexSV, scrollOffsetsSV, grabOffsetSV, hoverPositionSV } = useDraxContext();

  const originalIndex = originalIndexes[index] ?? index;
  const item = rawData[originalIndex];
  const itemKey = item !== undefined ? keyExtractor(item, index) : undefined;

  // Register/unregister fixed items so reorder logic can skip them.
  useEffect(() => {
    if (!itemKey) return;
    if (fixed) {
      fixedKeys.current.add(itemKey);
    } else {
      fixedKeys.current.delete(itemKey);
    }
    return () => { fixedKeys.current.delete(itemKey); };
  }, [fixed, itemKey, fixedKeys]);

  // Store this DraxView's registered ID in a SharedValue so useAnimatedStyle
  // can compare it with draggedIdSV on the UI thread.
  const viewIdSV = useSharedValue('');
  const viewIdRef = useRef('');

  // A touch hit-tested on a frame that showed this cell where its item is not
  // (see onItemTouchStart) must not drag it: not draggable until the list's
  // last touch ends.
  const [pressBlocked, setPressBlocked] = useState(false);

  // Where this cell was drawn on the frame Gesture Handler hit-tested (the
  // finger minus its offset in the view), its layout rect and its measurement
  // origin (root-relative), read only when a touch follows a flush
  // (onItemTouchStart). On web too: the flush's DOM commit and its shift
  // clear land in later tasks, and a touch in between is hit-tested on the
  // old DOM or on the new rows at their old shifts. A mouse press sends no
  // RN touch events (the container's setPressActive): its pointer's release
  // ends the press (#388).
  const gestureBeginRef = useRef<((event: DraxGestureBeginEvent) => void) | undefined>(undefined);
  // The registry keeps the first onDragStart until the draggable flags change.
  const indexRef = useRef(index);
  useLayoutEffect(() => {
    if (Platform.OS === 'web') trackWebPointers();
    indexRef.current = index;
    gestureBeginRef.current = (event: DraxGestureBeginEvent) => {
      const block = onItemTouchStart?.(index, () => {
        const entries = spatialIndexSV.value;
        const entryIndex = entries.findIndex((e) => e.id === viewIdRef.current);
        const entry = entries[entryIndex];
        if (!entry) return undefined;
        const pos = computeAbsolutePositionWorklet(entryIndex, entries, scrollOffsetsSV.value);
        return {
          drawn: { x: event.finger.x - event.grabOffset.x, y: event.finger.y - event.grabOffset.y },
          layout: { x: pos.x, y: pos.y, width: entry.width, height: entry.height },
          origin: { x: pos.x - entry.x, y: pos.y - entry.y },
        };
      }, () => setPressBlocked(false));
      if (block) setPressBlocked(true);
      // After onItemTouchStart, which marks the press active.
      if (Platform.OS === 'web' && !event.touch) onWebPointerEnd(() => setPressActive(false));
    };
  });
  // Stable identity: it is in the gesture worklets' closure, and a changed
  // closure makes Reanimated re-register the gesture's event handler on the
  // UI thread. The flush re-renders every row, and a touch's begin that
  // reached the UI thread between the unregister and the register was
  // dropped, so the flush stayed under the press (#378, Android).
  const onGestureBegin = useCallback(
    (event: DraxGestureBeginEvent) => gestureBeginRef.current?.(event),
    []
  );

  /** A follow-up measure is pending (see onMeasure). */
  const remeasureRef = useRef(false);
  const measureFnRef = useRef<
    ((handler?: DraxViewMeasurementHandler) => void) | null
  >(null);

  // Resolve animation config and check reduced motion preference
  const resolvedAnimConfig = useMemo(() => resolveAnimationConfig(animationConfig), [animationConfig]);
  const reducedMotion = useReducedMotion();

  // Delegated to isolated hook so worklet closure has no refs from this scope.
  const itemStyle = useSortableItemStyle(
    hoverReadySV, draggedIdSV, viewIdSV,
    shiftsValidSV, shiftsRef, instantClearSV, itemKey,
    resolvedAnimConfig, reducedMotion, inactiveItemStyle, draggedItemStyle,
  );

  // Derive isActive SharedValue for useItemContext consumers
  const isActive = useDerivedValue(() => {
    return viewIdSV.value !== '' && draggedIdSV.value === viewIdSV.value;
  });

  // Build context value for useItemContext
  const itemContextValue = useMemo<SortableItemContextValue | null>(() => {
    if (!itemKey) return null;
    return {
      itemKey,
      index,
      isActive,
      activeItemId: draggedIdSV,
    };
  }, [itemKey, index, isActive, draggedIdSV]);

  // Auto-generate accessibility props (can be overridden via draxViewProps)
  const totalItems = rawData.length;
  const defaultA11yLabel = `Item ${index + 1} of ${totalItems}`;
  const defaultA11yHint = 'Long press to drag and reorder';

  const mergedPayload = useMemo(() => ({
    ...(typeof draxViewProps.payload === 'object' && draxViewProps.payload !== null
      ? draxViewProps.payload : {}),
    index, originalIndex, item,
  }), [draxViewProps.payload, index, originalIndex, item]);

  return (
    <SortableItemContext value={itemContextValue}>
    <Reanimated.View style={itemStyle} entering={itemEntering} exiting={itemExiting}>
      <DraxView
        longPressDelay={longPressDelay}
        lockDragXPosition={lockToMainAxis && !horizontal}
        lockDragYPosition={lockToMainAxis && horizontal}
        scrollHorizontal={horizontal || undefined}
        draggable={!fixed && !pressBlocked}
        accessibilityLabel={defaultA11yLabel}
        accessibilityHint={defaultA11yHint}
        accessibilityRole="adjustable"
        {...draxViewProps}
        payload={mergedPayload}
        registration={(reg) => {
          measureFnRef.current = reg?.measure ?? null;
          // Capture the DraxView's registered ID so useAnimatedStyle can match
          // it against draggedIdSV for visibility control.
          viewIdSV.value = reg?.id ?? '';
          viewIdRef.current = reg?.id ?? '';
        }}
        onGestureBegin={onGestureBegin}
        onDragStart={(event) => {
          // Sync in handleDragStart, after the previous drag's finalize:
          // the list is busy before this drag's first monitor update.
          dragActiveRef.current = true;
          // A press that undid the flush grabs the cell where the begin saw it
          // (see onItemTouchStart): the finger at activation minus that
          // position, which also covers the finger's move during the hold.
          // A no-op when activation measured the cell where it is drawn.
          const undone = undoneDrawnRef.current;
          undoneDrawnRef.current = undefined;
          if (undone?.index === indexRef.current) {
            runOnUI((grab: Position) => {
              'worklet';
              const was = grabOffsetSV.value;
              const hover = hoverPositionSV.value;
              grabOffsetSV.value = grab;
              hoverPositionSV.value = { x: hover.x + was.x - grab.x, y: hover.y + was.y - grab.y };
            })({
              x: event.dragAbsolutePosition.x - undone.drawn.x,
              y: event.dragAbsolutePosition.y - undone.drawn.y,
            });
          }
          draxViewProps.onDragStart?.(event);
        }}
        onDragEnd={(event) => {
          draxViewProps.onDragEnd?.(event);
        }}
        onDragDrop={(event) => {
          draxViewProps.onDragDrop?.(event);
        }}
        onSnapEnd={(snapData) => {
          onItemSnapEndRef.current?.();
          draxViewProps.onSnapEnd?.(snapData);
        }}
        onMeasure={(rawMeasurements) => {
          draxViewProps.onMeasure?.(rawMeasurements);
          // DraxView takes the visual position (measure()) of a view whose
          // layout is 0 on an axis, for LegendList (rows at main-axis layout 0,
          // placed by transform). In a list that places rows by layout (a row
          // measured untransformed at a non-zero main-axis position), that is
          // only the first row, and measure() includes whatever shift is on
          // screen: right after a flush, an index-keyed cell still shows the
          // previous row's shift (#347 review). Use the layout position.
          let measurements = rawMeasurements;
          if (Platform.OS !== 'web' && measurements) {
            if (!measurements._transformDetected) {
              if (Math.abs(horizontal ? measurements.x : measurements.y) > 1) {
                layoutPositionedRef.current = true;
              }
            } else if (layoutPositionedRef.current) {
              const { _layoutX: layoutX, _layoutY: layoutY } = measurements;
              if (layoutX !== undefined && layoutY !== undefined) {
                measurements = { ...measurements, x: layoutX, y: layoutY, _transformDetected: 0 };
              }
            }
          }
          // A measurement that includes transforms (measure() when
          // transform-detected) includes the row's shift as
          // rendered, which can lag shiftsJSRef: mid-animation, or just after
          // a drop clears the shifts. Slot boundaries are fixed for a drag, so
          // keep the row's measurement while its list drags; otherwise
          // measure once more after the cleared shift has rendered.
          // Web is never transformed: react-native-web's measureLayout sums
          // offsetTop/offsetLeft, which leave out CSS transforms.
          const transformed = !!measurements?._transformDetected;
          const keep = transformed && dragStartIndexRef.current !== undefined
            && !!itemKey && itemMeasurements.current.has(itemKey);
          if (transformed && !keep) {
            if (remeasureRef.current) {
              remeasureRef.current = false;
            } else {
              remeasureRef.current = true;
              requestAnimationFrame(() => requestAnimationFrame(() => measureFnRef.current?.()));
            }
          }
          if (itemKey && measurements && !keep) {
            // Subtract Drax shift transforms when they're included in the
            // measurement. measureLayout ignores transforms (native and web),
            // UNLESS DraxView auto-detected transform-based positioning
            // (LegendList) and switched to measure() — flagged via
            // _transformDetected.
            let adjX = measurements.x;
            let adjY = measurements.y;
            if (transformed) {
              const currentShift = shiftsJSRef.current[itemKey];
              if (currentShift) {
                adjX -= currentShift.x;
                adjY -= currentShift.y;
              }
            }
            const entry: SortableItemMeasurement = {
              x: adjX,
              y: adjY,
              width: measurements.width,
              height: measurements.height,
              key: itemKey,
              index,
              scrollAtMeasure: { ...scrollPositionJSRef.current },
            };
            itemMeasurements.current.set(itemKey, entry);
          }
        }}
      >
        {children}
      </DraxView>
    </Reanimated.View>
    </SortableItemContext>
  );
};

export const SortableItem = memo(SortableItemInner) as typeof SortableItemInner;
