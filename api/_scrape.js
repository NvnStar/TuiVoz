/** HTML scraper façade: voz.vn pages → XenForo REST-shaped payloads (fallback when /api is blocked). */

// Tiny sync helpers stay static (http.js + base.js only); the parser/write groups
// (~150 KB behind router.js) load on the first scrape call so requests that never
// scrape don't parse them.
import { forumCookieHeader, hasForumSession, isChallenge, fetchAttachment } from './_scrape/http.js';

export { forumCookieHeader, hasForumSession, isChallenge, fetchAttachment };

let routerPromise = null;

export async function scrapeXf(options) {
  if (!routerPromise) {
    routerPromise = import('./_scrape/router.js').catch((err) => {
      routerPromise = null;
      throw err;
    });
  }
  const { scrapeXf: run } = await routerPromise;
  return run(options);
}
