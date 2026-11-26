import StarterKit from '@tiptap/starter-kit';

// What the text of a mail can hold, for the draft and for signatures.
export const mailTextKit = () =>
  StarterKit.configure({
    heading: false,
    code: false,
    codeBlock: false,
    link: { openOnClick: false, autolink: true, defaultProtocol: 'https' },
  });
