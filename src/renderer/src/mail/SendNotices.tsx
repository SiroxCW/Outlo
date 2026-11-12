import {
  Link,
  Toast,
  ToastBody,
  ToastFooter,
  Toaster,
  ToastTitle,
  useId,
  useToastController,
} from '@fluentui/react-components';
import { useCallback, useEffect, useRef } from 'react';
import { t } from '../i18n';

// Notices about sending at the bottom of the window, as in Outlook: the time to undo a message
// just sent, and a message the provider refused after its editor closed. onOpen opens a message
// that is a draft again.
export function useSendNotices(onOpen: (id: number) => void, openId: number | undefined) {
  const toasterId = useId('sending');
  const { dispatchToast, dismissToast } = useToastController(toasterId);
  const latest = useRef({ onOpen, openId });
  useEffect(() => {
    latest.current = { onOpen, openId };
  });

  const sent = useCallback(
    (id: number, undoMs: number) => {
      if (undoMs <= 0) return;
      const toastId = `undo-${id}`;
      const undo = async () => {
        dismissToast(toastId);
        const back = await window.outlo.request('drafts.unsend', { id }).catch(() => false);
        if (back) latest.current.onOpen(id);
        else {
          dispatchToast(
            <Toast>
              <ToastTitle>{t('sending.tooLate')}</ToastTitle>
            </Toast>,
            { intent: 'warning' },
          );
        }
      };
      dispatchToast(
        <Toast>
          <ToastTitle action={<Link onClick={() => void undo()}>{t('sending.undo')}</Link>}>
            {t('sending.sending')}
          </ToastTitle>
        </Toast>,
        { toastId, timeout: undoMs, intent: 'info' },
      );
    },
    [dispatchToast, dismissToast],
  );

  useEffect(
    () =>
      window.outlo.subscribe((event) => {
        if (event.type !== 'drafts.refused') return;
        const { id } = event.payload;
        // An editor that shows the draft says why already.
        if (id === latest.current.openId) return;
        const toastId = `refused-${id}`;
        void window.outlo
          .request('messages.get', { id })
          .then((message) =>
            dispatchToast(
              <Toast>
                <ToastTitle>{t('sending.refused')}</ToastTitle>
                <ToastBody>{message?.subject || t('reading.noSubject')}</ToastBody>
                <ToastFooter>
                  <Link
                    onClick={() => {
                      dismissToast(toastId);
                      latest.current.onOpen(id);
                    }}
                  >
                    {t('sending.open')}
                  </Link>
                  <Link onClick={() => dismissToast(toastId)}>{t('sending.dismiss')}</Link>
                </ToastFooter>
              </Toast>,
              // It stays until the user saw it: the editor may have closed long ago.
              { toastId, intent: 'error', timeout: -1 },
            ),
          )
          .catch(() => undefined);
      }),
    [dispatchToast, dismissToast],
  );

  return { toaster: <Toaster toasterId={toasterId} position="bottom-start" />, sent };
}
