import { makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { Fragment, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import type { Address } from '@shared/api';
import { t } from '../i18n';
import { formatAddress, formatRecipient } from './format';
import { fitRecipients, type RecipientFit, type RecipientMetrics } from './recipientFit';

const GAP = 6;
// Keeps a header with hundreds of recipients from pushing the message text out of sight.
const MAX_EXPANDED_HEIGHT = '160px';
// Caps DOM work on incoming mail with thousands of recipients.
const MEASURE_BATCH = 32;
const MAX_MEASURED = 200;
const EXPAND_STEP = 200;
// Strips ASCII control characters and Unicode bidi overrides that could spoof names or addresses.
// eslint-disable-next-line no-control-regex
const UNSAFE_DISPLAY_CHARS = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;

const cleanDisplay = (value: string): string => value.replace(UNSAFE_DISPLAY_CHARS, '');

const useStyles = makeStyles({
  root: { minWidth: 0 },
  collapsed: { display: 'flex', alignItems: 'center', gap: `${GAP}px`, minWidth: 0 },
  line: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  // Isolates each recipient so RTL names cannot reorder adjacent separators or addresses.
  recipient: { unicodeBidi: 'isolate' },
  expanded: {
    maxHeight: MAX_EXPANDED_HEIGHT,
    overflowY: 'auto',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
    cursor: 'text',
  },
  expandedActions: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    marginBottom: '2px',
  },
  toggle: {
    flexShrink: 0,
    padding: 0,
    border: 'none',
    borderRadius: tokens.borderRadiusSmall,
    backgroundColor: 'transparent',
    color: tokens.colorBrandForegroundLink,
    fontFamily: 'inherit',
    fontSize: 'inherit',
    lineHeight: '20px',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    ':hover': {
      color: tokens.colorBrandForegroundLinkHover,
      textDecorationLine: 'underline',
    },
    ':active': { color: tokens.colorBrandForegroundLinkPressed },
  },
  secondaryToggle: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: '18px',
  },
});

function moreText(hidden: number): string {
  if (hidden <= 0) return t('reading.showMore');
  if (hidden === 1) return t('reading.oneMore');
  return t('reading.others').replace('{count}', String(hidden));
}

function recipientText(address: Address, ownAddresses?: ReadonlySet<string>): string {
  return cleanDisplay(formatAddress(address, ownAddresses));
}

function recipientTooltip(address: Address): string {
  return cleanDisplay(formatRecipient(address));
}

interface Measurement {
  metrics: RecipientMetrics;
  measuredAll: boolean;
  budget: number;
}

function measureMetrics(
  row: HTMLElement,
  label: string,
  addresses: readonly Address[],
  ownAddresses: ReadonlySet<string> | undefined,
  toggleClass: string,
  budget: number,
): Measurement | null {
  const totalCount = addresses.length;
  if (totalCount === 0) return null;
  const probe = document.createElement('div');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.position = 'fixed';
  probe.style.top = '0';
  probe.style.left = '0';
  probe.style.visibility = 'hidden';
  probe.style.pointerEvents = 'none';
  probe.style.whiteSpace = 'nowrap';

  const labelSpan = document.createElement('span');
  labelSpan.textContent = `${label} `;
  probe.appendChild(labelSpan);

  // Sample the toggle widths for every digit length this list can hide.
  const samples = new Set<number>();
  if (totalCount === 1) {
    samples.add(0);
  } else {
    samples.add(1);
    const maxHidden = totalCount - 1;
    if (maxHidden >= 2) {
      for (let digits = 1; digits <= String(maxHidden).length; digits++) {
        samples.add(Number('9'.repeat(digits)));
      }
    }
  }
  const sampleButtons = new Map<number, HTMLButtonElement>();
  for (const sample of samples) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = toggleClass;
    button.textContent = moreText(sample);
    probe.appendChild(button);
    sampleButtons.set(sample, button);
  }

  row.appendChild(probe);
  try {
    let total = labelSpan.getBoundingClientRect().width;
    const toggleWidths = new Map<number, number>();
    for (const [sample, button] of sampleButtons) {
      toggleWidths.set(sample, button.getBoundingClientRect().width);
    }

    // Measure in small batches and stop once the single-line budget is exceeded.
    const limit = Math.min(totalCount, MAX_MEASURED);
    const cumulativeWidths: number[] = [];
    for (let start = 0; start < limit && total <= budget + 0.5; start += MEASURE_BATCH) {
      const end = Math.min(limit, start + MEASURE_BATCH);
      const batch: HTMLSpanElement[] = [];
      for (let index = start; index < end; index++) {
        const span = document.createElement('span');
        const text = recipientText(addresses[index]!, ownAddresses);
        span.textContent = index > 0 ? `; ${text}` : text;
        probe.appendChild(span);
        batch.push(span);
      }
      for (const span of batch) {
        total += span.getBoundingClientRect().width;
        cumulativeWidths.push(total);
      }
    }

    return {
      measuredAll: cumulativeWidths.length === totalCount,
      budget,
      metrics: {
        totalCount,
        cumulativeWidths,
        gap: GAP,
        toggleWidth: (hidden) => {
          if (hidden <= 0) return toggleWidths.get(0) ?? 0;
          if (hidden === 1) return toggleWidths.get(1) ?? 0;
          const key = Number('9'.repeat(String(hidden).length));
          return toggleWidths.get(key) ?? toggleWidths.get(1) ?? 0;
        },
      },
    };
  } finally {
    probe.remove();
  }
}

