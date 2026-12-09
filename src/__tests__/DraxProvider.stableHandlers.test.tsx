import { act } from 'react';
import type { ReactNode } from 'react';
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

// Every view's gesture worklets close over the provider's drag handlers: a
// new identity re-registers each gesture on the UI thread, and a touch's
// begin in between is lost (#393). A provider render keeps them.
describe('DraxProvider drag handlers', () => {
  it('keep their identities across provider renders', () => {
    const seen: DraxInternalContextValue[] = [];
    const Grab = (): ReactNode => {
      seen.push(useDraxInternalContext());
      return null;
    };
    const tree = (onDragStart: () => void) => (
      <DraxProvider onDragStart={onDragStart}>
        <Grab />
      </DraxProvider>
    );
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(tree(() => {}));
    });
    act(() => renderer.update(tree(() => {})));
    const [first, last] = [seen[0]!, seen[seen.length - 1]!];
    expect(seen.length).toBeGreaterThan(1);
    expect(last.handleDragStart).toBe(first.handleDragStart);
    expect(last.handleReceiverChange).toBe(first.handleReceiverChange);
    expect(last.handleDragEnd).toBe(first.handleDragEnd);
    act(() => renderer.unmount());
  });
});
