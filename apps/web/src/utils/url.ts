import { FEED_HOST, KEEPSHARE_ID } from '~build/env';

import { track } from './umami';

type MagnetClickEvent = {
  preventDefault: () => void;
  stopPropagation: () => void;
};

export function splitMagnetURL(magnet: string) {
  return magnet?.split('&')[0] ?? '';
}

/** Builds a magnet href that Windows Chrome can pass to an external download client. */
export function getMagnetDownloadURL(magnet: string, tracker = '') {
  const href = magnet + tracker;
  if (!href.startsWith('magnet:?')) return href;

  // Chrome 137 counts the surrounding quotes toward its 2,048-byte launch limit.
  const maxLength = 2048 - 2;
  const encoded = new URL(href).href;
  if (encoded.length <= maxLength) return href;

  // Resource magnets start with the info hash. Keep only whole parameters after it.
  const end = encoded.lastIndexOf('&', maxLength);
  return end === -1 ? href : encoded.slice(0, end);
}

/** Opens magnet links without letting analytics/router code treat them as page navigation. */
export function openMagnetLink(
  event: MagnetClickEvent,
  href: string,
  resource: string,
  source: string
) {
  event.preventDefault();
  event.stopPropagation();
  track('download', { resource, source });
  window.location.assign(href);
}

/** Builds the KeepShare player URL for a magnet link. */
export function getKeepShareURL(magnet: string) {
  const url = magnet.split('&')[0];
  return `https://keepshare.cc/${KEEPSHARE_ID}/${encodeURIComponent(url)}`;
}

export function getFeedURL(search?: string) {
  return `https://${FEED_HOST}/feed.xml${search ?? ''}`;
}

export function getCollectionFeedURL(hsh: string) {
  return `https://${FEED_HOST}/collection/${hsh}/feed.xml`;
}
