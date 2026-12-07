# react-native-drax

Drag-and-drop framework for React Native (iOS, Android, Web). Package version 1.2.0-rc.3 (npm `latest` is 1.1.0; the 1.x line is the Reanimated 4 rewrite of the old 0.x API).

## Architecture

- **UI-thread-first**: spatial index worklet for hit-testing, SharedValues split by update frequency. We need to use the UI thread as much as possible.
- **Reanimated 4 + react-native-worklets + Gesture Handler 3** (GH v2 also supported via `src/compat`)
- Peer ranges: React >=19.0.0, React Native >=0.78.0 (New Architecture), Reanimated ^4.0.0, Gesture Handler >=2.0.0, react-native-worklets >=0.3.0 (optional peer via `peerDependenciesMeta`: `src` imports `runOnJS`/`runOnUI` from it, and Reanimated 4 already requires it).
- Single `HoverLayer`, per-view gesture handlers
- Pan `enabled` / `activateAfterLongPress` are passed to RNGH as plain values from the `draggable` / `longPressDelay` props, not SharedValues (#267). A SharedValue written in an effect is stale when RNGH's config effect reads it on the JS thread (Reanimated `getSync` runs before the async set lands), so the first touch after `draggable` false→true missed. RNGH resends the full config in the same commit when a plain value changes.
- Latest React features.
- **Web touch-action**: draggables keep `touch-action: pan-y` (`pan-x` with `lockDragYPosition`/`scrollHorizontal`) so a swipe before the long-press scrolls. Chromium took the first move after activation as a scroll and sent `pointercancel` (pointerdown, 2 moves, cancel), so touch drags never started; iOS Safari on the simulator dragged anyway. `handleDragStart` adds a non-passive window `touchmove` listener that calls `preventDefault` (`setWebTouchScrollBlocked` in `src/webTouchScroll.ts`); `handleDragEnd` and `DraxProvider` unmount remove it. Added mid-sequence it still works: with a long-press, activation happens on the timer before the first touchmove leaves the slop (Chromium sends none within it), and Chromium then dispatches touchmoves as cancelable. With `longPressDelay` 0 (the `DraxView` default) the drag activates inside the first out-of-slop pointermove, and that move's touchmove is already uncancelable, so `useDragGesture` uses `touch-action: none` there. Only for an enabled gesture: receivers, monitors and `SortableContainer` also have delay 0 and keep `pan-y` (RNGH 2.33/3.3 web already apply the default touch-action to a disabled handler, so this is defensive). `touch-action: none` on every draggable (cb2b169) was dropped: a full-width sortable list could not be touch-scrolled. Repro: headless Chrome over CDP with `Emulation.setTouchEmulationEnabled` + `Input.dispatchTouchEvent` (a hold, then moves). The block is per provider (an owner Set keyed by the provider's `draggedIdSV`): the listener stays while any provider has a drag, and a second release is a no-op. Nothing resets drag state when the dragged view unregisters mid-drag (a virtualized row), so `handleDragEnd` may never run; a passive window `touchstart` with one touch (a new sequence, so no touch drag is left) clears every owner. Not `touchend`: touch events keep the original target, and once it is removed from the DOM they no longer bubble to window. Tests: `useCallbackDispatch web touch scroll`, `DraxProvider web touch scroll` and `useDragGesture web touch-action`.


## Sortable Architecture

