import { DOMSerializer, type Schema } from '@tiptap/pm/model';
import { Node, type NodeViewRendererProps } from '@tiptap/react';

// A picture of the message itself, or one on the internet. The page never loads the latter.
const ALLOWED_SOURCE = /^(cid:|https?:)/i;
// The address of a picture copied from the editor, so it can be pasted back as the same one.
const OWN_SOURCE = 'data-outlo-src';

// The smallest a picture gets by dragging its corner.
const MIN_PICTURE_WIDTH = 24;
const CORNERS = ['nw', 'ne', 'sw', 'se'] as const;

export interface PictureSize {
  width: number;
  height: number;
}

export interface PictureOptions {
  // What to show for the address of a picture, or undefined when it cannot be shown here.
  resolve(src: string): string | undefined;
  // The right mouse button on a picture: where it is in the text, its own size and the point.
  onMenu?(position: number, natural: PictureSize, at: { x: number; y: number }): void;
}

// A picture in the text of a draft. The text keeps the "cid:" address, as the mail does, and
// the editor shows the picture from the data the draft holds. In the page, also when copied,
// it is never written with its address, which the page may not load. A picture the user
// clicked has handles at its corners to make it larger or smaller, as in Outlook; its width and
// height then go along with the mail.
export const Picture = Node.create<PictureOptions>({
  name: 'image',
  group: 'inline',
  inline: true,
  atom: true,
  draggable: true,

  addOptions: () => ({ resolve: () => undefined }),

  addAttributes: () => ({
    src: { default: null },
    alt: { default: null },
    width: { default: null },
    height: { default: null },
  }),

  parseHTML: () => [
    {
      tag: 'img[src]',
      getAttrs: (element) =>
        ALLOWED_SOURCE.test(element.getAttribute('src') ?? '') ? null : false,
    },
  ],

  renderHTML({ node, HTMLAttributes }) {
    const src = node.attrs.src as string | null;
    const shown = src ? this.options.resolve(src) : undefined;
    return ['img', { ...HTMLAttributes, src: shown ?? null, [OWN_SOURCE]: src }];
  },

  addNodeView() {
    const { resolve, onMenu } = this.options;
    return ({ node, editor, getPos }: NodeViewRendererProps) => {
      const dom = document.createElement('span');
      dom.className = 'picture';
      const image = document.createElement('img');
      dom.append(image);
      let shown = node;
      const show = () => {
        const { src, alt, width, height } = shown.attrs as Record<string, string | null>;
        const resolved = src ? resolve(src) : undefined;
        if (resolved) image.src = resolved;
        else image.removeAttribute('src');
        dom.classList.toggle('missing', !resolved);
        for (const [name, value] of Object.entries({ alt, width, height })) {
          if (value) image.setAttribute(name, value);
          else image.removeAttribute(name);
        }
      };
      show();

      const natural = (): PictureSize | undefined =>
        image.naturalWidth > 0
          ? { width: image.naturalWidth, height: image.naturalHeight }
          : undefined;
      // The new size goes into the text as one step, which undo takes back.
      const setSize = (width: number) => {
        const own = natural();
        const position = getPos();
        if (!own || typeof position !== 'number' || !editor.isEditable) return;
        const height = Math.round((width * own.height) / own.width);
        editor
          .chain()
          .setNodeSelection(position)
          .updateAttributes('image', { width: String(Math.round(width)), height: String(height) })
          // It stays picked, so it can be made larger or smaller again at once.
          .setNodeSelection(position)
          .run();
      };

      // A corner follows the mouse; the picture keeps its proportions and stays within the text.
      const resize = (event: PointerEvent, corner: (typeof CORNERS)[number]) => {
        event.preventDefault();
        event.stopPropagation();
        const own = natural();
        if (!own || !editor.isEditable) return;
        const handle = event.currentTarget as HTMLElement;
        handle.setPointerCapture(event.pointerId);
        const start = image.getBoundingClientRect();
        const ratio = own.height / own.width;
        const limit = Math.max(MIN_PICTURE_WIDTH, dom.parentElement?.clientWidth ?? start.width);
        const horizontal = corner.endsWith('w') ? -1 : 1;
        const vertical = corner.startsWith('n') ? -1 : 1;
        let width = start.width;
        dom.classList.add('resizing');
        const move = (moved: PointerEvent) => {
          const dx = (moved.clientX - event.clientX) * horizontal;
          const dy = (moved.clientY - event.clientY) * vertical;
          const grown = Math.abs(dx) >= Math.abs(dy) ? dx : dy / ratio;
          width = Math.min(limit, Math.max(MIN_PICTURE_WIDTH, start.width + grown));
          image.style.width = `${Math.round(width)}px`;
          image.style.height = `${Math.round(width * ratio)}px`;
        };
        const end = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', end);
          handle.removeEventListener('pointercancel', end);
          dom.classList.remove('resizing');
          image.style.width = '';
          image.style.height = '';
          if (Math.round(width) !== Math.round(start.width)) setSize(width);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
      };
      for (const corner of CORNERS) {
        const handle = document.createElement('span');
        handle.className = `handle ${corner}`;
        handle.addEventListener('pointerdown', (event) => resize(event, corner));
        dom.append(handle);
      }
      dom.addEventListener('contextmenu', (event) => {
        const own = natural();
        const position = getPos();
        if (!onMenu || !own || typeof position !== 'number' || !editor.isEditable) return;
        event.preventDefault();
        editor.chain().setNodeSelection(position).run();
        onMenu(position, own, { x: event.clientX, y: event.clientY });
      });

      return {
        dom,
        update: (updated) => {
          if (updated.type !== shown.type) return false;
          shown = updated;
          show();
          return true;
        },
        selectNode: () => dom.classList.add('ProseMirror-selectednode'),
        deselectNode: () => dom.classList.remove('ProseMirror-selectednode'),
        // The handles are the view's own: the editor neither selects nor drags by them.
        stopEvent: (event) =>
          event.target instanceof Element && event.target.classList.contains('handle'),
        ignoreMutation: () => true,
      };
    };
  },
});

// Writes the text as the mail has it, with each picture by its address.
export function textSerializer(schema: Schema): DOMSerializer {
  const { nodes, marks } = DOMSerializer.fromSchema(schema);
  return new DOMSerializer({ ...nodes, image: (node) => ['img', { ...node.attrs }] }, marks);
}

// The address of a picture copied from the editor, taken off the picture.
export function takeOwnSource(image: Element): string | null {
  const src = image.getAttribute(OWN_SOURCE);
  image.removeAttribute(OWN_SOURCE);
  return src;
}
