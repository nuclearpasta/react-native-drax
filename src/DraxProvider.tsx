import type { ComponentRef, ReactNode, RefObject } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { useAnimatedRef, useSharedValue } from 'react-native-reanimated';

import { DebugOverlay } from './DebugOverlay';
import type { DraxInternalContextValue } from './DraxContext';
import { DraxContext } from './DraxContext';
import type { FlattenedHoverStyles } from './HoverLayer';
import { HoverLayer } from './HoverLayer';
import { useCallbackDispatch } from './hooks/useCallbackDispatch';
import { useSpatialIndex } from './hooks/useSpatialIndex';
import type {
  DragPhase,
  DraxProviderProps,
  Position,
} from './types';
import { setWebTouchScrollBlocked } from './webTouchScroll';

export const DraxProvider = ({
  style = styles.provider,
  debug = false,
  onDragStart: onProviderDragStart,
  onDrag: onProviderDrag,
  onDragEnd: onProviderDragEnd,
  children,
}: DraxProviderProps): ReactNode => {
  // ── Split SharedValues (by update frequency) ───────────────────────
  // Changes ~2x per drag. Read by all DraxView useAnimatedStyle.
  const draggedIdSV = useSharedValue<string>('');
  // Changes ~3-5x per drag. Read by all DraxView useAnimatedStyle.
  const receiverIdSV = useSharedValue<string>('');
  // Changes ~3x per drag. Read by all DraxView useAnimatedStyle.
  const dragPhaseSV = useSharedValue<DragPhase>('idle');
  // Changes every frame during drag. Read ONLY by HoverLayer (1 component).
  const hoverPositionSV = useSharedValue<Position>({ x: 0, y: 0 });
  // Changes every frame during drag. Used by gesture worklet for hit-testing.
  // NOT read by any useAnimatedStyle.
  const dragAbsolutePositionSV = useSharedValue<Position>({ x: 0, y: 0 });
  // ID of the most recently rejected receiver. Read by gesture worklet to skip
  // re-detecting the same rejected receiver. Cleared when drag leaves its bounds.
  const rejectedReceiverIdSV = useSharedValue<string>('');
  // Set once per drag start.
  const grabOffsetSV = useSharedValue<Position>({ x: 0, y: 0 });
  const startPositionSV = useSharedValue<Position>({ x: 0, y: 0 });
  // Screen offset of the root view (measured on layout).
  const rootOffsetSV = useSharedValue<Position>({ x: 0, y: 0 });
  // True after hover content is committed to DOM. False after snap completes.
  const hoverReadySV = useSharedValue(false);
  // Set by SortableContainer.finalizeDrag to defer hover clearing to useLayoutEffect.
  const hoverClearDeferredRef = useRef(false);
  // Animated dimensions for hover content during cross-container transfer.
  // x = width, y = height. {0,0} = no constraint (natural size).
  const hoverDimsSV = useSharedValue<Position>({ x: 0, y: 0 });
  // Receiver-hop dedupe + backpressure (see useDragGesture onUpdate).
  const needsUpdatesSV = useSharedValue(true);
  const jsPendingSV = useSharedValue(false);
  const lastMonitorKeySV = useSharedValue('');
  const skippedSV = useSharedValue(false);

  // ── Dropped items tracking ─────────────────────────────────────────
  const droppedItemsRef = useRef<Map<string, Set<string>>>(new Map());

  // ── Spatial index + registry ───────────────────────────────────────
  // Ends a drag whose dragged view unregisters (set below, after dispatch).
  const onBeforeUnregisterRef = useRef<(id: string) => void>(() => {});
  const {
    spatialIndexSV,
    scrollOffsetsSV,
    registerView,
    unregisterView,
    updateMeasurements,
    updateScrollOffset,
    updateViewProps,
    getViewEntry,
  } = useSpatialIndex(onBeforeUnregisterRef);

  // ── Hover content (ref-based to avoid provider re-renders) ─────────
  // Store content in a ref so changing it doesn't re-render the entire tree.
  // Only HoverLayer re-renders via the version counter.
  const hoverContentRef: RefObject<ReactNode> = useRef<ReactNode>(null);
  const hoverStylesRef: RefObject<FlattenedHoverStyles | null> = useRef<FlattenedHoverStyles | null>(null);
  const [hoverVersion, setHoverVersion] = useState(0);
  const setHoverContent = useCallback((content: ReactNode | null) => {
    hoverContentRef.current = content;
    if (content === null) {
      hoverStylesRef.current = null;
    }
    setHoverVersion((v) => v + 1);
  }, []);

  // ── Callback dispatch ──────────────────────────────────────────────
  const dispatch = useCallbackDispatch({
    getViewEntry,
    spatialIndexSV,
    scrollOffsetsSV,
    draggedIdSV,
    receiverIdSV,
    rejectedReceiverIdSV,
    dragPhaseSV,
    hoverPositionSV,
    grabOffsetSV,
    startPositionSV,
    needsUpdatesSV,
    setHoverContent,
    hoverReadySV,
    hoverClearDeferredRef,
    hoverStylesRef,
    onProviderDragStart,
    onProviderDrag,
    onProviderDragEnd,
    droppedItemsRef,
  });
  const dispatchRef = useRef(dispatch);
  dispatchRef.current = dispatch;
  onBeforeUnregisterRef.current = dispatch.handleViewUnregister;
  // Stable identities: every view's gesture worklets close over these, and a
  // changed closure re-registers the gesture on the UI thread. A touch's
  // begin in between is lost, so a re-press right after a drop could skip
  // the post-drop flush checks (#393; #378 for onGestureBegin).
  const handleDragStart = useCallback<DraxInternalContextValue['handleDragStart']>(
    (...args) => dispatchRef.current.handleDragStart(...args), []);
  const handleReceiverChange = useCallback<DraxInternalContextValue['handleReceiverChange']>(
    (...args) => dispatchRef.current.handleReceiverChange(...args), []);
  const handleDragEnd = useCallback<DraxInternalContextValue['handleDragEnd']>(
    (...args) => dispatchRef.current.handleDragEnd(...args), []);
  // A drag in flight at unmount never reaches handleDragEnd. draggedIdSV is
  // this provider's scroll-block owner (see useCallbackDispatch).
  useEffect(() => () => setWebTouchScrollBlocked(draggedIdSV, false), [draggedIdSV]);

  // ── Root view ref ──────────────────────────────────────────────────
  const rootViewRef = useAnimatedRef<ComponentRef<typeof View>>();

  // Measure root view's screen position on layout
  const handleRootLayout = useCallback(() => {
    const view = rootViewRef.current;
    if (view) {
      (view as unknown as { measure: (cb: (...args: number[]) => void) => void })
        .measure((_x, _y, _w, _h, pageX, pageY) => {
          rootOffsetSV.value = { x: pageX, y: pageY };
        });
    }
  }, [rootOffsetSV, rootViewRef]);

  // ── Stable context value ───────────────────────────────────────────
  const contextValue = useMemo<DraxInternalContextValue>(
    () => ({
      // SharedValues
      draggedIdSV,
      receiverIdSV,
      dragPhaseSV,
      hoverPositionSV,
      dragAbsolutePositionSV,
      rejectedReceiverIdSV,
      spatialIndexSV,
      scrollOffsetsSV,
      grabOffsetSV,
      startPositionSV,
      rootOffsetSV,
      hoverReadySV,
      hoverClearDeferredRef,
      hoverDimsSV,
      needsUpdatesSV,
      jsPendingSV,
      lastMonitorKeySV,
      skippedSV,

      // Registry methods
      registerView,
      unregisterView,
      updateMeasurements,
      updateScrollOffset,
      updateViewProps,
      getViewEntry,

      // Callback dispatch
      handleDragStart,
      handleReceiverChange,
      handleDragEnd,

      // Hover content
      setHoverContent,

      // Dropped items
      droppedItemsRef,

      // Refs
      rootViewRef,
    }),
    [
      draggedIdSV,
      receiverIdSV,
      dragPhaseSV,
      hoverPositionSV,
      dragAbsolutePositionSV,
      rejectedReceiverIdSV,
      spatialIndexSV,
      scrollOffsetsSV,
      grabOffsetSV,
      startPositionSV,
      rootOffsetSV,
      hoverReadySV,
      hoverClearDeferredRef,
      hoverDimsSV,
      needsUpdatesSV,
      jsPendingSV,
      lastMonitorKeySV,
      skippedSV,
      registerView,
      unregisterView,
      updateMeasurements,
      updateScrollOffset,
      updateViewProps,
      getViewEntry,
      handleDragStart,
      handleReceiverChange,
      handleDragEnd,
      setHoverContent,
      droppedItemsRef,
      rootViewRef,
    ]
  );

  return (
    <DraxContext value={contextValue}>
      <View style={style} ref={rootViewRef} onLayout={handleRootLayout} collapsable={false}>
        {children}
        {debug && (
          <DebugOverlay
            spatialIndexSV={spatialIndexSV}
            scrollOffsetsSV={scrollOffsetsSV}
          />
        )}
        <HoverLayer
          hoverContentRef={hoverContentRef}
          hoverVersion={hoverVersion}
          hoverPositionSV={hoverPositionSV}
          dragPhaseSV={dragPhaseSV}
          receiverIdSV={receiverIdSV}
          hoverReadySV={hoverReadySV}
          hoverDimsSV={hoverDimsSV}
          hoverStylesRef={hoverStylesRef}
        />
      </View>
    </DraxContext>
  );
};

const styles = StyleSheet.create({
  provider: {
    flex: 1,
  },
});
