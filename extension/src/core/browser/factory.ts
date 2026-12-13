// Browser family detection and BrowserAdapter factory.
//
// Lets background, options, and popup stay agnostic to Chromium vs Firefox
// without leaking browser-specific checks into the sync engine.

import { createChromiumAdapter, type ChromeBookmarksApi } from './chromium';
import { createFirefoxAdapter, type FirefoxBookmarksApi } from './firefox';
import type { BrowserAdapter } from './types';

export type BrowserFamily = 'chromium' | 'firefox';

export function detectBrowserFamily(runtimeUrl?: string): BrowserFamily {
  if (runtimeUrl?.startsWith('moz-extension://')) return 'firefox';
  const g = globalThis as { browser?: { runtime?: { getURL?: (p: string) => string } } };
  try {
    const url = g.browser?.runtime?.getURL?.('');
    if (url?.startsWith('moz-extension://')) return 'firefox';
  } catch {
    // Ignore restricted/mock runtime contexts.
  }
  if (typeof navigator !== 'undefined' && /Firefox\//i.test(navigator.userAgent)) {
    return 'firefox';
  }
  return 'chromium';
}

export function createBrowserAdapter(
  api: ChromeBookmarksApi | FirefoxBookmarksApi,
  family: BrowserFamily = detectBrowserFamily(),
): BrowserAdapter {
  return family === 'firefox'
    ? createFirefoxAdapter(api as FirefoxBookmarksApi)
    : createChromiumAdapter(api as ChromeBookmarksApi);
}
