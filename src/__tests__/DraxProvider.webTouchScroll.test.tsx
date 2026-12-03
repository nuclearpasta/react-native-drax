import { act } from 'react';
import type { ReactNode } from 'react';
import { Platform } from 'react-native';
import { create } from 'react-test-renderer';

import type { DraxInternalContextValue } from '../DraxContext';
import { DraxProvider } from '../DraxProvider';
import { useDraxInternalContext } from '../hooks/useDraxContext';

jest.mock('react-native-reanimated', () => {
  const { useState: useStateMock } = jest.requireActual('react');
  return {
    useSharedValue: <T,>(value: T) => useStateMock(() => ({ value }))[0],
    useAnimatedRef: () => useStateMock(() => ({ current: null }))[0],
    withDelay: jest.fn(),
    withTiming: jest.fn(),
  };
});
jest.mock('react-native-worklets', () => ({
  runOnJS: (fn: (...args: unknown[]) => unknown) => fn,
  runOnUI: (fn: (...args: unknown[]) => unknown) => fn,
}));
jest.mock('../HoverLayer', () => ({ HoverLayer: () => null }));

// Unmounting one provider mid-drag must not release another provider's
// web touch-scroll block (the window touchmove listener is shared).
describe('DraxProvider web touch scroll', () => {
  const nativeOS = Platform.OS;
  const g = globalThis as { window?: unknown };
  const nativeWindow = g.window;
  afterEach(() => {
    Platform.OS = nativeOS;
    g.window = nativeWindow;
  });

  const touchmovePrevented = () => {
    const e = new Event('touchmove', { cancelable: true });
    (g.window as EventTarget).dispatchEvent(e);
    return e.defaultPrevented;
  };

  it('unmounting a provider mid-drag releases only its own block', () => {
    Platform.OS = 'web';
    g.window = new EventTarget();
    const contexts: Record<string, DraxInternalContextValue> = {};
    const Grab = ({ name }: { name: string }): ReactNode => {
      contexts[name] = useDraxInternalContext();
      return null;
    };
    const tree = (withA: boolean) => (
      <>
        {withA && (
          <DraxProvider>
            <Grab name="a" />
          </DraxProvider>
        )}
        <DraxProvider>
          <Grab name="b" />
        </DraxProvider>
      </>
    );
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(tree(true));
    });
    const grab = { x: 0, y: 0 };
    contexts.a!.handleDragStart('item', grab, grab);
    contexts.b!.handleDragStart('item', grab, grab);

    act(() => renderer.update(tree(false)));
    expect(touchmovePrevented()).toBe(true);

    act(() => renderer.unmount());
    expect(touchmovePrevented()).toBe(false);
  });
});
