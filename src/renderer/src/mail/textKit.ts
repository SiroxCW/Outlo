import StarterKit from '@tiptap/starter-kit';

// What the text of a mail can hold, for the draft and for signatures.
export const mailTextKit = () =>
  StarterKit.configure({
    heading: false,
    code: false,
    codeBlock: false,
    link: { openOnClick: false, autolink: true, defaultProtocol: 'https' },
  });

// Plain text: lines and nothing else. Formatting typed by its keys has no place to go.
export const plainTextKit = () =>
  StarterKit.configure({
    blockquote: false,
    bold: false,
    bulletList: false,
    code: false,
    codeBlock: false,
    heading: false,
    horizontalRule: false,
    italic: false,
    link: false,
    listItem: false,
    listKeymap: false,
    orderedList: false,
    strike: false,
    underline: false,
  });
