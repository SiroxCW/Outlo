import type { Folder, ResponseKind } from '@shared/api';

// What can be done with the open message or the picked rows, for the ribbon, the keys and the
// menu of a row. Undefined or false where an action does not apply.
export interface MailActions {
  respond: ((kind: ResponseKind) => void) | undefined;
  delete: (() => void) | undefined;
  archive: (() => void) | undefined;
  junk: { notJunk: boolean; onClick(): void } | false | undefined;
  // The folders of the account, and which of them the messages can be moved to.
  folders: Folder[];
  accepts(folder: Folder): boolean;
  move(folderId: number): void;
  // Undefined where nothing is open or picked.
  marks: { isRead: boolean; isFlagged: boolean } | undefined;
  setRead(isRead: boolean): void;
  setFlagged(isFlagged: boolean): void;
}
