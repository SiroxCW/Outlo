import { makeStyles, mergeClasses, ToggleButton, Tooltip } from '@fluentui/react-components';
import {
  TextBoldRegular,
  TextBulletListLtrRegular,
  TextItalicRegular,
  TextNumberListLtrRegular,
  TextUnderlineRegular,
} from '@fluentui/react-icons';
import { useEditorState, type Editor } from '@tiptap/react';
import type { ReactElement } from 'react';
import { t } from '../i18n';

const useStyles = makeStyles({
  toolbar: { flexShrink: 0, display: 'flex', gap: '2px' },
});

export function FormatBar({ editor, className }: { editor: Editor; className?: string }) {
  const styles = useStyles();
  const active = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      bold: current.isActive('bold'),
      italic: current.isActive('italic'),
      underline: current.isActive('underline'),
      bullets: current.isActive('bulletList'),
      numbers: current.isActive('orderedList'),
    }),
  });
  const button = (label: string, icon: ReactElement, checked: boolean, run: () => void) => (
    <Tooltip content={label} relationship="label">
      <ToggleButton
        size="small"
        appearance="subtle"
        icon={icon}
        checked={checked}
        // The text keeps its selection when the button is pressed.
        onMouseDown={(event) => event.preventDefault()}
        onClick={run}
      />
    </Tooltip>
  );
  const chain = () => editor.chain().focus();
  return (
    <div
      className={mergeClasses(styles.toolbar, className)}
      role="toolbar"
      aria-label={t('compose.format')}
    >
      {button(t('compose.bold'), <TextBoldRegular />, active.bold, () =>
        chain().toggleBold().run(),
      )}
      {button(t('compose.italic'), <TextItalicRegular />, active.italic, () =>
        chain().toggleItalic().run(),
      )}
      {button(t('compose.underline'), <TextUnderlineRegular />, active.underline, () =>
        chain().toggleUnderline().run(),
      )}
      {button(t('compose.bullets'), <TextBulletListLtrRegular />, active.bullets, () =>
        chain().toggleBulletList().run(),
      )}
      {button(t('compose.numbering'), <TextNumberListLtrRegular />, active.numbers, () =>
        chain().toggleOrderedList().run(),
      )}
    </div>
  );
}
