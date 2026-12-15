// UI tests never reach the owner's notebooks.
//
// Mode: local-only (verification tooling).
//
// The browser UI checks (verify-ui, verify-board-ui, verify-knowledge-ui)
// drive the local app, by default the owner's own dev server on
// http://127.0.0.1:5173, and that app talks to the owner's bridge. A test page
// is a local Mind Atlas like any other: it sends its notebook to the bridge
// through the atlas link, and the bridge keeps it as a space. On 2026-12-14
// that is how test fixtures ("Nested Root", "Imported Book", "Research Plan",
// "FreeMind Root") replaced the owner's space and joined the space list.
//
// Every browser context a UI check opens is therefore cut off from the
// bridge's notebook APIs: the atlas link, cloud saves and spaces. A check
// that needs one of them routes it itself with page.route, which Playwright
// runs before these context routes, so the check still sees its own fixture
// and the owner's files are never read or written.

/** Bridge paths that read or write the owner's notebooks and spaces. */
export const OWNER_DATA_API = /^\/api\/(?:atlas-link|cloud|spaces)(?:\/|$)/;

/** Whether a request would reach the owner's notebooks. */
export function isOwnerDataRequest(url) {
  try {
    const parsed = url instanceof URL ? url : new URL(String(url));
    return OWNER_DATA_API.test(parsed.pathname);
  } catch {
    return false;
  }
}

const refused = { blocked: 0 };

/** How many requests the isolation answered in place of the bridge. */
export function blockedOwnerDataRequests() {
  return refused.blocked;
}

/** Answers this context's notebook API requests here, never at the bridge. */
export async function isolateContext(context) {
  await context.route(isOwnerDataRequest, (route) => {
    refused.blocked += 1;
    return route.fulfill({
      status: 503,
      contentType: "application/json",
      headers: { "Access-Control-Allow-Origin": "*" },
      body: JSON.stringify({ error: "UI test isolation: the owner's notebooks are not reachable from tests." }),
    });
  });
  return context;
}

/** Makes every context and page this browser opens isolated. */
export function isolateBrowser(browser) {
  const newContext = browser.newContext.bind(browser);
  const newPage = browser.newPage.bind(browser);
  browser.newContext = async (options) => isolateContext(await newContext(options));
  browser.newPage = async (options) => {
    const page = await newPage(options);
    await isolateContext(page.context());
    return page;
  };
  return browser;
}
