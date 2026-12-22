/**
 * Universal URL compaction helpers for reducing token bloat in tab listings,
 * markdown reads, and accessibility snapshots without losing origin/path context.
 */

const URL_IN_TEXT_RE = /https?:\/\/[^\s)\]>"'`]+/g;

export function compactUrl(rawUrl: string, maxLen = 160): string {
  if (!rawUrl || rawUrl.length <= maxLen) return rawUrl;
  try {
    const u = new URL(rawUrl);
    const pathPart = u.pathname.length > 96 ? `${u.pathname.slice(0, 95)}…` : u.pathname;
    const searchPart = u.search ? `?…[+${u.search.length}c]` : '';
    const hashPart = u.hash ? `#…[+${u.hash.length}c]` : '';
    const compacted = `${u.origin}${pathPart}${searchPart}${hashPart}`;
    if (compacted.length < rawUrl.length) {
      return compacted;
    }
  } catch {
    // Fallback for malformed URLs
  }
  return `${rawUrl.slice(0, Math.max(16, maxLen - 1))}…`;
}

export function compactUrlsInText(text: string, maxLen = 160): string {
  if (!text || text.length < maxLen) return text;
  return text.replace(URL_IN_TEXT_RE, match => {
    // Preserve trailing punctuation commonly attached in prose/markdown
    const trimmed = match.replace(/[.,;:!?]+$/, '');
    const trailing = match.slice(trimmed.length);
    return `${compactUrl(trimmed, maxLen)}${trailing}`;
  });
}

export function compactTitle(rawTitle: string, maxLen = 140): string {
  if (!rawTitle) return '';
  const collapsed = rawTitle.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}
