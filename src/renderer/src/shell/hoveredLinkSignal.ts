const forgetters = new Set<() => void>();

// Takes the shown address of a link away. A frame of mail calls it when its mail goes away:
// Chromium does not take an address back when the link under a resting mouse is gone.
export function forgetHoveredLink(): void {
  for (const forget of forgetters) forget();
}

// For the part of the window that shows the address.
export function onForgetHoveredLink(forget: () => void): () => void {
  forgetters.add(forget);
  return () => void forgetters.delete(forget);
}
