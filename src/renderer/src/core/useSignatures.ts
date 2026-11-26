import { useCallback, useEffect, useState } from 'react';
import type { Signature } from '@shared/api';
import { useCoreEvents } from './events';

// The signatures of all accounts. Reload brings a change made here at once, without waiting
// for the core to announce it.
export function useSignatures(): { signatures: Signature[] | undefined; reload(): void } {
  const [signatures, setSignatures] = useState<Signature[]>();
  const reload = useCallback(() => {
    window.outlo.request('signatures.list', undefined).then(setSignatures, () => undefined);
  }, []);
  useEffect(reload, [reload]);
  useCoreEvents(
    (event) => event.type === 'signatures.changed' || event.type === 'accounts.changed',
    reload,
  );
  return { signatures, reload };
}