interface RecipientLineProps {
  label: string;
  addresses: Address[];
  ownAddresses?: ReadonlySet<string>;
}

// One recipient row (To or Cc) in a message header. Collapses to a single line with "+N others"
// when it does not fit, and expands inline like Outlook.
export function RecipientLine({ label, addresses, ownAddresses }: RecipientLineProps) {
  const styles = useStyles();
  const rowRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [expandedLimit, setExpandedLimit] = useState(EXPAND_STEP);
  const [fit, setFit] = useState<RecipientFit>(() => ({
    visibleCount: Math.min(addresses.length, EXPAND_STEP),
    overflowing: addresses.length > EXPAND_STEP,
  }));

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row || addresses.length === 0) return;
    let alive = true;
    let measurement: Measurement | null = null;

    const remeasure = (width: number) => {
      if (!alive) return;
      const budget = Math.max(width, window.innerWidth || 0);
      measurement =
        width > 0
          ? measureMetrics(row, label, addresses, ownAddresses, styles.toggle, budget)
          : null;
    };

    const update = () => {
      if (!alive) return;
      const width = row.getBoundingClientRect().width;
      if (width > 0 && (!measurement || (!measurement.measuredAll && width > measurement.budget))) {
        remeasure(width);
      }
      const next = measurement
        ? fitRecipients(width, measurement.metrics)
        : {
            visibleCount: Math.min(addresses.length, EXPAND_STEP),
            overflowing: addresses.length > EXPAND_STEP,
          };
      setFit((current) =>
        current.visibleCount === next.visibleCount && current.overflowing === next.overflowing
          ? current
          : next,
      );
      if (!next.overflowing) {
        setExpanded(false);
        setExpandedLimit(EXPAND_STEP);
      }
    };

    const refresh = () => {
      measurement = null;
      update();
    };

    update();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    observer?.observe(row);
    if (document.fonts?.ready && document.fonts.status !== 'loaded') {
      void document.fonts.ready.then(refresh);
    }
    return () => {
      alive = false;
      observer?.disconnect();
    };
  }, [addresses, ownAddresses, label, styles.toggle]);

  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    toggleRef.current?.focus();
  }, [expanded]);

  if (addresses.length === 0) {
    return <div className={styles.line}>{label}</div>;
  }

  const isExpanded = expanded && fit.overflowing;
  const visibleCount = Math.min(fit.visibleCount, addresses.length);
  const renderCount = isExpanded ? Math.min(expandedLimit, addresses.length) : visibleCount;
  const hiddenCount = addresses.length - visibleCount;
  const remainingExpanded = addresses.length - renderCount;

  const toggle = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    restoreFocus.current = event.detail === 0;
    if (expanded) setExpandedLimit(EXPAND_STEP);
    setExpanded(!expanded);
  };

  const list = (
    <>
      {label}{' '}
      {addresses.slice(0, renderCount).map((address, index) => (
        <Fragment key={index}>
          {index > 0 ? '; ' : null}
          <span className={styles.recipient} title={recipientTooltip(address)}>
            {recipientText(address, ownAddresses)}
          </span>
        </Fragment>
      ))}
    </>
  );

  return (
    <div ref={rowRef} className={styles.root}>
      {isExpanded ? (
        // Selecting recipients or scrolling a long list should not fold a conversation card.
        <div onClick={(event) => event.stopPropagation()}>
          <div className={styles.expanded}>{list}</div>
          <div className={styles.expandedActions}>
            {remainingExpanded > 0 && (
              <button
                type="button"
                className={mergeClasses(styles.toggle, styles.secondaryToggle)}
                onClick={(event) => {
                  event.stopPropagation();
                  setExpandedLimit((current) => current + EXPAND_STEP);
                }}
              >
                {t('reading.showMore')}
              </button>
            )}
            <button
              ref={toggleRef}
              type="button"
              className={mergeClasses(styles.toggle, styles.secondaryToggle)}
              aria-expanded
              title={t('reading.hideRecipients')}
              onClick={toggle}
            >
              {t('reading.showLess')}
            </button>
          </div>
        </div>
      ) : (
        <div className={styles.collapsed}>
          <span className={styles.line}>{list}</span>
          {fit.overflowing && (
            <button
              ref={toggleRef}
              type="button"
              className={styles.toggle}
              aria-expanded={false}
              title={t('reading.showRecipients')}
              onClick={toggle}
            >
              {moreText(hiddenCount)}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
