import { SupportProviders } from '@animegarden/client';
import { btihBase32ToHex, btihHexToBase32 } from '@animegarden/shared';

import type { Resource } from '../schema/index.ts';

/** Exact indexed keys shared by detail lookup and deduplication, with lowercase hex first. */
export function getMagnetVariants(infoHash: string) {
  const upper = infoHash.trim().toUpperCase();
  const isHex = /^[0-9A-F]{40}$/.test(upper);
  const isBase32 = /^[A-Z2-7]{32}$/.test(upper);
  if (!isHex && !isBase32) return [];

  const hex = isHex ? upper.toLowerCase() : btihBase32ToHex(upper);
  const base32 = isBase32 ? upper : btihHexToBase32(hex);
  return [hex, hex.toUpperCase(), base32, base32.toLowerCase()].map(
    (hash) => `magnet:?xt=urn:btih:${hash}`
  );
}

/** Fields used to choose a representative among resources sharing a BTIH. */
type Candidate = Pick<Resource, 'id' | 'provider' | 'createdAt' | 'isDeleted' | 'duplicatedId'>;

/** Use the same provider order and tie breakers for duplicate maintenance and detail lookup. */
export function compareDuplicateResources(lhs: Candidate, rhs: Candidate) {
  const provider = SupportProviders.indexOf(lhs.provider) - SupportProviders.indexOf(rhs.provider);
  if (provider !== 0) return provider;

  return lhs.createdAt.getTime() - rhs.createdAt.getTime() || lhs.id - rhs.id;
}

/** Prefer the live root shown in aggregate lists, even if its Web detail is hidden. */
export function compareInfoHashMatches(lhs: Candidate, rhs: Candidate) {
  // Only lookup honors existing markers. Writers must be able to elect a new root.
  function rank(row: Candidate) {
    if (row.isDeleted === true) return 3;
    if (row.isDeleted === null) return 2;
    return row.duplicatedId === null ? 0 : 1;
  }

  return rank(lhs) - rank(rhs) || compareDuplicateResources(lhs, rhs);
}