- `useSortableList` hook — list-agnostic reorder state (works with FlatList, FlashList, LegendList, etc.)
- `SortableContainer` — monitoring wrapper using `DraxView isParent`, supports `renderDropIndicator` prop
- `SortableItem` — per-item wrapper with shift animation
- `DraxList` — list-agnostic convenience wrapper (accepts `component` prop for FlatList, FlashList, LegendList, etc.)
- Map-based measurements (keyed by item key) instead of array-indexed
- Supports insert + swap reorder strategies
- Drop indicator support: `SortableContainer` tracks target position via SharedValues, renders indicator at insertion point
- **JS mirrors**: `shiftsJSRef` / `scrollPositionJSRef` in `_internal` mirror `shiftsRef` / `scrollPosition` for JS-thread reads (e.g. `SortableItem` `onMeasure`). A JS `.value =` write reaches the UI thread asynchronously, so a JS `.value` read can be stale and warns during render (#249). Set the mirror next to every JS-side shifts write, including before `runOnUI` blocks.
- **Data ownership**: Library commits reorders internally via `commitReorder`. `onReorder` is a notification — parent stores data but library already committed it. When parent echoes data back, useLayoutEffect detects the match and skips (no double-render).
- **Flush after a cancelled drag is deferred a frame** (`resetDraggedItem` → `requestAnimationFrame(flushIfReady)`). A new drag's `handleDragStart` finalizes the previous drag synchronously, before its `onMonitorDragStart` fills `pendingOrderRef`; a sync flush there swaps `stableData` under the new drag (wrong start index). Test: `SortableContainer.dragRace.test.tsx` › rapid drags with a controlled parent (#334 F1). The rAF alone is not enough: a drag that holds still gets no monitor update, so `pendingOrderRef` stays empty. `SortableItem`'s `onDragStart` (sync in `handleDragStart`) sets `_internal.dragActiveRef`, `finalizeDrag` clears it, and `flushIfReady` bails while it is set.
- **Flush vs a pending press**: `DraxList` cells are index-keyed (`__drax_${index}`), and a native touch stays with the cell it began on. The post-drop flush (`flushIfReady` → `setStableData`) renders another item in that cell. If it lands between touch-down and the long-press activation, the drag picks up the new item (pressed B at slot 0, dragged C). `SortableContainer` reports RN `onTouchStart`/`onTouchEnd`/`onTouchCancel` to `_internal.setPressActive`; `flushIfReady` waits while a touch is down and retries a frame after the last touch ends (the container tracks `changedTouches` identifiers that began in it; `nativeEvent.touches` counts every touch on screen, so a finger elsewhere would hold the flush forever). A touch hit-tested natively before the flush mounted can reach JS after `flushIfReady` ran (real touch: 60–160 ms after `onSnapEnd`). `flushIfReady` saves the pre-flush state in `lastFlushRef`; Gesture Handler's `onBegin` on a `SortableItem` (internal `DraxView` prop `onGestureBegin`, native only) calls `_internal.onItemTouchStart(index, geometry, unblock)` with where that cell was drawn on the frame GH hit-tested (`finger − grabOffset`, root-relative; the event's x/y include transforms). Drawn nearest its new layout: keep the flush. Nearest the old item's pre-flush position: the flush is undone (old `stableData`, committed refs and shifts back; the visual order is the same) and stays requested until the touch ends. The old rect is relative to the cell's layout now: old item's measurement + shift − (new item's measurement + shift), from `itemMeasurements` copied at flush time; the old shift alone only holds for equal rows (variable heights/grid spans move the cell's origin). Test: `src/__tests__/SortableContainer.pressAcrossFlush.test.tsx` (› a touch hit-tested before the flush rendered…). The rects come from `itemMeasurements` copied at flush time plus the container origin (spatial entry abs − its x/y), not from the cell's spatial entry, which keeps its pre-flush layout until it re-measures. The flush's Fabric commit can also mount a frame before its `runOnUI` shift clear takes effect: each cell then shows its new item at its new layout with the old item's shift. With variable heights that puts a cell under the finger whose item was under it in neither tree (/reorderable-list: B pressed at the top, cell 2 lifted A, touch13 2/22). `onItemTouchStart` returns true for a cell drawn nearest layout + old shift; `SortableItem` then renders `draggable={false}` until the list's last touch ends (`setPressActive(false)` runs the `unblock` callbacks; RN's touch end can go to another cell). Equal rows never hit it (that position equals the old one, so they undo). Test: › a touch hit-tested on the frame the flush mounted does not drag a row it missed.
- **Why GH's begin, not RN's touch start (#378, Android)**: the long press lifts the cell Gesture Handler hit-tested, and the flush is not atomic on screen: Fabric's mount shows one frame with each cell's new item at the old item's shift before the `runOnUI` clear lands (also a visible one-frame blink). A touch-down on that flip was hit-tested by RN on the mount-only frame (responder cell 1, shifted over slot 0) and by GH on the cleared frame (cell 0 at its layout). The old code undid the flush for RN's cell 1, which put A back into cell 0, and GH lifted cell 0: `onDragStart index=2 item=A` (3/35 at gap 0.50–0.70, logs `evidence-378-android/run/ctl-dbg2-r15.log`, r16, r36: RN cell ≠ GH cell in exactly the failing runs). GH's begin reaches JS ~10 ms before RN's touch start, so `onItemTouchStart` sets `pressActiveRef` itself (the container's `setPressActive(true)` comes next): without it a flush (finalizeDrag's rAF) landing in that gap rendered C into the pressed cell (a1cc846 sweep r63, +11 ms after `onSnapEnd`; test › a gesture begin before the flush holds it…). Test: `SortableContainer.pressAcrossFlush.test.tsx` › a touch whose responder is the shifted cell but whose gesture began on the cleared cell…; the undo cases fire a GH begin (`ghBegin`). Sweeps (zz-ctl, real sendevent touch, emulator API 36): before 3/35 relifts at gap 0.50–0.70; 2b2f170 0/80 at 0.52–0.69 and 0/27 at 0.40–0.50 (drag 2 at +1..+122 ms), `evidence-378-android/summary.txt`. Not tested on iOS whether RN and GH ever disagree there.
- **Source row unmounted mid-drag** (virtualized list scrolled by autoscroll): the gesture dies with the view on iOS (no `onDeactivate`/`onFinalize` reaches JS) and may outlive it elsewhere, and `handleDragEnd` for an unregistered id can only reset state (no `onDragEnd`/monitor end/snap/`finalizeDrag`). So the provider ends the drag when the view unregisters: `useSpatialIndex`'s deferred unregister calls `onBeforeUnregisterRef` (DraxProvider points it at `useCallbackDispatch`'s `handleViewUnregister`) while the entry still exists. If it is the dragged view (`draggedIdSV`, `dragEndedRef` false), it sets phase `releasing` + clears the receiver on UI and runs `handleDragEnd(id, receiver, cancelled=true)`, like a system cancel: the list restores its start order and stops autoscroll, the hover snaps back, `onSnapEnd` → `finalizeDrag` clears `dragActiveRef`. `useDragGesture` ignores `onUpdate`/`onDeactivate`/`onFinalize` once `draggedIdSV !== id` or the phase is `releasing`, so a surviving gesture cannot move or re-end it. Real-touch repro (#363 review): 80 rows, `windowSize` 2: before, drag 1 got no end, the hover froze, autoscroll ran on and a drag 2 started right after committed nothing. Tests: `SortableContainer.dragRace.test.tsx` › cancels the drag at once when its row unmounts mid-drag, `hooks/__tests__/useSpatialIndex.unregister.test.ts`.
- `finalizeDrag` reaches `SortableItem` through `_internal.onItemSnapEndRef` (stable ref, read at call time). `_internal` is rebuilt every render, so a plain property captured at render goes stale when the list owner re-renders mid-drag (#236/#296).
- **Row measurements vs shift transforms (#347)**: any SortableItem re-render re-runs DraxView's register effect (inline `onMeasure` → new `measureWithHandler`) and re-measures every row. `measure()` includes the shift as rendered, which lags `shiftsJSRef` (mid-animation, or right after a drop's flush), and `computeItemGap` (row 1 y − row 0 bottom) turns one bad y into skewed slot boundaries (drop one short, or slot 25 at the next drag's start). So: `isTransformPositioned` (math.ts) counts only an axis whose layout position is 0, so a vertical FlatList row (x 0, y > 0) keeps its measureLayout position; `SortableItem` keeps a key's transform-including measurement while its list has a row drag; otherwise it measures once more 2 frames later (one-shot via `remeasureRef`). A FlatList's (0,0) row still goes through `measure()`, which shows whatever shift is on screen: right after an echo's flush, index-keyed cell 0 still shows the previous row's shift (review of #347: drag 2 read slot 11, rows collapsed). So `DraxView` adds `_layoutX`/`_layoutY` to a transform-detected measurement, and `SortableItem` uses them once `_internal.layoutPositionedRef` is set (some row measured untransformed at a non-zero main-axis position; LegendList rows are all at main-axis layout 0, so it never is). Test: `SortableList.dataChangeDuringDrag.test.tsx` › back-to-back drag after a refetch during the snap and the echo.
- **Web measurements exclude transforms**: react-native-web's `measureLayout` sums `offsetTop`/`offsetLeft`, which leave out CSS transforms, so a web row measures at its layout position whatever its shift. `SortableItem` treats only `_transformDetected` (native `measure()`) as transformed: web gets no shift subtraction, no `keep`, no 2-frame re-measure. Subtracting the shift on web stored every re-measured row off by its permanent shift; a drag started before the post-drop flush (#378 holds it while a touch is down) then dropped a few slots short, and its committed shifts could move rows off screen (blank list on Safari / Chromium mobile). Test: `sortableMeasureMirrors.test.ts` › SortableItem onMeasure on web. Safari check (iOS 26.4 sim, /reorderable-list, back-to-back pairs A 0→2 then B 0→1 at 0/100/250 ms, argent gesture-custom): #378 head 13/13 correct, no blank list; origin/main 485ab12 6/13 (drag 2 lost at 250 ms, one drag stuck at 100 ms). `evidence-378-safari/runlog.txt`.
- **Slots follow the committed order as drawn**: a drag over unflushed data (a press holds the flush, or an uncontrolled parent never echoes) sees the committed order at permanent shifts. `getSlotFromPosition` used to size slot i from `stableData[i]`'s layout (identity `originalIndexes`), so with variable heights slot 0 kept A's 80 px while B (50 px) was drawn there: on web /reorderable-list, B dragged over C (hover centre y 77) stayed in slot 0 and the drop committed nothing (#378 review "NC": Chromium 14/45, Safari 29/45 at a24aeeb). Single-column lists now take slot i from `committedOrderRef[i]`'s measurement + its committed shift (fixed during a drag, so no oscillation). Grids keep the layout slots. Test: `pressAcrossFlush` › a drag while the press holds the flush uses the rows as drawn. Debug trace: `evidence-378-web/chromium/dbg/`. Results (`evidence-378-web/run/pergap.txt`): NC 0 after the fix (Chromium 0/25, Safari 0/25 + b2b 0/26; a24aeeb NC 4/10 and 8/10); Android zz-ctl sweep 89/90 valid B, 0 A (one C at +78 ms, not reproduced in 40 instrumented runs).
- **Container touch set reset**: `SortableContainer.onTouchStart` clears `listTouchesRef` when the touch is the only one on screen (`touches.length <= changedTouches.length`), so an end the list never saw (responder steal) cannot hold the flush past the next touch (Bugbot on #378). Test: › a touch end the list missed….
- **Web: the flush's commit gap and touch pointers (#378 review C lift)**: `flushIfReady` runs in a rAF, its `setStableData` commits in a later React task, and the shift clear lands a frame after that. A touch dispatched in between is hit-tested on the old DOM (cell1 = B shifted over slot 0) or on the committed rows at their old shifts, and the long press lifted cell1's new item (zz-ctl C: Chromium mobile g350 3/30, Safari 14/14 with the press +35..+37 ms after `onSnapEnd`; trace `FLUSH` at snapEnd+16 ms, touch begin +34 ms on cell1 drawn at y 47, layout 107). `SortableItem` now runs the same `onGestureBegin` → `onItemTouchStart` check on web, for touch pointers only (`DraxGestureBeginEvent.touch`, RNGH `pointerType === 0`): a mouse press gets no RN touch end to clear `pressActiveRef`/`pressBlocked`, so desktop mouse is unchanged (no hold, wrong-row C at small gaps as on main). On GH web the begin (pointerdown) comes before the container's touchstart. Results (b67ddcd, `evidence-378-c/`): Chromium zz-ctl g300/g350/g400 30/30 (93ac07a C 3/10, main C 3/3), rl 25/25; Safari zz-ctl 60/60 lifted the right row (21 in the +30..+42 ms window; 93ac07a C 7/10 at +36..+38), one of them (g390-8, press +38 ms) never logged `onDragEnd` although the page saw the touchend on time: 1 in 110 Safari runs on the fix, 0 in 50 instrumented ones and 0 in the reviewer's 356 web runs on 93ac07a/main, cause not found; Safari rl b2b g380: A 0, right 4, nothing lifted 9 (93ac07a A 10/13): a press 3–6 ms before the DOM flush is now blocked (variable heights, mounted frame), not lifted as A.
- **Gesture worklets must keep their closures (#378 Android C lift)**: Reanimated compares the gesture handlers' worklet closures on every render and, when one changed, re-registers the event handler on the UI thread (`WorkletEventHandler.updateEventHandler`: unregister, then register). `useDragGesture` built its worklets inline (and `continuousHop`, plus SortableItem's inline `onGestureBegin`), so every row re-render rebuilt them, and the flush re-renders every row. A touch's BEGAN that reached the UI thread between the unregister and the register was dropped: no `onGestureBegin`, no undo, C lifted (reviewer a378h: /reorderable-list 2/69 at a 0.50 s hold, both with no `[DX] onGestureBegin` for drag 2, press +53 ms after `FLUSH`). The worklets are now `useMemo`ed (deps: id, lock flags, bounds/handle SVs, `onGestureBegin`, context SVs and handlers) and `SortableItem` passes a stable `onGestureBegin` (ref + `useCallback`). Tests that run `useDragGesture` outside a component wrap it in a one-off react-test-renderer render. Tests: `useDragGesture.test.ts` › worklet identity, `pressAcrossFlush` › keeps the gesture-begin callback across the flush render. Android b67ddcd: rl 32/32 B at gaps 0.48–0.55 (main C 3/3), zz-ctl 20/20 at 0.40–0.69.
- **Exit undoes the pending move**: when the list's own item leaves a non-board list, `onMonitorDragExit` calls `restoreStartOrder` (same as the cancel path), so a drop outside reorders nothing; re-entry recomputes the slot. Board columns skip it (they transfer through exit). Test: `src/__tests__/SortableContainer.exitUndo.test.tsx`.
- Jest can render the real sortable hook/container/item with `react-test-renderer`: stub `DraxView`, Reanimated, worklets, and `useDraxContext`. See `src/__tests__/SortableItem.snapEnd.test.tsx`.

### Back-to-Back Drags (#250)

- A drag that activates while the previous one is still `releasing` (snap in flight, or snap ended but its JS callback not run yet) supersedes it. `onActivate` resets `dragPhaseSV` to `idle` and `hoverReadySV` to false.
- The new `hoverPositionSV` write cancels the snap `withTiming`, so its `finished` callback never fires. `handleDragStart` runs the pending `onSnapComplete` (`pendingSnapCompleteRef`) first, so the previous drag's `finalizeDrag` commits before the new drag touches sortable state. `onSnapComplete` runs at most once.
- The snap-end clear worklets (`performSnapback`, `finalizeDrag`, and `finalizeTransfer` step 2 on a board) reset `draggedIdSV`, `hoverPositionSV` and the hover content only while the phase is still `releasing`, so they never wipe the new drag. `finalizeTransfer`'s 3-rAF hover clear is skipped by `cleanupGenRef` once the new drag reaches the board monitor, and by the same `releasing` guard for a new drag the board does not monitor (e.g. a DraxView outside the board).
- A controlled parent also needs #310's flush deferral. Main's `setTimeout(0)` `flushVisualOrder` would otherwise land mid drag 2 and scramble it.
- `dragActiveRef` (`_internal`): set in `SortableItem` `onDragStart` (sync in `handleDragStart`, after the superseded drag's finalize), cleared in `finalizeDrag`. `flushIfReady` bails while it is set. Since `onReorder` fires at release, a sync echo renders during the snap; drag 1's finalize (run by drag 2's `handleDragStart`) requests the flush in a rAF that can fire before drag 2's first monitor update fills `pendingOrderRef`, so without it the echo lands under drag 2. Test: `controlled parent (#348)` in `SortableContainer.dragRace.test.tsx`.
- `instantClearSV` is set false in `computeShifts` (the first live shift), not at drag start (`initPendingOrder`). The flush swaps index-keyed cells, so row 0 (layout y 0) is measured via `measure()` with the old row's shift and SortableItem re-measures 2 frames on. A drag starting in those frames used to flip `instantClearSV` and turn the flush's clear into a spring: the re-measure caught row 0 mid-animation and `keep` held it for the drag (first `onDragPositionChange` to the last slot). Seen live ~1 in 6-12 back-to-back drags on the reorderable-list example.
- Jest harness with explicit UI/JS FIFO queues, real dispatch + gesture worklets + sortable (list and two-column board): `src/__tests__/SortableContainer.dragRace.test.tsx`.

### Virtualized Lists (unmounted rows)

- FlatList/FlashList/LegendList only mount (and measure) rows in their render window. Own-list reorder in a single-column list works from the measured rows alone (0.11 parity): `getSlotFromPosition` checks only measured rows (before the first measured row → that row, past the last → the last), `computeShiftsForOrder` falls back to `computeSparseShifts`, and `getSnapbackTarget` to `makeSparseShift`. A row's shift only depends on the rows that change sides of it, so unmeasured rows outside the moved range cancel out; an unmeasured row inside it counts at the mean measured size. A fully measured list keeps the exact layout path.
- Still bail out while a row is unmeasured: grids (`numColumns > 1`, slot stays put, shifts undefined) and `getPhantomSnapTarget` (board transfer into a virtualized column snaps to the default target).
- Inside `getSlotFromPosition` use `slotCount`, not `pending`: there is no local `pending` there, and a bare `pending` would resolve to jest's global. The lib `tsconfig.json` sets `types` without `jest`, so `yarn typecheck` now flags a bare `pending` in `src` (tests are type-checked by `tsconfig.test.json`).
- Tests: `src/__tests__/virtualizedReorder.test.tsx`.

### Animation Customization

- `animationConfig` prop on `useSortableList` / `DraxList`
- Presets: `'default'` (200ms timing), `'spring'` (spring physics), `'gentle'` (soft spring), `'snappy'` (fast spring), `'none'` (instant)
- Custom: `{ shiftDuration, useSpring, springDamping, springStiffness, springMass }`
- Reduced motion: `useReducedMotion()` from Reanimated — skips all shift animations automatically
- Snap-back animation: fully configurable via `animateSnap`, `snapDelay`, `snapDuration`, `snapAnimator` props

### Accessibility

- `SortableItem` auto-generates `accessibilityLabel` ("Item N of M") and `accessibilityHint` ("Long press to drag and reorder")
- `accessibilityRole="adjustable"` for screen readers
- Custom labels override defaults via `accessibilityLabel` / `accessibilityHint` props on `SortableItem`
- `useReducedMotion()` support — all shift animations respect device accessibility settings

### List Agnosticism

The composable API (`useSortableList` + `SortableContainer` + `SortableItem`) is deliberately list-agnostic:
- Works with any list component: FlatList, FlashList, LegendList, ScrollView
- The hook manages reorder state; the container monitors drags; the item wraps each cell
- `DraxList` is a convenience wrapper that accepts a `component` prop (defaults to FlatList)
- For FlashList/LegendList: pass as `component` prop to `DraxList`, or use the composable API directly

### Mixed-Size Grid (Non-Uniform Spans)

- `getItemSpan` prop on `useSortableList` — returns `{ colSpan, rowSpan }` per item
- `packGrid` utility — bin-packing algorithm placing items left-to-right, top-to-bottom into a 2D occupancy grid
- Grid geometry (cell size + gaps) derived automatically from item measurements
- `computeShiftsForOrder` uses `packGrid` to compute target positions for non-uniform items
- `getSlotFromPosition` maps finger position to grid cell, then to display index via cell→owner map
- `getSnapbackTarget` packs the pending order to find the dragged item's target position
- Rendering: user provides absolute positioning (ScrollView + absolute items); shifts handle reorder
- `packGrid` exported for users to compute grid positions in their render function
- Example: `example/screens/mixed-grid.tsx` — 4-column grid with 1×1, 2×1, 1×2, and 2×2 items

## Cross-Container Sortable (Board)

- `useSortableBoard` hook — board-level coordinator for cross-container transfers
- `SortableBoardContainer` — monitoring wrapper providing board context
- `SortableBoardContext` — auto-registration context for column `SortableContainer`s
- Each column independently uses `useSortableList` + `SortableContainer` + `SortableItem`
- Phantom slot mechanism: target column reserves virtual space at insertion point via `setPhantomSlot`
- Source column ejects dragged item from pending order via `ejectDraggedItem`
- Position-based column detection: board checks hover absolute position against column bounds
- Transfer finalization: clears all committed state on source (forces useLayoutEffect external data path), clears phantom on target, fires `onTransfer`, hover covers transition until both columns re-render with correct data
- No ghost shifts, no effectiveData bypass — both columns reset naturally via useLayoutEffect when parent updates data
- `SortableContainer` has minimal board awareness: auto-registration + finalizeDrag delegation + drag end guards

## Auto-Scroll

- Props (`DraxAutoScrollProps`, shared by `DraxScrollView`, `useSortableList`, `DraxList`): `autoScrollEnabled` (true), `autoScrollIntervalLength` (250), `autoScrollInitialDelay` (0), `autoScrollJumpRatio` (0.2 of the container/viewport), `autoScrollBackThreshold`/`ForwardThreshold` (0.1/0.9). `DraxList` forwards them to `useSortableList`.
- Timing lives in `src/autoScrollTimer.ts` (`startAutoScrollTimer`/`stopAutoScrollTimer`): dwell `initialDelay`, then jump and repeat every `intervalLength`. Leaving the band calls stop, so the dwell restarts.
- `SortableContainer` auto-scrolls and fires `onDragPositionChange` only for its own items. A foreign drag returns early (no slot tracking, drop indicator or autoscroll), except a sortable item from another column of the same board (`boardInternal.columns.has(dragged.parentId)`), which still auto-scrolls. A list whose `_internal.onExternalDrop` is set (#333) also auto-scrolls foreign drags, with no slot tracking. Not `transferState.targetId`: the board monitor may set it after the column monitor in the same dispatch.
- A board transfer end (`onMonitorDragEnd`/`onMonitorDragDrop` with `transferState.targetId` set) skips `handleInternalDragEnd`, so that early return stops the timer itself; otherwise the target column scrolled on to the end after release (#337 A3).
- `autoScrollEnabled` false resets the scroll state and stops the timer on the next drag-over, so flipping it mid-scroll stops scrolling. `SortableContainer` stops the timer on unmount.
- Jest: `src/__tests__/autoScroll.test.tsx` calls `SortableContainer`/`DraxScrollView` as plain functions with React hooks stubbed and reads the monitor handlers off the returned `DraxView` element. `useRef` persists by call order (so a re-render keeps the timer), and `useEffect` callbacks are collected for a mount/unmount check.

## Drag Handles

- `DraxView` accepts `dragHandle` prop — when true, the gesture is NOT attached to the view's GestureDetector
- `DraxHandle` component wraps the touchable area and receives the gesture via `DraxHandleContext`
- Only touches on the `DraxHandle` area start a drag; the rest of the view scrolls normally
- Works with `SortableItem` — just pass `dragHandle` prop and nest a `DraxHandle` inside

## Drop Zone Acceptance

- `dynamicReceptiveCallback` — conditional acceptance with full context (targetId, measurements, draggedId, draggedPayload)
- `acceptsDrag` — simpler convenience prop: `(draggedPayload: unknown) => boolean`
- Both checked in `handleReceiverChange` (JS thread). If rejected, receiver is cleared and enter callbacks skipped.
- Use for max capacity: `acceptsDrag={() => items.length < 5}`

## External Drops (single list)

- Opt-in `onExternalDrop` on `useSortableList` / `DraxList`: fires in `SortableContainer.handleInternalDragEnd` when a foreign view (not this list's item, not a board column item, no active board transfer) is dropped with its drop point inside the container bounds (ratio in [0,1] of `containerMeasurementsRef`). Not on cancel.
- Drop point: drag end events measure `monitorOffset` (and `dragAbsolutePosition`) from the hover's top-left, while drag-over measures from the hover centre. The drop point is `monitorOffset` + half `dragged.measurements` (the hover centre, as own reorder uses), or the finger (`monitorOffset + dragTouchPosition - dragAbsolutePosition`) when the container's `draxViewProps.collisionAlgorithm` is `'touch'`. Indexing at the top-left gave i instead of i+1 on a cell's right half and skipped drops near the leading edge (#333 scenario 11).
- `toIndex` is computed at drop time from the drop point + scroll by `SortableContainer.getExternalDropIndex`. All rows measured: a drop past the far main-axis edge of the last row returns data.length first (`getSlotFromPosition` keeps the last row there, so a grid drop under a last-row cell's left half would otherwise insert before it). Then a grid uses `getSlotFromPosition(pos, itemCount)` (explicit slot count, because `pendingOrderRef` is empty for foreign drags), +1 if past the slot item's x midpoint. A list always uses the per-row loop (each row's measured start to the next row's start, +1 past its main-axis midpoint), so hidden (zero-size) rows never take a slot and the index counts them (#351). Range 0..data.length.
- Some rows unmeasured (a virtualized list only measures mounted rows): only a measured row under the drop decides (lists: also its gap to a measured next row, before a measured first row, after a measured last row). No such row → `onExternalDrop` is not called, rather than reporting a wrong index. Own-drag reorder in a single-column list uses only the measured rows (#375); grids still need every row measured.
- No phantom slot, no data mutation. While one of the list's rows is the receiver, `openForeignGap` shifts the display rows from `toIndex`'s slot on (`toIndex` from the same point as the drop: the finger on a `'touch'` list, else the hover centre; drag-over has no `dragTouchPosition`, so the finger is the hover centre + `grabOffset` − half `dragged.measurements`; `committedOrder.indexOf(toIndex)`, lists only) by the dragged size + row gap; exit, release and cancel close it (`closeForeignGap`). A drop over a row returns `getForeignGapSnapTarget(toIndex)` from the monitor: the committed position of the first visible row at or after the gap slot (`getGapSlot`, same `order.indexOf` mapping as the gap), or after the last visible row + row gap at the end, as 0.11 (`DraxList.js:298-313`). The monitor return overrides the dragged view's `onDragDrop` and the row's `onReceiveDragDrop`; `containerDraxViewProps.onMonitorDragDrop` still wins. Container receiver, grids, no `onExternalDrop`: default snap.
- Drag-over for foreign drags: `onMonitorDragOver` returns early for them, after `updateAutoScroll` (which runs before the 5 px jitter gate). They auto-scroll the list unless `autoScrollForeignDrags` is false (#351), with no `onDragPositionChange`, `moveDraggedItem` or drop indicator.
- Live touch: a foreign view dragged in from above the list crosses its top auto-scroll band (`autoScrollBackThreshold`, delay 0) and the list jumps back `autoScrollJumpRatio` of the viewport before the drop. Coordinates read before the drag are then one jump off: below-last-row drops gave 27/28 instead of 30, and a drop after an insert and a scroll gave 23 instead of 26. Move straight from the source to the target (no interpolated frames in the band), or read positions after the drag. Both cases give the right index then.
- Tests: `src/__tests__/externalDrop.test.ts` runs the hook + container as plain functions on a mock hook store. The harness predates `react-test-renderer`, which is a devDependency on main since #310 but not on this branch's base.

## Collision Algorithms

- `DraxView` accepts `collisionAlgorithm` prop: `'center'` (default), `'intersect'`, or `'contain'`
- `'center'`: hover view center must be inside receiver (default, current behavior)
- `'intersect'`: any overlap between dragged view and receiver triggers receiving
- `'contain'`: dragged view must be fully inside receiver
- `'touch'`: the finger (root-relative touch point) must be inside receiver, wherever the item was grabbed (0.x behavior, #282). `hitTestWorklet` takes an optional `touchPosition`; `useDragGesture` passes `rootRelPos` in `onUpdate` and the release point from the end event in `onDeactivate`/`onFinalize`
- Drag end events carry `dragTouchPosition` (finger at release, root-relative); `dragAbsolutePosition` at drop stays the hover top-left
- Algorithm is per-receiver (stored in `SpatialEntry`)
- Dragged view dimensions passed to `hitTestWorklet` for boundary calculations

## Hover Styles

- 5 hover-specific style props on `DraxView`: `hoverStyle`, `hoverDraggingStyle`, `hoverDraggingWithReceiverStyle`, `hoverDraggingWithoutReceiverStyle`, `hoverDragReleasedStyle`
- Applied in `HoverLayer.useAnimatedStyle` — reacts to `dragPhaseSV` and `receiverIdSV`
- Set once per drag in `handleDragStart` via `hoverStylesRef`, captured by worklet on HoverLayer re-render
- Supports `AnimatedViewStylePropWithoutLayout` (no layout props — hover is positioned via translateX/Y)
- Default hover content strips positioning styles (`position`, `left`, `top`, `right`, `bottom`) and margins via `hoverResetStyle` in `handleDragStart` — prevents double-displacement when items use `position: 'absolute'` with offsets

## Drag Bounds

- `DraxView` accepts `dragBoundsRef` prop — a ref to a `View` that constrains the drag area
- Measured via `measureLayout` relative to the root view on mount
- Stored in a SharedValue, clamped in the gesture worklet's `onActivate` and `onUpdate`
- The entire dragged view is kept within bounds (accounts for view dimensions)

## Snap Alignment Helper

- `snapToAlignment(receiver, dragged, alignment, offset?)` — compute snap target for 9-point alignment
- Alignments: `'center'`, `'top-left'`, `'top-center'`, `'top-right'`, `'center-left'`, `'center-right'`, `'bottom-left'`, `'bottom-center'`, `'bottom-right'`
- Use as return value from `onDragDrop`/`onReceiveDragDrop` callbacks
- Exported from `react-native-drax`

## Continuous Drag Callbacks

- `onDrag` — fires continuously while dragging over empty space (no receiver)
- `onDragOver` — fires continuously while dragging over the same receiver
- `onReceiveDragOver` — fires continuously on the receiver while being dragged over
- All dispatched from `handleReceiverChange`. The drag worklet hops to it on every receiver or monitor set change (never skipped), otherwise only while JS says continuous updates are needed (`needsUpdatesSV`: monitors, `onDragOver`/`onReceiveDragOver` over a receiver, `onDrag`/provider `onDrag` with none), with at most one such hop in flight (`jsPendingSV`). An update skipped while one is in flight sets `skippedSV`; the hop's `runOnUI` end then resends the latest position once. On release, `onDeactivate` sends one more hop before `handleDragEnd` while `needsUpdatesSV` is true, so the drop sees the release position (#343 B1). Continuous callbacks therefore fire at JS rate, not frame rate (edm 124711: an unbounded per-frame queue made drops wait seconds)
- `handleReceiverChange` ignores calls from `handleDragEnd` until the next `handleDragStart` (`dragEndedRef`, #336). On device a hop in flight at a cancel (`draggable` flipped false) resent a skipped update after `handleDragEnd`, so `onMonitorDragOver` moved the item after `restoreStartOrder` and `finalizeDrag` committed it. Test: `SortableContainer.dragRace.test.tsx` › late drag updates after a cancelled drag
- These SVs are internal: `DraxInternalContextValue` in `DraxContext.ts` extends the public `DraxContextValue`; read it with `useDraxInternalContext` (not exported). Do not add internal fields to `DraxContextValue` (public type). Tests that mock `hooks/useDraxContext` and run `useDragGesture` must mock `useDraxInternalContext`

## Event Data

- Built on JS in `useCallbackDispatch.tsx` (`buildDraggedViewData` / `buildReceiverViewData`); unit-tested by calling the hook as a plain function (`src/hooks/__tests__/useCallbackDispatch.test.ts`).
- `dragged`/`receiver` carry `absoluteMeasurements` (provider-root frame, from the spatial index walk); `dragged.hoverMeasurements` = `hoverPosition` + the dragged view's measured size (hover content is never measured). `dynamicReceptiveCallback` gets `draggedParentId`; `onSnapEnd` `dragged.grabOffset`.
- `dragged.absoluteMeasurements` / `hoverMeasurements` are filled only when `buildDraggedViewData(..., withFrames)` is true: drag start, drag end, and `handleReceiverChange` frames where the receiver or the monitor set changed. Steady over/drag frames skip them (the spatial index read + parent walk would run every frame for every monitor, e.g. each sortable list).
- `dragAbsolutePosition` is the hover centre during a drag (hit-test point) but the hover top-left in drop/end events (`handleDragEnd` uses `hoverPositionSV`), so `receiveOffset`/`dragOffset` at drop differ from the last over event.

## Published typings (`@internal`)

- `tsconfig.build.json` (bob's `typescript` target) sets `stripInternal`, so a declaration tagged `@internal` is left out of `lib/typescript` (#394): `DraxGestureBeginEvent`, `DraxViewProps.onGestureBegin`, and `useDragGesture` (not in package `exports`; its signature names `DraxGestureBeginEvent`, so without the tag its d.ts would import a stripped type, TS2305). Tagging a type `@internal` means tagging every emitted declaration that names it. Check: `yarn prepare`, grep `lib/typescript` for the symbol, and tsc a consumer that re-exports every emitted d.ts.

## Namespace API

- `import { Drax } from 'react-native-drax'` for `Drax.View`, `Drax.Provider`, `Drax.Handle`, etc.
- Individual exports still work for tree-shaking: `import { DraxView } from 'react-native-drax'`

## Competitive Landscape

We compete with two libraries. Drax must match or exceed their DX while keeping unique advantages.

**react-native-sortables** (https://github.com/MatiPl01/react-native-sortables) — Docs: https://react-native-sortables-docs.vercel.app/
- SortableGrid, SortableFlex with insert + swap + custom strategies (swap grid-only), haptic feedback, drag handles (3 modes: draggable/non-draggable/fixed-order)
- Item removal/addition animations (itemExiting/itemEntering), auto-scrolling, portal rendering (PortalProvider + Layer), collapsible items
- 5 active item decoration props (scale, opacity, shadow) + inactive styling + useItemContext hook for custom animated styles
- Drop zones via BaseZone + MultiZoneProvider (deletion only, NOT cross-container transfer). Drop indicators on grid (DropIndicatorComponent + dropIndicatorStyle)
- Reanimated ≥3, Gesture Handler ≥2, partial web support, ~281K monthly npm downloads
- Sorting only — no free-form DnD, no cross-container drag, no collision algorithms, no built-in accessibility (manual only), no snap alignment
- Grid/Flex components do NOT spread ViewProps — accessibility props must go on inner children content
- Drax advantage: cross-container drag, monitoring views, free-form DnD, collision algorithms, built-in accessibility + reduced motion, animation presets, snap alignment (9-point + custom), 15 drag state style props, list-agnostic API, 19-callback event system, UI-thread DnD collision
- Drax missing: sortable flex layout, haptic feedback, item removal animation, fixed-order items, collapsible items, debug mode

**react-native-reanimated-dnd** (https://github.com/entropyconquers/react-native-reanimated-dnd) — Docs: https://reanimated-dnd-docs.vercel.app/
- v2 released March 2026: Reanimated ≥4.2 + react-native-worklets ≥0.7, sortable grids (insert + swap), free-form DnD
- Drag handles, 3 collision modes, drag bounds + axis lock (x/y/both), 9-point snap alignment (dropAlignment on Droppable), auto-scrolling (8-dir for grids)
- Horizontal sorting, dynamic item heights (number/array/function modes), FlatList integration (useFlatList prop)
- DropProvider with global callbacks (onDragStart/End/Dragging) + imperative methods (requestPositionUpdate, getDroppedItems)
- 8 hooks for granular control: useDraggable, useDroppable, useSortable, useSortableList, useHorizontalSortable/List, useGridSortable/List
- Drag styling: onStateChange callback with DraggableState enum (IDLE/DRAGGING/DROPPED) for manual styling. activeStyle on Droppable only. Sortable items have hardcoded shadow + grid scale (NOT configurable)
- Custom animation via animationFunction worklet (no named presets — docs show copy-paste recipes only)
- Still on Gesture Handler ≥2.28 (NOT v3), no web support, New Architecture required (≥RN 0.80)
- No cross-container drag, no monitoring views, no UI-thread DnD collision (free-form collision on JS thread), no overlay/portal (items can clip behind siblings)
- No built-in accessibility (components do NOT spread rest ViewProps — a11y must go on inner children), no reduced motion, no haptic feedback
- No drop indicators, no named animation presets
- Drop acceptance: capacity + dropDisabled only (no data-based acceptsDrag callback)
- Item removal animation: grid only (isBeingRemoved on SortableGridItem)
- ~12 callback types, onDragging fires every frame (throttled 50ms on sortables), no receiver-side continuous callbacks
- Drax advantages: cross-container (cross-list reorder), monitoring views, UI-thread DnD collision, list-agnostic API, 5 named presets + custom fn(), built-in accessibility + reduced motion, 15 drag state style props, callback-based drop acceptance, 4 continuous drag callback types, 19-callback event system, web support, drop indicators, snap alignment with custom coordinates + snapAnimator
- Drax missing: item removal animation, DropProvider global callbacks + imperative methods

## Example App

Expo Router with 11 screens in `example/`. Stack navigation with home screen listing all examples.

### Web embed mode, icons, caching

- `?embed=1` (web only) hides app chrome for nuclearpasta.com iframes (`/reorderable-list?embed=1`, `/color-drag-drop?embed=1`). `components/EmbedMode.tsx`: `EmbedModeProvider` (root `_layout.tsx`) + `useEmbedMode()`. It is stored in sessionStorage (`drax-embed`), so it survives navigation and reloads in the tab; `?embed=0` clears it. Chrome views spread `chromeProps` (`dataSet={{ draxChrome: '1' }}` → `data-drax-chrome`). The static HTML has no query string, so `+html.tsx` runs an inline head script that sets `html[data-embed="1"]` plus CSS that hides `[data-drax-chrome]` before first paint. React reads the flag in an effect (never in the first render, or hydration breaks). New chrome (links, nav) should use `useEmbedMode()` + `chromeProps`.
- Icons: `components/icons/Icon.tsx` is a subset of MaterialCommunityIcons (`DraxIcons.ttf`, ~3 KB instead of 1.3 MB). Do not import `@expo/vector-icons/MaterialCommunityIcons` in the example. To add a glyph, add it to `components/icons/glyphs.json`, run `node example/scripts/subset-icons.mjs` and commit the TTF and glyphmap. `name` is typed to the subset.
- Web pages must fit a 375px viewport: rows of chips/buttons need `flexWrap: 'wrap'` (reorderable-list's preset bar overflowed to ~476px). In Chrome mobile emulation an overflow also widens `window.innerWidth`, so compare `document.documentElement.scrollWidth` with the emulated width, not with `innerWidth`. iOS Safari clips the overflow instead of scrolling.
- `vercel.json` `headers` sets immutable caching for `_expo/static/*` and for `assets/*` files with a 32-hex hash in the name (also `@Nx` variants), under both `/react-native-drax/example/` and `/`. Header sources match the path before rewrites. HTML and unhashed files keep the defaults. Do not add `X-Frame-Options`/`frame-ancestors`, because the site iframes the demo.

### Running

```bash
cd example && yarn start
```

Use `--clear` flag after library source changes to bust the Metro transformer cache. Logs are visible directly in the terminal where you run `yarn start`.

### Navigation

Stack-based navigation. Home screen at `/` lists all examples. Use Expo Router deep links to navigate: `/color-drag-drop`, `/reorderable-list`, `/drag-handles`, etc.

### testID Reference

All interactive elements have `testID` for identification via `ui_describe_all` (`AXUniqueId`):

| Screen | testID Pattern | Examples |
|--------|---------------|----------|
| Home | `example-{route}` | `example-color-drag-drop`, `example-drag-handles` |
| Color Drag/Drop | `color-block-{color}`, `receiving-zone`, `staging-zone`, `*-clear-button` | `color-block-red`, `receiving-zone-clear-button` |
| Reorderable List | `sortable-item-{letter}`, `sortable-list-container`, `remove-zone` | `sortable-item-A`, `sortable-item-Z` |
| Reorderable Grid | `grid-tile-{number}`, `sortable-grid-container` | `grid-tile-1`, `grid-tile-30` |
| Mixed-Size Grid | `mixed-tile-{id}`, `mixed-grid-container` | `mixed-tile-weather`, `mixed-tile-mail` |
| Drag Handles | `handle-item-{id}`, `drag-handles-container` | `handle-item-item-0` |
| Drag Bounds | `bounded-draggable`, `free-draggable`, `drag-bounds-area` | |
| Collision Modes | `zone-center`, `zone-intersect`, `zone-contain`, `collision-draggable` | |
| Cross-List Reorder | `cross-list-column-{id}`, `cross-list-card-{id}` | `cross-list-column-legendlist`, `cross-list-card-1` |
| Knight Moves | `chess-square-{notation}`, `chess-knight`, `chess-board` | `chess-square-e4`, `chess-knight` |
| Scrolling | `scroll-item-{n}`, `sum-bucket` | `scroll-item-1`, `sum-bucket` |
| Stress Test | `stress-item-{id}`, `stress-test-container` | `stress-item-stress-0` |

## Releasing (prereleases)

- Bump `version` in `package.json`, `example/package.json` and `docs-site/package.json` (1.1.0 bumped all three). `yarn install` leaves `yarn.lock` unchanged.
- The CHANGELOG heading must be exactly `## [X.Y.Z-rc.N] - YYYY-MM-DD`: `.github/workflows/publish.yml` cuts the GitHub release notes with awk on `^## \[VERSION\]`. A hyphenated version publishes with `npm publish --tag next` and `gh release create --prerelease --latest=false` (#362). The rc.3 section covers everything since 1.1.0 (there are no rc.1/rc.2 sections and no `v1.2.0-rc.*` tags; rc.2 went to npm without a tag).
- An entry must appear once: the #381 web touch note lives under Changed only.
- No example screen uses `onExternalDrop`, so the foreign-gap/drop and foreign autoscroll smoke runs in a throwaway app (DraxView chip + `DraxList` with `onExternalDrop`). Give that `DraxList` `containerStyle={{ flex: 1 }}`: `style` goes to the inner list, and with only `style={{ flex: 1 }}` the wrapper has no height and the list renders empty (same in 1.1.0).
- Web touch smoke without a device: Playwright Chromium with `hasTouch`/`isMobile` and CDP `Input.dispatchTouchEvent` (touchStart, hold past `longPressDelay`, touchMoves, touchEnd) drives real touch drags; check `window.scrollY` stays 0 (#381).
- Argent from the shell: `argent run <tool> --udid <UDID> ...` (e.g. `gesture-custom --events-json '[Down, Move at the same point with delayMs 700, Move to target, Up with delayMs]' --interpolate 12`). `describe` gives normalized coordinates; run the gesture in the background and `screenshot --out` mid-drag for evidence.

## Docs site versions

- npm `latest` is 1.x (1.1.0). Released docs are the default version at the unprefixed paths (`/getting-started`, `/api/...`). The tree in `docs-site/docs` is unreleased 2.x and lives at `/next/...`. The host 308s `/1.x` and `/1.x/*` to the unprefixed paths. Do not add a docs redirect or an `index` doc for `/1.x`. The unreleased `docs/index.mdx` is only the `/next` stub described below; another index aimed at the unprefixed homepage would collide with `src/pages/index.tsx`.
- `docusaurus.config.ts`: `lastVersion: '1.x'`, `versions['1.x'].path: ''` (keep the empty string; `??` would otherwise ignore it), `versions['1.x'].label: 'v1.x'`, no banner and no `noIndex` on 1.x. `versions.current.path: 'next'`, `label: '2.x (next)'`, `banner: 'unreleased'`, `noIndex: true`.
- Homepage CTAs, footer Docs links, and navbar Docs/API point at the unprefixed 1.x URLs. The Docs/API items are `docSidebar` components swizzled to the latest version, so they stay on 1.x even while a `/next/` page is open. Do not set a site-wide `og:url`. `SiteMetadata` canonical and `og:url` are self-referencing, including on `/next/`. `/next/` stays `noindex, follow` (follow, not nofollow) via `DocVersionRoot`. The docs home canonical, `og:url`, hreflang, sitemap entry, and navbar logo/title href are `https://nuclearpasta.com/react-native-drax` with no trailing slash. `baseUrl` stays `/react-native-drax/`; do not strip it, or asset and doc routes break. `applyTrailingSlash` refuses to strip the base URL, so the home link uses `autoAddBaseUrl={false}`. `useAlternatePageUtils` only strips `baseUrl` when the pathname includes that trailing slash. On `/react-native-drax` (logo click, back/forward, or a host rewrite that drops the slash) it prefixes `baseUrl` again and the hreflang becomes `https://nuclearpasta.com/react-native-drax//react-native-drax`. `alternateHref` must collapse that doubled URL and the slashed home to the unslashed home. Other pages, including `/next`, keep the `createUrl` href.
- `docs/index.mdx` is only the `/next` version root. It redirects to `/next/getting-started` and is noindex because the current version is. Docusaurus treats that slug `/` doc as the version main doc, so the version dropdown rewrites that fallback to `getting-started`. On a real doc it still links to the same page in the other version. Do not add a versioned index for `/1.x`. Do not add another `docs/index.mdx` aimed at the unprefixed homepage — the custom page at `src/pages/index.tsx` already owns that URL.
- `createSitemapItems` drops `/next` and `/1.x`, and rewrites the homepage loc to drop the trailing slash. The sitemap lists the homepage and the released docs only.
- Every missing URL, including `/next/nope`, renders the same NotFound page as static `404.html`. `DocsRoot` must not keep the version shell for a path that has no exact doc: that shell makes `/next/*` hydrate as 2.x while `404.html` was rendered on the latest version (React #418/#423/#425) and leaves canonical, `og:url` and hreflang behind. Those three tags come only from `SiteMetadata`'s `<Head>` and are omitted when `isNotFoundLocation` is true, on the first render and after client navigation. `robots` and `googlebot` are `noindex`. The version dropdown shows v1.x when there is no active doc, matching `404.html`.
- Live demo canonical and the navbar Live Demo link are `https://nuclearpasta.com/react-native-drax/example` with no trailing slash.
- The example tab title is `react-native-drax — Live Demo` via `Head` in `example/app/(tabs)/_layout.tsx`. Keep the `Platform.OS === 'web'` guard: iOS `expo-router/head` calls `getStaticUrlFromExpoRouter` and throws in dev when the Expo config has no `expo-router` origin.
- Production `appendBaseUrl` still joins `experiments.baseUrl` with the index path `/` and `history.replaceState`s the address bar to `/react-native-drax/example/`. There is no app config for that; parsing accepts both URLs.
- Client navigation: Docusaurus `PendingNavigation` keeps the old route on screen until every chunk of the next route loads (a hung chunk only fails after webpack's 120s timeout), while `SiteMetadata` sits outside it. `src/clientModules/routeNavigation.ts` reloads the URL when a navigation has not rendered after 8s, and records the rendered location; `SiteMetadata` wraps its content in a react-router `<Route location>` with that location so canonical, robots and hreflang describe the page that is shown. Only navigations that change pathname or search arm the timer (not hash-only, same-page, or hydration). Docusaurus passes the previous router location (which may still be pending) to `onRouteUpdate`, so the watcher compares against the rendered route: a repeat click, `T#hash` or push of the pending target T keeps T's timer running from the first navigation; it is cleared only when T renders, or by a navigation to the rendered page or to another target (which starts its own timer). "Renders" means T's matched route components have loaded (`whenRouteComponentsLoaded`, matched like Docusaurus `preload.js`), not just `onRouteDidUpdate(T)`: PendingNavigation shares one `nextRouteHasLoaded` flag, so an earlier target finishing its preload commits T while T's chunks still load (blank page) and fires `onRouteDidUpdate(T)`. Do not use `window.docusaurus.preload` for this (it returns `false` once a path was preloaded). `check-stalled-navigation.cjs` drives the real `PendingNavigation`/`ClientLifecyclesDispatcher`/`preload` with real react-loadable routes to cover that race. Each target reloads at most once: `src/clientModules/stalledNavigation.js` (pure, checked by `scripts/check-stalled-navigation.cjs` in `test:docs-site`) claims a `drax:stalled-reload:<pathname+search>` sessionStorage entry before reloading and removes it when that URL renders. If the entry already exists, or sessionStorage is unavailable, it does not reload and Docusaurus' default applies. `react-router-config` / `react-router-dom` are Docusaurus transitives; declaring them in `docs-site/package.json` would change `yarn.lock`.
- `clientScreen` must render the same placeholder on the server and on the first web client render. Mount the lazy screen in an effect. A module-level `typeof window` branch (placeholder vs `Suspense`+`lazy`) is React hydration error #418. The example home passes `intro` so that placeholder includes `DemoIntro` (`role="heading"` renders `<h1>` on web, the intro text is a plain `<p>` on web and a `Text` on native, because React Native's `Role` type has no `paragraph`; only the intro placeholder uses the theme colours, the other demo routes keep the generic placeholder). The intro placeholder takes its colours from `useTheme()` (it renders inside `ThemeProvider`), not `useColorScheme()`: react-native-web's `useColorScheme` reads the system scheme in the first client render, while `ThemeProvider` hydrates with its light server snapshot, so a dark system gave dark text on the light background and markup that differed from the static HTML. The home screen renders the same component after hydration. Do not put the heading only in `+html.tsx` above `{children}` — that would show on every demo route.

## Debugging with Device Automation

### agent-device (preferred)

Workflow: `agent-device open <app>` → `agent-device snapshot -i` → interact via `@ref` → `agent-device close`

- **Snapshot**: `agent-device snapshot -i` (interactive-only, minimizes output). Always re-snapshot after navigation — refs invalidate on UI changes.
- **Interact**: `click @e1`, `fill @e2 "text"`, `scroll down 0.5`, `long-press @e3`
- **Find**: `find label "text" click` — semantic element lookup by label/text/role/id
- **Text input**: `fill` clears then types; `type` appends without clearing

### iOS Simulator MCP (fallback)

- **Screenshots**: `mcp__ios-simulator__screenshot` then `Read` the PNG
- **Coordinate-based interactions**: `ui_swipe`, `ui_tap` (point coordinates, not pixels). iPhone 17 Pro Max: 440x956pt. Divide screenshot pixels by 3 for @3x.
- **Accessibility tree**: `mcp__ios-simulator__ui_describe_all` for full screen, `ui_describe_point(x, y)` for specific element

### Simulating Drag-and-Drop

Drax uses `longPressDelay` (default 250ms) before activating drag.

- `agent-device long-press @ref` then `scroll` for drag gestures
- Fallback: `ui_swipe` with `duration=5` and `delta=1` via ios-simulator MCP for slow movement that triggers long-press then drag
- `ui_tap` with duration does long-press but lifts finger — does NOT become a drag
- For lists: vertical swipe may trigger FlatList scroll instead of drag — ask user if automated approach fails
- System cancel (e.g. app backgrounded mid-drag) must not drop: RNGH 3.x calls `onDeactivate({canceled:true})` then `onFinalize`. The compat layer passes `didSucceed` to both; `useDragGesture.onDeactivate` returns early on cancel, and `SortableContainer` restores the start order when the end event is `cancelled`.
- To reproduce a system cancel on the simulator: hold a drag (no Up), press Argent `button home`, wait ≥2s, then send Up. On the iOS 27 simulator, an Up sent less than ~1s after Home arrived before the app resigned active and RNGH reported a normal END (a real drop).
- Before the cancel fix, a cancelled list drag committed the reorder when the app stayed active (drop and cancel both returned the reordered snap target). When the app was backgrounded at the cancel, the list reverted instead (cause not established). Test cancels in the foreground too, not only via Home.
- In-app cancel without HID: call the item's `GestureDetector.props.gesture.detectorCallbacks.jsEventHandler` (via `debugger-evaluate`) with UNDETERMINED→BEGAN→ACTIVE, updates, then ACTIVE→CANCELLED. RNGH sets `canceled` from the CANCELLED/FAILED state.


Other: 

- Remember to always update this file ( CLAUDE.MD ) with your findings
- **NEVER use `CI=1`** when running Metro/Expo. It breaks interactive mode. Just use `yarn start` or `npx expo start` directly.