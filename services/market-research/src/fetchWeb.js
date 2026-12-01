import { isAllowed } from './robots.js';

// Strips scripts/styles then all remaining tags -- a pragmatic
// "good enough for LLM context" text extraction, not a polished
// reader-view algorithm. Documented as a known limitation, not a claim
// of production-grade content extraction.
function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTitle(html) {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? match[1].trim() : null;
}

/** Bounds on any fetch the research CLI makes (EA-7, S-15). */
export const FETCH_TIMEOUT_MS = 15000;
export const MAX_BODY_CHARS = 2 * 1024 * 1024;

export async function readCapped(response) {
  const text = await response.text();
  if (text.length > MAX_BODY_CHARS) throw new Error(`response larger than ${MAX_BODY_CHARS} characters`);
  return text;
}

export async function fetchWebPage(url) {
  const allowed = await isAllowed(url);
  if (!allowed) {
    throw new Error(`Fetching ${url} is disallowed by robots.txt`);
  }

  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`);
  }
  // robots.txt was checked for the URL asked for; a redirect to another
  // origin or path is checked again before its body is used.
  if (response.url && response.url !== url && !(await isAllowed(response.url))) {
    throw new Error(`Fetching ${url} redirected to ${response.url}, which robots.txt disallows`);
  }

  const html = await readCapped(response);

  return {
    url,
    title: extractTitle(html),
    text: htmlToText(html),
    fetchedAt: new Date().toISOString(),
  };
}
