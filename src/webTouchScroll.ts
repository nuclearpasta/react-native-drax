import { Platform } from 'react-native';

interface CancelableEvent {
  preventDefault: () => void;
}
interface WebWindow {
  addEventListener: (type: 'touchmove', listener: (e: CancelableEvent) => void, options: { passive: false }) => void;
  removeEventListener: (type: 'touchmove', listener: (e: CancelableEvent) => void) => void;
}

const preventTouchScroll = (e: CancelableEvent) => e.preventDefault();

/**
 * Web: while a drag is active, cancel the browser's touch scroll.
 * Draggables keep touch-action pan-y/pan-x so a swipe still scrolls before
 * the long-press. Without this, Chromium takes the first move after the
 * long-press as a scroll and sends pointercancel, ending the drag.
 * A touchmove is cancelable until the browser starts scrolling. No-op on native.
 */
export const setWebTouchScrollBlocked = (blocked: boolean) => {
  if (Platform.OS !== 'web') return;
  const win = (globalThis as { window?: WebWindow }).window;
  if (!win) return;
  if (blocked) win.addEventListener('touchmove', preventTouchScroll, { passive: false });
  else win.removeEventListener('touchmove', preventTouchScroll);
};
