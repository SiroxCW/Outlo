import {
  makeStyles,
  mergeClasses,
  MenuDivider,
  MenuItem,
  MenuItemCheckbox,
  MenuList,
  tokens,
} from '@fluentui/react-components';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { Category, CategoryColor } from '@shared/api';
import { t } from '../i18n';
import type { MailActions } from './mailActions';

// Outlook's colours of categories, preset0 to preset24: red, orange, brown, yellow, green, teal,
// olive, blue, purple, cranberry, steel, dark steel, gray, dark gray, black, then the dark ones.
const PALETTE = [
  '#d13438',
  '#ca5010',
  '#8e562e',
  '#c19c00',
  '#107c10',
  '#038387',
  '#6b7f2b',
  '#0078d4',
  '#8764b8',
  '#c3325f',
  '#6e8b9c',
  '#4a5d68',
  '#8a8886',
  '#605e5c',
  '#323130',
  '#a4262c',
  '#a74109',
  '#6b3f1e',
  '#986f0b',
  '#0b5a08',
  '#005e50',
  '#4b5320',
  '#004e8c',
  '#5c2e91',
  '#8e192e',
];

// The colour of a category, or undefined for one without.
function categoryColor(color: CategoryColor | undefined): string | undefined {
  const index = color?.startsWith('preset') ? Number(color.slice(6)) : -1;
  return PALETTE[index];
}

const useStyles = makeStyles({
  // The tags keep their room; the text beside them gives way. Many tags share it.
  tags: { display: 'flex', gap: '4px', minWidth: 0, overflow: 'hidden', flexShrink: 0 },
  tag: {
    flexShrink: 1,
    minWidth: '24px',
    maxWidth: '120px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    padding: '0 6px',
    borderRadius: tokens.borderRadiusMedium,
    fontSize: tokens.fontSizeBase100,
    lineHeight: '16px',
    color: tokens.colorNeutralForeground1,
    backgroundColor: tokens.colorNeutralBackground5,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
  },
  swatch: {
    display: 'inline-block',
    width: '12px',
    height: '12px',
    borderRadius: '3px',
    backgroundColor: tokens.colorNeutralBackground5,
    border: `1px solid ${tokens.colorNeutralStroke1}`,
  },
});

const CategoriesContext = createContext<readonly Category[]>([]);

// The categories of all accounts, for the tags and menus below it.
export function CategoriesProvider(props: {
  categories: readonly Category[];
  children: ReactNode;
}) {
  return (
    <CategoriesContext.Provider value={props.categories}>
      {props.children}
    </CategoriesContext.Provider>
  );
}

const keyOf = (accountId: number, name: string) => `${accountId}\n${name.toLowerCase()}`;

function useColors(): ReadonlyMap<string, CategoryColor> {
  const categories = useContext(CategoriesContext);
  return useMemo(
    () => new Map(categories.map((entry) => [keyOf(entry.accountId, entry.name), entry.color])),
    [categories],
  );
}

// The coloured tags of a message's categories. One its account does not know has no colour.
export function CategoryTags({
  accountId,
  names,
  className,
}: {
  accountId: number;
  names: readonly string[];
  className?: string;
}) {
  const styles = useStyles();
  const colors = useColors();
  if (names.length === 0) return null;
  return (
    <span className={mergeClasses(styles.tags, className)}>
      {names.map((name) => {
        const color = categoryColor(colors.get(keyOf(accountId, name)));
        return (
          <span
            key={name}
            className={styles.tag}
            title={name}
            style={
              color
                ? {
                    backgroundColor: `color-mix(in srgb, ${color} 22%, transparent)`,
                    borderColor: `color-mix(in srgb, ${color} 60%, transparent)`,
                  }
                : undefined
            }
          >
            {name}
          </span>
        );
      })}
    </span>
  );
}

function Swatch({ color }: { color: CategoryColor }) {
  const styles = useStyles();
  const shown = categoryColor(color);
  return (
    <span
      className={styles.swatch}
      style={shown ? { backgroundColor: shown, borderColor: shown } : undefined}
    />
  );
}

// The categories of the chosen messages' account to tick, as in Outlook, and Clear categories.
// A category is ticked when all chosen messages have it.
export function CategoryMenuList({ actions }: { actions: MailActions }) {
  const categories = useContext(CategoriesContext);
  const chosen = actions.categories;
  const own = chosen ? categories.filter((entry) => entry.accountId === chosen.accountId) : [];
  const has = (name: string) =>
    chosen?.all.some((entry) => entry.toLowerCase() === name.toLowerCase()) === true;
  return (
    <MenuList
      checkedValues={{ category: own.filter((entry) => has(entry.name)).map((e) => e.name) }}
    >
      {own.length === 0 && <MenuItem disabled>{t('categories.none')}</MenuItem>}
      {own.map((entry) => (
        <MenuItemCheckbox
          key={entry.name}
          name="category"
          value={entry.name}
          icon={<Swatch color={entry.color} />}
          onClick={() => actions.setCategory(entry.name, !has(entry.name))}
        >
          {entry.name}
        </MenuItemCheckbox>
      ))}
      <MenuDivider />
      <MenuItem disabled={!chosen?.any} onClick={() => actions.clearCategories()}>
        {t('categories.clear')}
      </MenuItem>
    </MenuList>
  );
}
