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
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { t } from '../i18n';

// Room left between the notices and the page of a web account.
const GAP = 8;

// How much of the window the notices take, from its bottom up, while there are any. The page of
// an account in web mode lies over the whole UI, so it leaves that room free. The notices are
// drawn inside the holder, which is watched for them to come and go.
function useNoticeRoom(holder: RefObject<HTMLDivElement | null>): number {
  const [room, setRoom] = useState(0);
  useEffect(() => {
    const element = holder.current;
    if (!element) return;
    let watched: Element | null = null;
    const sizes = new ResizeObserver(() => measure());
    const measure = () => {
      const notices = element.querySelector('[data-toaster-position]');
      if (notices !== watched) {
        if (watched) sizes.unobserve(watched);
        if (notices) sizes.observe(notices);
        watched = notices;
      }
      const top = notices && notices.childElementCount > 0 && notices.getBoundingClientRect().top;
      setRoom(top ? Math.ceil(window.innerHeight - top) + GAP : 0);
    };
    const changes = new MutationObserver(measure);
    changes.observe(element, { childList: true, subtree: true });
    window.addEventListener('resize', measure);
    measure();
    return () => {
      sizes.disconnect();
      changes.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [holder]);
  return room;
}

// Notices about sending at the bottom of the window, as in Outlook: the time to undo a message
// just sent, a message the provider refused after its editor closed, and one that did not reach
// all its recipients. onOpen opens a message that is a draft again.
export function useSendNotices(onOpen: (id: number) => void, openId: number | undefined) {
  const toasterId = useId('sending');
  const { dispatchToast, dismissToast } = useToastController(toasterId);
  const latest = useRef({ onOpen, openId });
  useEffect(() => {
    latest.current = { onOpen, openId };
  });
  const holder = useRef<HTMLDivElement>(null);
  const room = useNoticeRoom(holder);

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

  // A message that went out, but not to everyone: the server refused some recipients. Without
  // this the message would look as if all of them got it.
  useEffect(
    () =>
      window.outlo.subscribe((event) => {
        if (event.type !== 'drafts.recipientsRefused') return;
        const { subject, addresses } = event.payload;
        const toastId = `incomplete-${Date.now()}`;
        dispatchToast(
          <Toast>
            <ToastTitle>{t('sending.notEveryone')}</ToastTitle>
            <ToastBody>
              {subject || t('reading.noSubject')}
              <br />
              {t('sending.refusedFor')} {addresses.join(', ')}
            </ToastBody>
            <ToastFooter>
              <Link onClick={() => dismissToast(toastId)}>{t('sending.dismiss')}</Link>
            </ToastFooter>
          </Toast>,
          // It stays until the user saw it.
          { toastId, intent: 'warning', timeout: -1 },
        );
      }),
    [dispatchToast, dismissToast],
  );

  const toaster = (
    <div ref={holder}>
      <Toaster toasterId={toasterId} position="bottom-start" inline />
    </div>
  );
  return { toaster, sent, room };
}
