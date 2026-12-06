/**
 * Re-export PanGesture from RNGH — resolves to the correct type per installed version:
 * - v3: SingleGesture<PanHandlerData, PanGestureInternalProperties>
 * - v2: PanGesture class extending ContinousBaseGesture
 */
export type { PanGesture as DraxPanGesture } from 'react-native-gesture-handler';

/** Minimal event shape — only the fields Drax uses (present in both v2 and v3). */
export interface DraxPanEvent {
  x: number;
  y: number;
  absoluteX: number;
  absoluteY: number;
  /** RNGH PointerType: 0 touch, 1 stylus, 2 mouse. */
  pointerType?: number;
  /** RNGH 3.0.0-beta.3+ end events (onDeactivate/onFinalize): true when the
   *  gesture was cancelled or failed. Absent on v2 and earlier v3 betas. */
  canceled?: boolean;
}

/** Config for the version-agnostic pan gesture hook. */
export interface DraxPanGestureConfig {
  /** Plain values, not SharedValues: RNGH must see them in the render where
   *  they change, so the first touch after a flip uses them (#267). */
  enabled: boolean;
  longPressDelay: number;
  maxPointers: number;
  shouldCancelWhenOutside: boolean;
  /** Web: CSS touch-action for the gesture view. Set to 'pan-y' or 'pan-x'
   *  to allow native scrolling before the long-press activates. */
  touchAction?: string;
  /** Fail the gesture if finger moves more than this distance during activation.
   *  Prevents accidental drags when the user is trying to scroll. */
  failOffsetX?: number | [number, number];
  failOffsetY?: number | [number, number];
  /** Called when the gesture begins (touch down on the view, before any
   *  activation). Event x/y are relative to the view as drawn on the frame
   *  Gesture Handler hit-tested. */
  onBegin?: (event: DraxPanEvent) => void;
  onActivate: (event: DraxPanEvent) => void;
  onUpdate: (event: DraxPanEvent) => void;
  /** Called when an active gesture ends. `didSucceed` is false when the
   *  system cancelled it (e.g. the app went to the background mid-drag). */
  onDeactivate: (event: DraxPanEvent, didSucceed: boolean) => void;
  /** `didSucceed` is normalized across RNGH versions by the compat layer; do not read `event.canceled` here (RNGH PR #3887: https://github.com/software-mansion/react-native-gesture-handler/pull/3887). */
  onFinalize: (event: DraxPanEvent, didSucceed: boolean) => void;
}
