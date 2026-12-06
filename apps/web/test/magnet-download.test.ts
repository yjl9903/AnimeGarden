import { describe, expect, it } from 'vitest';

import { getMagnetDownloadURL } from '../src/utils/url';

const magnet = 'magnet:?xt=urn:btih:765fcf5524c805231d25f74d4c90c41a5abab6dc';
const tracker = '&tr=https%3A%2F%2Ftracker.example%2Fannounce';

describe('magnet download links', () => {
  it('preserves the original href up to the quoted Windows Chrome limit', () => {
    expect(getMagnetDownloadURL(magnet)).toBe(magnet);
    const exact = tracker.padEnd(2046 - magnet.length, 'a');
    expect(getMagnetDownloadURL(magnet, exact)).toBe(magnet + exact);
    expect(getMagnetDownloadURL(magnet, exact + tracker)).toBe(magnet + exact);
    expect(getMagnetDownloadURL(magnet, exact + 'a')).toBe(magnet);
  });

  it('keeps complete trackers in order on a long magnet', () => {
    const trackers = Array.from({ length: 100 }, (_, i) => tracker + i);
    const href = getMagnetDownloadURL(magnet, trackers.join(''));
    expect(href.startsWith(magnet + trackers[0])).toBe(true);
    expect(href.length).toBeLessThanOrEqual(2046);
    const kept = new URL(href).searchParams.getAll('tr').length;
    expect(href).toBe(magnet + trackers.slice(0, kept).join(''));
    expect((href + trackers[kept]).length).toBeGreaterThan(2046);
  });

  it('counts the percent-encoded bytes of non-ASCII parameters', () => {
    const params = tracker + '&dn=' + '音乐'.repeat(150);
    expect((magnet + params).length).toBeLessThan(2046);
    expect(getMagnetDownloadURL(magnet, params)).toBe(magnet + tracker);
  });
});
