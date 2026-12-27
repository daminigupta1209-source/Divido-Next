// True on phones and tablets, false on computers (mouse or trackpad).
export function isTouchDevice(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(pointer: coarse)').matches;
}

// Whether to open the device's own share sheet.
//
// Phones and tablets only. Chrome and Edge on Windows also offer
// `navigator.share`, but the Windows share window can hang on its loading
// spinner without ever failing, so the caller never gets to its fallback. On
// computers we skip it: callers show the in-app share card or copy the link.
export function canUseNativeShare(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return false;
  return isTouchDevice();
}
