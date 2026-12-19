import {
  makeStyles,
  mergeClasses,
  Portal,
  Tag,
  TagGroup,
  tokens,
  usePositioning,
} from '@fluentui/react-components';
import {
  useId,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { Address } from '@shared/api';
import { t } from '../i18n';
import { endsAddress, isValidAddress, parseAddresses, takesSuggestion } from './addresses';
import { formatRecipient } from './format';

// The most people suggested below a line.
const SHOWN = 8;

const useStyles = makeStyles({
  root: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    minHeight: '36px',
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
  },
  label: { flexShrink: 0, width: '32px', color: tokens.colorNeutralForeground2 },
  field: {
    flexGrow: 1,
    minWidth: 0,
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '4px',
    padding: '4px 0',
  },
  tags: { display: 'flex', flexWrap: 'wrap', gap: '4px', minWidth: 0, maxWidth: '100%' },
  // A tag is never wider than its line. A name and address too long for it go on in the next
  // line of the tag, so the address, at the end, stays in sight.
  tag: { maxWidth: '100%', height: 'auto', boxSizing: 'border-box' },
  tagText: { whiteSpace: 'normal', overflowWrap: 'anywhere' },
  invalid: { color: tokens.colorPaletteRedForeground1 },
  input: {
    flexGrow: 1,
    minWidth: '120px',
    border: 'none',
    outline: 'none',
    padding: '4px 0',
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    fontSize: tokens.fontSizeBase300,
  },
  list: {
    minWidth: '280px',
    maxWidth: '420px',
    padding: '4px 0',
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground1,
    boxShadow: tokens.shadow16,
  },
  option: {
    display: 'flex',
    flexDirection: 'column',
    padding: '6px 12px',
    cursor: 'pointer',
  },
  active: { backgroundColor: tokens.colorNeutralBackground1Hover },
  name: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: tokens.fontSizeBase300,
  },
  address: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground3,
  },
});

interface RecipientFieldProps {
  label: string;
  value: Address[];
  onChange(value: Address[]): void;
  autoFocus?: boolean;
  // Buttons at the end of the line, like Cc and Bcc.
  children?: ReactNode;
  // People who fit what was typed, best first.
  suggest?(query: string): Promise<Address[]>;
}

// A line of recipients. Each finished address becomes a tag, one that is not an address is
// shown in red. While a name or address is typed, people of the mail here are suggested below.
export function RecipientField({
  label,
  value,
  onChange,
  autoFocus,
  children,
  suggest,
}: RecipientFieldProps) {
  const styles = useStyles();
  const id = useId();
  const listId = `${id}-people`;
  const [text, setText] = useState('');
  const [people, setPeople] = useState<Address[]>([]);
  // The suggestion Enter and Tab take. None for a new address typed in full.
  const [active, setActive] = useState(-1);
  // Counts the questions, so only the answer to the latest is shown.
  const asked = useRef(0);
  const { targetRef, containerRef } = usePositioning({
    position: 'below',
    align: 'start',
    offset: 4,
  });

  const close = () => {
    asked.current++;
    setPeople([]);
    setActive(-1);
  };
  const type = (input: string) => {
    setText(input);
    const query = input.trim();
    if (!suggest || query === '') return close();
    const question = ++asked.current;
    suggest(query).then(
      (found) => {
        if (question !== asked.current) return;
        const taken = new Set(value.map((entry) => entry.address.toLowerCase()));
        const shown = found.filter((entry) => !taken.has(entry.address)).slice(0, SHOWN);
        setPeople(shown);
        setActive(shown[0] && takesSuggestion(query, shown[0]) ? 0 : -1);
      },
      () => question === asked.current && close(),
    );
  };
  const pick = (person: Address) => {
    onChange([...value, person]);
    setText('');
    close();
  };
  const commit = (input: string) => {
    const found = parseAddresses(input);
    if (found.length > 0) onChange([...value, ...found]);
    setText('');
    close();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const separator = event.key === ';' || event.key === ',';
    const open = people.length > 0;
    if (open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((current) =>
        current < 0
          ? step > 0
            ? 0
            : people.length - 1
          : (current + step + people.length) % people.length,
      );
    } else if (open && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (open && active >= 0 && (event.key === 'Enter' || event.key === 'Tab')) {
      event.preventDefault();
      pick(people[active]!);
    } else if ((event.key === 'Enter' || (separator && endsAddress(text))) && text.trim() !== '') {
      event.preventDefault();
      commit(text);
    } else if (event.key === 'Backspace' && text === '' && value.length > 0) {
      onChange(value.slice(0, -1));
    }
  };
  // A pasted list becomes tags at once.
  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text');
    if (!/[;,\n]/.test(pasted)) return;
    event.preventDefault();
    commit(text + pasted);
  };

  return (
    <div className={styles.root}>
      <label className={styles.label} htmlFor={id}>
        {label}
      </label>
      <div className={styles.field} ref={targetRef}>
        {value.length > 0 && (
          <TagGroup
            className={styles.tags}
            size="small"
            onDismiss={(_event, data) =>
              onChange(value.filter((_entry, index) => String(index) !== data.value))
            }
          >
            {value.map((entry, index) => (
              <Tag
                key={`${index}:${entry.address}`}
                value={String(index)}
                dismissible
                shape="circular"
                title={entry.address}
                className={mergeClasses(
                  styles.tag,
                  !isValidAddress(entry.address) && styles.invalid,
                )}
                primaryText={{ className: styles.tagText }}
              >
                {formatRecipient(entry)}
              </Tag>
            ))}
          </TagGroup>
        )}
        <input
          id={id}
          className={styles.input}
          value={text}
          autoFocus={autoFocus}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={people.length > 0}
          aria-controls={people.length > 0 ? listId : undefined}
          aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
          onChange={(event) => type(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onBlur={() => (text.trim() !== '' ? commit(text) : close())}
        />
      </div>
      {children}
      {people.length > 0 && (
        <Portal>
          <div
            ref={containerRef}
            id={listId}
            role="listbox"
            aria-label={t('compose.suggestions')}
            className={styles.list}
            // The line keeps the focus while a suggestion is clicked.
            onMouseDown={(event) => event.preventDefault()}
          >
            {people.map((person, index) => (
              <div
                key={person.address}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === active}
                className={mergeClasses(styles.option, index === active && styles.active)}
                onMouseEnter={() => setActive(index)}
                onClick={() => pick(person)}
              >
                {person.name && <span className={styles.name}>{person.name}</span>}
                <span className={styles.address}>{person.address}</span>
              </div>
            ))}
          </div>
        </Portal>
      )}
    </div>
  );
}
