import type { Address } from '@shared/api';
import type { NewMessage } from '../mail/store';
import { PERSONAL_SUBJECTS, WORK_SUBJECTS } from './content';
import { createRandom } from './random';
import { inventPerson, inventPreview } from './seeder';

// A message that arrives in the demo, where no provider brings news. Unread, in Focused.
export function inventArrival(
  accountId: number,
  folderId: number,
  threadId: number,
  owner: Address,
  now: number,
): NewMessage {
  const random = createRandom(now);
  return {
    accountId,
    folderId,
    threadId,
    subject: random.pick(random.chance(0.7) ? WORK_SUBJECTS : PERSONAL_SUBJECTS),
    preview: inventPreview(random),
    from: inventPerson(random),
    to: [owner],
    cc: [],
    receivedAt: now,
    isRead: false,
    isFlagged: false,
    isFocused: true,
    hasAttachments: false,
    importance: 'normal',
  };
}
