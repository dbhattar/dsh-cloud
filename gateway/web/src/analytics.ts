/**
 * Google Analytics 4 page views (docs/analytics.md). The gateway embeds the measurement id only in the pages that may carry it.
 *
 * What is sent, and what is not: one page view per load with a page name and a path in which numeric ids are replaced by ":id".
 * Never the query string or fragment (sign-in links carry invite codes and return paths), never the referrer, never the address
 * or any account id, and nothing from inside the workspace frame (the tag runs in the outer page only). Ads features are off.
 * Browsers that send Do Not Track or Global Privacy Control are not measured at all.
 */

/** The path as analytics sees it: no query, no fragment, ids hidden. */
export function safePath(pathname: string): string {
  return pathname.replace(/\/\d+(?=\/|$)/g, '/:id').slice(0, 100) || '/';
}

export function optedOut(nav: { doNotTrack?: string | null; globalPrivacyControl?: boolean | undefined }): boolean {
  return nav.doNotTrack === '1' || nav.globalPrivacyControl === true;
}

export function startAnalytics(id: string, page: string): void {
  if (!/^G-[A-Z0-9]{4,20}$/.test(id)) return;
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  if (optedOut({ doNotTrack: nav.doNotTrack, globalPrivacyControl: nav.globalPrivacyControl })) return;
  const w = window as unknown as { dataLayer?: unknown[]; gtag?: (...a: unknown[]) => void };
  w.dataLayer = w.dataLayer || [];
  w.gtag = function () { (w.dataLayer as unknown[]).push(arguments); };
  w.gtag('js', new Date());
  w.gtag('config', id, {
    send_page_view: false,
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
    page_location: location.origin + safePath(location.pathname),
    page_referrer: '',
  });
  w.gtag('event', 'page_view', { page_location: location.origin + safePath(location.pathname), page_referrer: '', page_title: page });
  const s = document.createElement('script');
  s.async = true;
  s.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}`;
  document.head.appendChild(s);
}
