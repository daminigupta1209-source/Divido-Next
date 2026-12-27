import { afterEach, describe, expect, it, vi } from 'vitest';
import { canUseNativeShare } from './nativeShare';

const device = (hasShare: boolean, touch: boolean) => {
  vi.stubGlobal('navigator', hasShare ? { share: () => Promise.resolve() } : {});
  vi.stubGlobal('window', { matchMedia: (q: string) => ({ matches: q === '(pointer: coarse)' && touch }) });
};

describe('canUseNativeShare', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses the share sheet on phones', () => {
    device(true, true);
    expect(canUseNativeShare()).toBe(true);
  });
  it('skips it on computers, where the Windows share window can hang', () => {
    device(true, false);
    expect(canUseNativeShare()).toBe(false);
  });
  it('skips it when the browser has no share support', () => {
    device(false, true);
    expect(canUseNativeShare()).toBe(false);
  });
});
