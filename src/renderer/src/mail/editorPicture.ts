import { DOMSerializer, type Schema } from '@tiptap/pm/model';
import { Node, type NodeViewRendererProps } from '@tiptap/react';

// A picture of the message itself, or one on the internet. The page never loads the latter.
const ALLOWED_SOURCE = /^(cid:|https?:)/i;
// The address of a picture copied from the editor, so it can be pasted back as the same one.
const OWN_SOURCE = 'data-outlo-src';

export interface PictureOptions {
  // What to show for the address of a picture, or undefined when it cannot be shown here.
  resolve(src: string): string | undefined;
}

// A picture in the text of a draft. The text keeps the "cid:" address, as the mail does, and
// the editor shows the picture from the data the draft holds. In the page, also when copied,
// it is never written with its address, which the page may not load.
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
    const { resolve } = this.options;
    return ({ node }: NodeViewRendererProps) => {
      const dom = document.createElement('img');
      let shown = node;
      const show = () => {
        const { src, alt, width, height } = shown.attrs as Record<string, string | null>;
        const resolved = src ? resolve(src) : undefined;
        if (resolved) dom.src = resolved;
        else dom.removeAttribute('src');
        dom.classList.toggle('missing', !resolved);
        for (const [name, value] of Object.entries({ alt, width, height })) {
          if (value) dom.setAttribute(name, value);
          else dom.removeAttribute(name);
        }
      };
      show();
      return {
        dom,
        update: (updated) => {
          if (updated.type !== shown.type) return false;
          shown = updated;
          show();
          return true;
        },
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
