import { session } from 'electron';
import { createLog } from '@shared/log';
import { deleteOpenedAttachments } from './attachments';
import { resetCore } from './core-process';
import { deleteLogs } from './logging';
import { forgetAllImapAccounts } from './imap/accounts';
import { forgetAllMicrosoftSignIns } from './microsoft/sign-in';
import { forgetAllWebAccounts } from './web-accounts';
import { deleteStartSettings } from './window-settings';

const log = createLog('local-data');
let deleting = false;

// Deletes everything the app keeps on this computer and starts afresh without accounts, as
// Microsoft's API terms ask when a user stops using the app. The mail at the providers stays.
export async function deleteAllLocalData(): Promise<void> {
  if (deleting) return;
  deleting = true;
  try {
    await resetCore(async () => {
      await forgetAllWebAccounts();
      forgetAllMicrosoftSignIns();
      forgetAllImapAccounts();
      deleteOpenedAttachments();
      deleteStartSettings();
      // What the app's own pages stored, and the caches.
      await session.defaultSession.clearStorageData();
      await session.defaultSession.clearCache();
      deleteLogs();
    });
    log.info('Deleted all local data');
  } catch (error) {
    log.error('Deleting all local data failed', {}, error);
  } finally {
    deleting = false;
  }
}
