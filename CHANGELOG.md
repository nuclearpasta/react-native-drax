# Changelog
All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

Changes marked as (BREAKING) may break your app logic. Changes marked as (BREAKING-TS) may break your app logic if you are explicitly using Drax's exported TypeScript type definitions in your code.

## [Unreleased]

## [1.2.0] - 2026-12-18

### Added

- (BREAKING-TS) `collisionAlgorithm: 'touch'` on receiving/monitoring `DraxView`s: hit-tests at the finger instead of the hover view's center, so the receiver under the touch point receives wherever the item was grabbed (the 0.x behavior). The default `'center'` is unchanged. `CollisionAlgorithm` gains a `'touch'` member, so an exhaustive `switch` over it needs a new case (#282, #335)
- `dragTouchPosition` on drag end event data (`onDragEnd`, `onDragDrop`, `onReceiveDragDrop`, `onMonitorDragEnd`, `onMonitorDragDrop`, cancelled `onReceiveDragExit`): the finger position at release, relative to the `DraxProvider` root view. `dragAbsolutePosition` is unchanged (#282, #335)
- **Auto-scroll config**: `autoScrollEnabled` (default `true`) and `autoScrollInitialDelay` (ms in the edge band before the first jump, default `0`) on `DraxScrollView`, `useSortableList` and `DraxList`. `DraxList` now forwards all auto-scroll props to `useSortableList` (#326).
- **`draggedItemStyle`** on `DraxList` and `useSortableList`: style of the dragged row's in-list placeholder while its hover copy moves (default `{ opacity: 0 }`). Pass `{ opacity: 0.2 }` for a faint placeholder like 0.11. The placeholder stays at its pickup slot while the finger is down and moves to the target slot on release. Use visual props only (no layout props) (#344).
- **Render payload**: `DraxRenderContentProps.payload` (`dragPayload ?? payload`, the value drag events carry as `dragged.payload`) is passed to `renderContent` and `renderHoverContent`. Sortable rows include `item`, `index` and `originalIndex` (#349).
- **`autoScrollForeignDrags`** on `DraxList` and `useSortableList` (default `true`): a foreign drag hovering near a list's edge auto-scrolls it, as in 0.11. Set `false` (for example on a bank that only gives items away) to auto-scroll only for the list's own rows and board transfers (#351)
- Restored `absoluteMeasurements`, `hoverMeasurements` and `draggedParentId` on drag event data (#328)
- **`onExternalDrop`** on `DraxList` and `useSortableList` (opt-in): fires when a foreign view (not one of the list's rows, not a board transfer) is dropped inside the list, with the `toIndex` (0..`data.length`) where it would insert. The list does not change `data`; insert the item yourself. Not called on cancel (#333)

### Changed

- (BREAKING-TS) `DraxContextValue.rootViewRef` is now a Reanimated `AnimatedRef<View>` instead of `{ current: HostInstance | null }`, so the root view can be measured on the UI thread at drag start. `.current` still holds the host view (#319).
- `autoScrollIntervalLength` is now honoured by `DraxScrollView` and sortable lists (it was ignored and the interval was fixed at 250 ms) (#326).
- Peer dependency ranges now match what Drax supports: `react` >=19.0.0 (was >=18.0.0) and `react-native` >=0.78.0 (was >=0.68.0), the versions Reanimated 4 already requires. `react-native-worklets` >=0.3.0 is listed as an optional peer. `react-native-reanimated` ^4.0.0 and `react-native-gesture-handler` >=2.0.0 are unchanged. Gesture Handler 3.3.0 and later is supported (was the 3.0.0-beta.2 pin): since 3.0.0-beta.3 every drop was finalized as a cancel, so cross-container drops snapped back. The example app now uses 3.3.0, the version Expo SDK 58 pins (#306, #309, #320)
- (BREAKING) Sortable lists (not board columns) fire `onReorder` at release, as 0.11 did, instead of about 350 ms later after the snap animation. The rows still move to their new positions in the list's render at snap end, so `renderItem`'s `info.index` reflects the pre-drop order until the snap ends. Number rows from your own data (for example `data.indexOf(item)`), not from `info.index`. A drag that starts during the previous drop's snap no longer has the parent's echo applied under it (the new drag started from a mix of the old and new order and dropped in the wrong slot), and a drag that starts just after the drop's rows settle no longer measures the first row mid-animation (its slots were off by rows) (#348).
- A foreign drag over a sortable list (a `DraxView`, or an item from a list outside its board) no longer tracks slots, fires `onDragPositionChange` or shows the drop indicator. It still auto-scrolls the list, as in 0.11, unless `autoScrollForeignDrags` is `false`. Board columns still react to items from other columns of the same board (#326, #337, #351).
- Behaviour change: receivers are clipped to their parents' visible area again, as in 0.11. A receiver inside a parent view or list (e.g. a list row scrolled out of view) no longer gets drops outside that parent's visible area, so a drop on a view next to an auto-scrolled list reaches that view instead of a hidden row. The `contain` hit test now needs the receiver's visible part to contain the dragged view's whole rect (#350).
- (BREAKING) Sortable lists test the auto-scroll edge band at the finger, as 0.11 did, instead of at the hover's centre. Picking up a row that is cut off at the list edge by its visible part no longer starts auto-scrolling. The other way round, when the list is scrolled, grabbing a fully visible edge row near its outer edge now auto-scrolls once the finger moves 5 px, as 0.11 did. `DraxScrollView` and the `monitorOffset` / `monitorOffsetRatio` event fields are unchanged (#346).
- A foreign drag over a sortable list that has `onExternalDrop` opens a gap where it would drop, as 0.11 did: the rows from that index on slide aside by the dragged view's size, and a drop snaps into that gap at `toIndex` instead of onto the receiving row's centre. The gap index is the `toIndex` that `onExternalDrop` gets: an index into the `data` array, hidden (zero-size) rows included, so `data.splice(toIndex, 0, item)` lands where the gap was. It opens only while one of the list's rows is the receiver, so rows that refuse the drag (`receptive`, `dynamicReceptiveCallback`) open none. Lists only, not grids. The gap closes on exit, release and cancel (#351, #352).
- Sortable lists decide auto-scroll before the 5 px jitter guard, so an edge drag scrolls without waiting for a 5 px move, as in 0.11. The guard still holds back reorders (#351).
- Behaviour change (web): touch drag works in Chromium mobile browsers. Once a drag activates, a non-passive `touchmove` listener cancels the browser's scroll until the drag ends; before, the browser took the first move after the long-press as a scroll (`touch-action: pan-y`/`pan-x`) and sent `pointercancel`, so the drag never started. A draggable `DraxView` with `longPressDelay` 0 (the `DraxView` default) now gets `touch-action: none`, since its drag activates on the first move, so a swipe that starts on it no longer scrolls the page. Set a `longPressDelay` (for example 250, the sortable default) to keep swipe-to-scroll on it: long-press draggables keep `pan-y`/`pan-x` and a swipe that moves before the long-press still scrolls. Receivers and monitors keep `pan-y` (#381).
- Example app upgraded to Expo SDK 58 (RN 0.88) (#320)
- Example web: `?embed=1` hides the header and source/docs links so the docs site can iframe a demo; MaterialCommunityIcons is replaced by a 20-glyph subset font; hashed `_expo/static` and `assets` files are cached for a year (#380)
- Example web: the reorderable-list animation preset chips wrap at 375/390 px widths, so the page no longer scrolls horizontally (#382)
- Prerelease tags publish to npm with `--tag next` and create a GitHub release with `--prerelease --latest=false` (#362)
- Docs site: self-hosts Google Fonts to cut mobile LCP (#361); removes unused `@docusaurus/plugin-ideal-image` (#357); lockfile security bumps including path-to-regexp, svgo and ws (#355); forces tinypool 2.1.2 for `@docusaurus/core` and requires Node 20+ (#356); scopes js-yaml resolutions to docs-site-only parents (#358)
- The npm package now ships `MIGRATION.md` and `CHANGELOG.md` (#338)

### Fixed

- Foreign-drop `toIndex` and gap on a single-column list with hidden (zero-size) rows: use each row's measured position instead of the uniform-slot path, so a drop after several hidden rows no longer lands one visible slot early (#351)
- Foreign gap after an unechoed `onReorder`: map the data `toIndex` through `committedOrder` (`order.indexOf(toIndex)`) so the gap opens where the insert will land, not at the raw display index (#351)
- Foreign gap height when no two neighbouring data rows are both visible: fall back to the gap between successive visible rows by position (#351, #352)
- Sortable lists: a drag whose row unmounts mid-drag (a virtualized list auto-scrolling it out of its render window) now ends as a cancel: `onDragEnd` fires with `cancelled: true`, autoscroll stops and the hover snaps back. Before, the drag never ended, autoscroll ran on and the next drag committed nothing. With a small `windowSize` this can cancel a long autoscroll drag while the finger is still down; raise `windowSize` to keep the dragged row mounted (#363)
- Sortable lists: own-list reorder works again in long, virtualized lists (as in 0.11). Slot detection, neighbour shifts, the snap target and the committed order used to give up while any row was unmeasured, and FlatList never measures rows outside its render window, so a drag in a long list never moved. Single-column lists now use only the measured rows; past the last measured row the slot clamps to it. Grids still need every row measured (#375)
- A drag cancelled by the system (for example the app going to the background, or the gesture being interrupted mid-drag) is no longer treated as a drop. Drop callbacks (`onDragDrop`, `onReceiveDragDrop`, `onMonitorDragDrop`) no longer fire for it; the end callbacks fire once with `cancelled: true`, and a sortable list restores its start order instead of committing the reorder (#308)
- Drag handles: the hover no longer jumps to the handle's position on pickup, and no longer lands one slot off when a `dragHandle` sortable item with permanent shifts is grabbed by its `DraxHandle` (#305, #319)
- Web: the root offset is re-measured at drag start, so a `DraxProvider` inside a scrolled container no longer offsets the hover (#305, #319)
- Repeated drags no longer freeze the UI for seconds: drag updates only reach the JS thread when the receiver or monitors change or a continuous callback needs them, and a drop no longer waits behind a backlog of drag-over work (#343)
- Sortable lists: when `data` changes from outside while a row is dragged (for example a quick second drop), the row's pending move is dropped. The drag stays active, but its drop is a cancel: the row snaps back to its own slot, with no `onReorder`. Before, `onReorder` got the old order mapped onto the new data, so an item was lost. A new array with the same keys (a refetch) doesn't count as a change, and rows already slid aside stay put. Rows are no longer measured with their in-flight shift (a refetch mid-drag dropped the row one slot short, and the drag after a drop could start at the wrong slot). The first row of a FlatList is measured by layout, so a quick second drag after the parent echoed `onReorder` no longer starts at the wrong slot with the rows collapsed (#347).
- Gesture Handler v3: the first long-press after `draggable` flips from `false` to `true` now starts a drag; `draggable` and `longPressDelay` changes reach the pan handler in the same render (#267)
- Sortable lists with a controlled parent: a long press that starts just after a drop (during the snap, or in the moment after it while the rows move to their new cells) now drags the row under the finger. Before, it could drag the row that the parent's echo then rendered in the pressed cell (pressed B, dragged C) (#378)
- Web: a mouse press that starts just after a drop now drags the row under the pointer. Before, a quick mouse re-press was hit-tested on the old layout and could lift a different row once the list finished moving (#405, fixes #388)
- Sortable lists and grids: a quick re-press right after a drop (about 0.3 s) no longer drags the tile one slot past the target (#404, fixes #393)
- Published typings no longer include declarations tagged `@internal` (`onGestureBegin`, `DraxGestureBeginEvent`, `useDragGesture`; added in #378 after 1.2.0-rc.3 and never shipped). No runtime or public API change (#401, closes #394)
- A cancelled drag (e.g. `draggable` set to `false` mid-drag) no longer reorders a sortable list: drag updates that reach JS after the drag ended are ignored (#336)
- Sortable lists: a row that crosses a neighbour and then leaves its list no longer reorders the list when it is released on another receiver, or over nothing more than 100 pt outside the list (the monitor hit-test padding, `MONITOR_HIT_TEST_PADDING` in `src/math.ts`). Leaving the list undoes the pending move and the neighbours slide back, as in 0.11; a row brought back in moves from its start slot again. A release over nothing within that 100 pt padding still counts as a drop in the list (the row takes its last hovered slot and `onReorder` fires), as before. Board columns are unchanged (#345).
- Foreign drops on a sortable list are indexed at the hover centre, and a drop below the last row appends (#333)
- Sortable lists flush visual order after a drop on iOS and Android too, so rows move to their real layout order instead of staying shifted by transforms (touches on a shifted row's `DraxHandle` or buttons missed). The flush runs only on the latest parent echo and after a cancelled drag, never mid-drag (#304, #310, #334)
- Sortable lists: a drop always commits the reorder and fires `onReorder` when the list's owner re-rendered during the drag; before, the item could snap back with no `onReorder` (#325)
- Sortable lists: row measurements no longer read a stale shift or scroll offset on the JS thread, and the "Reading from `value` during component render" warning is gone (#327)
- A drag cancelled over a receiver now fires `onReceiveDragExit` with `cancelled: true` on that receiver (it got only `onReceiveSnapEnd`) (#318)
- Sortable lists finalize the previous drag when a new one starts mid-snap (#329)
- Nested providers: dragging an item that contains a `DraxHandle` inside a `DraxProvider` nested in an outer `DraxView dragHandle` no longer crashes Gesture Handler ("Using the same gesture instance across multiple GestureDetectors"). The hover copy's `DraxHandle` renders as a plain view (#303)
- React Native 0.85+: the hover layer overlays the provider again instead of rendering below its children, since `StyleSheet.absoluteFillObject` (removed in RN 0.85) is replaced by `StyleSheet.absoluteFill` (#302)
- Example web demo: Expo 58 `+html.tsx` now renders server document head and body nodes, so the production demo loads again (#360)

## [1.1.0] - 2026-03-23

### Added

- **Mixed-size grid support**: `getItemSpan` prop on `useSortableList` / `DraxList` — return `{ colSpan, rowSpan }` per item for variable-width/height sortable grids
- **`packGrid` utility**: bin-packing algorithm that places items left-to-right, top-to-bottom into a 2D occupancy grid — exported from `react-native-drax` for computing grid positions in render functions
- **ScrollView auto-scroll**: `SortableContainer` now supports `ScrollView` in addition to `FlatList` / `FlashList` / `LegendList` for auto-scrolling during drag
- **Hover position reset**: hover content now strips positioning styles (`position`, `left`, `top`, `right`, `bottom`) and margins — prevents double-displacement when items use `position: 'absolute'` with offsets

### Fixed

- npm homepage now correctly points to the documentation site
- Color drag-drop example: centered snap alignment on drop

### Changed

- Updated branding to NuclearPasta across docs site and example app (logos, favicons, social cards)
- Example app now includes 11 screens (added mixed-size grid example)
- Corrected Reanimated and Gesture Handler version numbers in documentation comparison tables

## [1.0.0] - 2026-03-20

Complete rewrite of the library. This is a major release with breaking changes from all prior versions.

### Architecture

- Rewritten on **Reanimated 4** and **Gesture Handler 3** (beta)
- **UI-thread-first** architecture: spatial index worklet for hit-testing, SharedValues split by update frequency
- **New Architecture (Fabric)** compatible
- **Web** platform support
- Single `HoverLayer`, per-view gesture handlers
- Gesture Handler v2 supported via compatibility layer (v3 recommended for best performance)

### Added

- **List-agnostic sortable API**: `useSortableList` hook + `SortableContainer` + `SortableItem` composable primitives — works with FlatList, FlashList, LegendList, or any list component
- **`DraxList`** convenience wrapper: list-agnostic sortable list with `component` prop to swap list implementations
- **Cross-container sortable** (experimental): `useSortableBoard` + `SortableBoardContainer` for cross-list reorder patterns
- **Drag handles**: `DraxHandle` component + `dragHandle` prop — only the handle area starts a drag
- **Drag bounds**: `dragBoundsRef` prop constrains drags within a boundary view
- **Collision algorithms**: `collisionAlgorithm` prop — `'center'` (default), `'intersect'`, `'contain'`
- **Drop zone acceptance**: `acceptsDrag` convenience prop + `dynamicReceptiveCallback` for conditional drop acceptance
- **Hover styles**: 5 hover-specific style props — `hoverStyle`, `hoverDraggingStyle`, `hoverDraggingWithReceiverStyle`, `hoverDraggingWithoutReceiverStyle`, `hoverDragReleasedStyle`
- **Snap alignment**: `snapToAlignment()` utility for 9-point alignment within receivers
- **Animation presets**: `'default'`, `'spring'`, `'gentle'`, `'snappy'`, `'none'` — plus custom spring/timing config
- **Continuous drag callbacks**: `onDrag`, `onDragOver`, `onReceiveDragOver` fire every gesture frame
- **Accessibility**: auto-generated `accessibilityLabel`/`accessibilityHint` on sortable items, `useReducedMotion()` support
- **Namespace API**: `import { Drax } from 'react-native-drax'` for `Drax.View`, `Drax.Provider`, etc.
- **Drop indicator support**: `renderDropIndicator` prop on `SortableContainer`
- **Insert + swap** reorder strategies
- 10 example screens in the bundled Expo Router example app

### Changed

- (BREAKING) Peer dependency: `react-native-reanimated ^4.0.0` required
- (BREAKING) Peer dependency: `react-native-gesture-handler >=2.0.0` required (v3 recommended)
- (BREAKING) Peer dependency: `react >=18.0.0` required
- (BREAKING) `DraxList` is completely new — list-agnostic wrapper using the new sortable architecture
- (BREAKING) `dynamicReceptiveCallback` signature changed: receives `draggedPayload` parameter

### Removed

- (BREAKING) Old `DraxList` component (v0.10.x API with `renderItemContent`/`renderHoverContent` and v0.11.0-alpha API with `renderItem(info, itemProps)`)
- (BREAKING) `DraxListItem` component — replaced by `SortableItem`
- (BREAKING) All legacy list types: `DraxListProps` (old), `DraxListItemProps`, `DraxListDraggedItemData`, `DraxListOnItemDragStartEventData`, `DraxListOnItemDragPositionChangeEventData`, `DraxListOnItemDragEndEventData`, `DraxListOnItemReorderEventData`, `DraxListRenderItemContent`, `DraxListRenderItemHoverContent`, `DraxListOnItemReorder`

## [0.10.3] - 2022-09-06

### Fixed
- Fix clipping sizes to properly take position into account (#151) - Thank you @FrancoisDupayrat!

## [0.10.2] - 2022-06-10

### Added
- Allow overriding style of DraxProvider (#136)

## [0.10.1] - 2022-06-10

### Changed
- Bump ansi-regex from 4.1.0 to 4.1.1 (dependabot)
- Bump async from 2.6.3 to 2.6.4 (dependabot)
- Bump cross-fetch from 3.1.4 to 3.1.5 (dependabot)
- Bump minimist from 1.2.5 to 1.2.6 (dependabot)
- Bump plist from 3.0.2 to 3.0.5 (dependabot)
- Bump simple-plist from 1.1.1 to 1.3.1 (dependabot)

## [0.10.0] - 2022-06-10

### Changed
- (BREAKING) Update requirement from RN 0.62 to RN 0.65
- (BREAKING-TS) Remove Animated ViewStyle types which were needed as a workaround before

### Fixed
- (BREAKING) Stop using removeListener method which was deprecated in RN 0.65 (#125)

## [0.9.3] - 2021-12-14

### Fixed
- Fixed typo-based math error in auto-scroll logic (#126)

## [0.9.2] - 2021-12-08

### Fixed
- Fixed typo-based math error in view measurement clipping logic (#124)

## [0.9.1] - 2021-11-03

### Changed
- Apply `DraxScrollView`'s style to outer `DraxView` instead of inner `ScrollView` (#119)
- Upgraded tmpl from 1.0.4 to 1.0.5 (dependabot)

## [0.9.0] - 2021-11-03

### Added
- Forward underlying `ScrollView` ref in `DraxScrollView` (#117)
- Forward underlying `FlatList` ref in `DraxList` (#118)

### Changed
- Apply `DraxScrollView`'s style to outer `DraxView` instead of inner `ScrollView` (#119)
- Elaborated on state of library and contributions in README

## [0.8.2] - 2021-09-07

### Added
- Added `longPressDelay` prop to `DraxList` to override default (#59)

### Changed
- Upgraded path-parse from 1.0.6 to 1.0.7 (dependabot)

## [0.8.1] - 2021-08-02

### Changed
- Small change to `DraxList` ref array allocations to account for race conditions in registration/measurement causing shifts array to become wrong length (#103)
- Upgraded devDependency react-native from ^0.64.0 to ^0.64.1 for security alert

## [0.8.0] - 2021-04-29

### Changed
- (BREAKING) Rename `useDrax` to `useDraxContext`
- Simplify DraxList rendering because Drax ids cannot be empty since 0.7.0
- Bump y18n from 4.0.0 to 4.0.3 (dependabot)
- (BREAKING-TS) Update `hover*Style` props to not include layout-related keys, to reflect reality
- Merge hover view translate transform with any transform value specified in `hover*Style` props rather than replacing (#35)
- Upgraded devDependency @types/node from ^14.11.8 to ^14.14.43
- Upgraded devDependency @types/react-native from ^0.63.25 to ^0.64.4
- Upgraded devDependency @typescript-eslint/eslint-plugin from ^4.4.0 to ^4.22.0
- Upgraded devDependency @typescript-eslint/parser from ^4.4.0 to ^4.22.0
- Upgraded devDependency eslint from ^7.10.0 to ^7.25.0
- Upgraded devDependency eslint-config-airbnb-typescript from ^11.0.0 to ^12.3.1
- Upgraded devDependency eslint-plugin-jsx-a11y from ^6.3.1 to ^6.4.1
- Upgraded devDependency eslint-plugin-react from ^7.21.3 to ^7.23.2
- Upgraded devDependency eslint-plugin-react-hooks from ^4.1.2 to ^4.2.0
- Upgraded devDependency react from ^16.13.1 to ^17.0.2
- Upgraded devDependency react-native from ^0.63.3 to ^0.64.0
- Upgraded devDependency typescript from ^4.0.3 to ^4.2.4
- Removed type workaround for `LongPressGestureHandlerGestureEvent`

### Fixed
- Honor `onScroll` prop of `DraxList` (#63)

### Added
- Added `itemsDraggable` prop to `DraxList` to allow explicitly disabling dragging of all items (#62)
- Added `lockDragXPosition` and `lockDragYPositon` props to `DraxView` to allow locking drags to an axis (#65)
- Added `lockItemDragsToMainAxis` prop to `DraxList` to allow locking dragged items to the main axis of a list (#65)
- Added `flatListStyle` prop to `DraxList` to allow styling of underlying `FlatList` (#40)
- Added `viewPropsExtrator` prop to `DraxList` to allow overriding `DraxView` props for specific items (#92)

## [0.7.2] - 2020-10-13

### Changed
- Upgraded node-fetch indirect dependency from 2.6.0 to 2.6.1 for security

## [0.7.1] - 2020-10-12

### Changed
- Upgraded lodash dependency from 4.17.15 to 4.17.19 for security

## [0.7.0] - 2020-10-12

### Fixed
- (BREAKING) Stop calling getNode on Animated.View; requires React Native >=0.62.0 (#54)
- Fixed various newly uncovered warnings/errors due to upgrades

### Changed
- Changed internal logic so that views never have empty Drax ids even for a moment
- Moved useDrax into hooks directory
- (BREAKING) Changed peerDependency react-native from * to >=0.62.0
- (BREAKING) Changed peerDependency react-native-gesture-handler from ^1.5.0 to >=1.8.0
- Removed dependency uuid
- Removed devDependency @types/uuid
- Removed devDependency @types/react
- Removed devDependency @babel/core
- Removed devDependency @babel/runtime
- Removed devDependency hoist-non-react-statics
- Upgraded devDependency @types/node from ^14.0.5 to ^14.11.8
- Upgraded devDependency @types/react-native from ^0.60.25 to ^0.63.25
- Upgraded devDependency react from ^16.9.0 to ^16.13.1
- Upgraded devDependency react-native from ^0.62.2 to ^0.63.3
- Upgraded devDependency typescript from ^3.7.2 to ^4.0.3
- Upgraded devDependency eslint from ^6.7.0 to ^7.10.0
- Upgraded devDependency @typescript-eslint/eslint-plugin from ^2.8.0 to ^4.4.0
- Upgraded devDependency @typescript-eslint/parser from ^2.8.0 to ^4.4.0
- Upgraded devDependency eslint-config-airbnb-typescript from ^6.3.0 to ^11.0.0
- Upgraded devDependency eslint-plugin-import from ^2.18.2 to ^2.22.1
- Upgraded devDependency eslint-plugin-jsx-a11y from ^6.2.3 to ^6.3.1
- Upgraded devDependency eslint-plugin-react from ^7.16.0 to ^7.21.3
- Upgraded devDependency eslint-plugin-react-hooks from ^2.3.0 to ^4.1.2
- Upgraded devDependency eslint-plugin-react-native from ^3.8.1 to ^3.10.0
- Upgraded devDependency react-native-gesture-handler from ^1.5.0 to ^1.8.0
- Changed TypeScript output directory from lib to build

### Added
- Added lint script to package.json

## [0.6.0] - 2020-06-16
### Changed
- Speed up dragging animation to be at least 60fps (#29)

### Fixed
- Implement `onMonitorDragStart` in DraxView (#22)
- Fix regression with DraxList reorder item snapback position (#46)

### Added
- New DraxList item drag lifecycle callbacks: `onItemDragStart`, `onItemDragPositionChange`, `onItemDragEnd` (#25)
- New DraxView prop `snapbackAnimator` for custom snapback animations (#28)

## [0.5.5] - 2020-06-09
### Changed
- Bump devDependency react-native to 0.62 to address logkitty vulnerability (dependabot; #30)

## [0.5.4] - 2020-06-09
### Changed
- Fixed bug with DraxList item shift values when dragging outside list (#27)

## [0.5.3] - 2020-05-23
### Added
- Added devDependency @types/node@^14.0.5

### Changed
- Bump library versions (dependabot)

## [0.5.2] - 2020-03-16
### Changed
- Bump minimist from 1.2.0 to 1.2.5 (dependabot)

## [0.5.1] - 2020-03-16
### Changed
- Bump acorn from 7.1.0 to 7.1.1 (dependabot)

## [0.5.0] - 2020-01-28
### Added
- Added .editorconfig file to render tabs with indent size 4 on GitHub
- (BREAKING-TS) Drag/drop lifecycle events include supplemental data such as dragOffset/grabOffset (#17)
- Added explanation of BREAKING and BREAKING-TS to changelog.
- (BREAKING-TS) Add `dragTranslation` and `dragTranslationRatio` to drag/drop lifecycle event payloads and view states (#23)

### Changed
- (BREAKING) All `Animated.ValueXY`s except `hoverPosition` are now `Position`s (#18)
- (BREAKING) Drag/drop lifecycle event payloads have been unified for consistency (#20)
- (BREAKING) Renamed `screenPosition` to `dragAbsolutePosition` (#19)

### Fixed
- Improved `isPosition` logic to avoid potential TypeErrors
- Call `onMonitorDragEnd` even if drag is not cancelled (#21)

## [0.4.2] - 2020-01-23
### Added
- Added `onSnapbackEnd` property to DraxView (#16)

## [0.4.1] - 2020-01-22
### Added
- Include relative position data in receiver objects for non-receiver events (#15)
- Added screenshots to README
- Created initial CHANGELOG

### Fixed
- Fixed documentation typos

## [0.4.0] - 2020-01-13
### Added
- Added Basic Usage and Caveats to README
- Added link to example project to README

### Changed
- (BREAKING) Changed default `longPressDelay` from 250ms to 0ms for DraxView (#11)
- Updated copyright year range

## [0.3.6] - 2020-01-12
### Fixed
- Fixed problem with view measurements after Dimensions change (#9)

## [0.3.5] - 2020-01-12
### Fixed
- DraxProvider now respects parent padding (#10)

*(More history to be added later?)*

[Unreleased]: https://github.com/nuclearpasta/react-native-drax/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/nuclearpasta/react-native-drax/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/nuclearpasta/react-native-drax/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/nuclearpasta/react-native-drax/compare/v0.10.3...v1.0.0
[0.10.3]: https://github.com/nuclearpasta/react-native-drax/compare/v0.10.2...v0.10.3
[0.10.2]: https://github.com/nuclearpasta/react-native-drax/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/nuclearpasta/react-native-drax/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/nuclearpasta/react-native-drax/compare/v0.9.3...v0.10.0
[0.9.3]: https://github.com/nuclearpasta/react-native-drax/compare/v0.9.2...v0.9.3
[0.9.2]: https://github.com/nuclearpasta/react-native-drax/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/nuclearpasta/react-native-drax/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/nuclearpasta/react-native-drax/compare/v0.8.2...v0.9.0
[0.8.2]: https://github.com/nuclearpasta/react-native-drax/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/nuclearpasta/react-native-drax/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/nuclearpasta/react-native-drax/compare/v0.7.2...v0.8.0
[0.7.2]: https://github.com/nuclearpasta/react-native-drax/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/nuclearpasta/react-native-drax/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/nuclearpasta/react-native-drax/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/nuclearpasta/react-native-drax/compare/v0.5.5...v0.6.0
[0.5.5]: https://github.com/nuclearpasta/react-native-drax/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/nuclearpasta/react-native-drax/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/nuclearpasta/react-native-drax/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/nuclearpasta/react-native-drax/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/nuclearpasta/react-native-drax/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/nuclearpasta/react-native-drax/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/nuclearpasta/react-native-drax/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/nuclearpasta/react-native-drax/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/nuclearpasta/react-native-drax/compare/v0.3.6...v0.4.0
[0.3.6]: https://github.com/nuclearpasta/react-native-drax/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/nuclearpasta/react-native-drax/compare/v0.3.4...v0.3.5
