export interface RecipientMetrics {
  totalCount: number;
  // Width of the label plus the first (index + 1) recipients separated by "; ". May cover only
  // a prefix when a very long list already exceeds the available width.
  cumulativeWidths: readonly number[];
  // Width of the collapsed toggle for this many hidden recipients (0 for a single truncated item).
  toggleWidth(hiddenCount: number): number;
  gap: number;
}

export interface RecipientFit {
  visibleCount: number;
  overflowing: boolean;
}

// Subpixel tolerance so rounding never hides a list that fits on one line.
const EPSILON = 0.5;

export function fitRecipients(availableWidth: number, metrics: RecipientMetrics): RecipientFit {
  const { totalCount, cumulativeWidths } = metrics;
  if (totalCount <= 0 || !Number.isFinite(availableWidth) || availableWidth <= 0) {
    return { visibleCount: Math.max(0, totalCount), overflowing: false };
  }
  const measured = Math.min(cumulativeWidths.length, totalCount);
  if (measured === 0) {
    return { visibleCount: 1, overflowing: true };
  }
  const lastMeasured = cumulativeWidths[measured - 1]!;
  if (measured === totalCount && lastMeasured <= availableWidth + EPSILON) {
    return { visibleCount: totalCount, overflowing: false };
  }
  if (totalCount === 1) {
    return { visibleCount: 1, overflowing: true };
  }
  const maxVisible = Math.min(measured, totalCount - 1);
  for (let visible = maxVisible; visible >= 1; visible--) {
    const hidden = totalCount - visible;
    const needed = cumulativeWidths[visible - 1]! + metrics.gap + metrics.toggleWidth(hidden);
    if (needed <= availableWidth + EPSILON) {
      return { visibleCount: visible, overflowing: true };
    }
  }
  // Even the first recipient is wider than the remaining room: truncate it and keep the toggle.
  return { visibleCount: 1, overflowing: true };
}
