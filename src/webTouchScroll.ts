import { Platform } from 'react-native';

interface TouchLikeEvent {
  preventDefault: () => void;
  touches: ArrayLike<unknown>;
}
type Listener = (e: TouchLikeEvent) => void;
interface WebWindow {
  addEventListener: (type: 'touchmove' | 'touchstart', listener: Listener, options: { passive: boolean }) => void;
  removeEventListener: (type: 'touchmove' | 'touchstart', listener: Listener) => void;
}

// Providers with a drag in flight. Several providers can share a page.
const owners = new Set<object>();

const preventTouchScroll: Listener = (e) => e.preventDefault();

// A touch sequence that starts with a single finger means no touch drag is
// still in flight. Release blocks whose drag never ended (the dragged view
// unmounted mid-drag, so handleDragEnd never ran).
const releaseStaleBlocks: Listener = (e) => {
  if (e.touches.length > 1) return;
  owners.clear();
  syncListeners();
};

const syncListeners = () => {
  const win = (globalThis as { window?: WebWindow }).window;
  if (!win) return;
  if (owners.size > 0) {
    win.addEventListener('touchmove', preventTouchScroll, { passive: false });
    win.addEventListener('touchstart', releaseStaleBlocks, { passive: true });
  } else {
    win.removeEventListener('touchmove', preventTouchScroll);
    win.removeEventListener('touchstart', releaseStaleBlocks);
  }
};

/**
 * Web: while a drag is active, cancel the browser's touch scroll.
 * Draggables keep touch-action pan-y/pan-x so a swipe still scrolls before
 * the long-press. Without this, Chromium takes the first move after the
 * long-press as a scroll and sends pointercancel, ending the drag.
 * A touchmove is cancelable until the browser starts scrolling. No-op on native.
 * `owner` is the provider; scroll stays blocked while any owner has a drag.
 */
export const setWebTouchScrollBlocked = (owner: object, blocked: boolean) => {
  if (Platform.OS !== 'web') return;
  if (blocked) owners.add(owner);
  else owners.delete(owner);
  syncListeners();
};
