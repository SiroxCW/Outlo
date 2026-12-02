import type { MessageBody, MessageSummary } from '@shared/api';
import type { NewAttachment } from '../mail/store';
import { ATTACHMENT_NAMES, NEWSLETTERS, OWNER, SENTENCES } from './content';
import {
  paintBanner,
  paintChart,
  paintLandscape,
  paintPageSketch,
  type Canvas,
  type LandscapeKind,
} from './pictures';
import { createRandom, type Random } from './random';

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

interface DemoPictures {
  // A line before the pictures, or none, as with a newsletter's banner.
  intro?: string;
  alt: string;
  paint: ((random: Random) => Canvas)[];
}

const landscape = (kind: LandscapeKind) => (random: Random) => paintLandscape(kind, random);

// Mail about these shows pictures in its text. Answers do not repeat them.
const PICTURES: Record<string, DemoPictures> = {
  'Photos from the weekend': {
    intro: 'Here are my two favourite photos from the weekend.',
    alt: 'Photo from the weekend',
    paint: [landscape('lake'), landscape('mountains')],
  },
  'Greetings from the coast': {
    intro: 'This was the view from our window last night.',
    alt: 'Sunset at the coast',
    paint: [landscape('coast')],
  },
  'Hiking trip in June': {
    intro: 'This is the trail I had in mind, the photo is from last year.',
    alt: 'Mountains along the trail',
    paint: [landscape('mountains')],
  },
  'Quarterly report draft': {
    intro: 'Here is the chart for the summary. We are above last year in every quarter.',
    alt: 'Chart of the quarters',
    paint: [paintChart],
  },
  'What we learned this quarter': {
    alt: 'Chart of the quarter',
    paint: [paintChart],
  },
  'Design review results': {
    intro: 'This is the start page as we agreed on it in the review.',
    alt: 'Sketch of the start page',
    paint: [paintPageSketch],
  },
  'Website relaunch: open questions': {
    intro: 'The current sketch of the start page, for reference.',
    alt: 'Sketch of the start page',
    paint: [paintPageSketch],
  },
};

const NEWSLETTER_BANNER: DemoPictures = { alt: 'Banner', paint: [paintBanner] };

function picturesOf(message: MessageSummary): DemoPictures | undefined {
  // Drafts open in the editor, which keeps them as they are; answers quote no pictures here.
  if (message.isDraft || /^(re|fw|fwd):/i.test(message.subject)) return undefined;
  const pictures = PICTURES[message.subject];
  if (pictures) return pictures;
  if (NEWSLETTERS.some((sender) => sender.address === message.from.address)) {
    return NEWSLETTER_BANNER;
  }
  return undefined;
}

// The demo account has no server, so the body of a message is made up when it is first opened.
// It depends only on the message, so opening it again gives the same text.
export function createDemoBody(message: MessageSummary): {
  body: MessageBody;
  attachments: NewAttachment[];
} {
  const random = createRandom(message.id);
  const firstName = (name: string) => name.split(' ')[0] ?? name;
  const greetingName = message.to[0]?.name ?? OWNER.name;

  const paragraphs = Array.from({ length: 2 + random.int(3) }, () =>
    Array.from({ length: 1 + random.int(3) }, () => random.pick(SENTENCES)).join(' '),
  );
  const attachments: NewAttachment[] = [];
  // The pictures have a random of their own, so the words stay as they were before them.
  const pictures = picturesOf(message);
  const shown: string[] = [];
  if (pictures) {
    const pictureRandom = createRandom(message.id * 31 + 7);
    pictures.paint.forEach((paint, index) => {
      const canvas = paint(pictureRandom);
      const content = canvas.png();
      const contentId = `picture${index + 1}.${message.id}@demo.example`;
      attachments.push({
        name: `picture${index + 1}.png`,
        contentType: 'image/png',
        size: content.byteLength,
        isInline: true,
        contentId,
        content,
      });
      // Several pictures sit side by side, each as wide as half the text.
      const width = pictures.paint.length > 1 ? Math.round(canvas.width / 2) : canvas.width;
      shown.push(
        `<img src="cid:${contentId}" alt="${escapeHtml(pictures.alt)}" width="${width}" ` +
          `style="max-width: 100%; height: auto; border-radius: 6px; margin: 0 8px 8px 0">`,
      );
    });
  }
  const pictureBlock = shown.length > 0 ? [`<p>${shown.join('')}</p>`] : [];
  const banner = pictures === NEWSLETTER_BANNER;

  const html = [
    ...(banner ? pictureBlock : []),
    `<p>Hi ${escapeHtml(firstName(greetingName))},</p>`,
    ...(pictures?.intro ? [`<p>${escapeHtml(pictures.intro)}</p>`, ...pictureBlock] : []),
    ...(!banner && !pictures?.intro ? pictureBlock : []),
    ...paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`),
    `<p>Best regards,<br>${escapeHtml(message.from.name)}</p>`,
  ].join('\n');

  if (message.hasAttachments) {
    const count = 1 + random.int(3);
    for (let index = 0; index < count; index++) {
      const [name, contentType] = random.pick(ATTACHMENT_NAMES);
      attachments.push({
        name,
        contentType,
        size: 20_000 + random.int(3_000_000),
        isInline: false,
      });
    }
  }
  return { body: { contentType: 'html', content: html }, attachments };
}
