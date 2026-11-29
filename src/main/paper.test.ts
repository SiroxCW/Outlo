import { describe, expect, it } from 'vitest';
import { paperFor } from './paper';

describe('the paper of a region', () => {
  it('is Letter in the Americas that use it, A4 elsewhere and when unknown', () => {
    expect(['en-US', 'en_CA', 'es-MX', 'fr-ca'].map(paperFor)).toEqual([
      'Letter',
      'Letter',
      'Letter',
      'Letter',
    ]);
    expect(['de-DE', 'en-GB', 'en', 'C', '', 'sr-Latn-RS'].map(paperFor)).toEqual([
      'A4',
      'A4',
      'A4',
      'A4',
      'A4',
      'A4',
    ]);
  });
});
