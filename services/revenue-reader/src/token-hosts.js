/**
 * Where a credential may be sent (EA-7, S-11). revenue-reader has no enrolled
 * platforms yet; before one is enrolled this makes sure a manifest cannot send
 * a token to a host outside *.infodot.co.za, nor one token to two hosts
 * (one token, one platform).
 */
const HOST = /^[a-z0-9-]+\.infodot\.co\.za$/;

export function assertTokenHosts(manifests) {
  const hostFor = new Map();
  for (const manifest of manifests) {
    let url;
    try { url = new URL(manifest.signals_url); } catch { url = null; }
    if (!url || url.protocol !== 'https:' || !HOST.test(url.hostname)) {
      throw new Error(`${manifest.platform}: signals_url must be https on a *.infodot.co.za host`);
    }
    const seen = hostFor.get(manifest.token_env);
    if (seen && seen !== url.hostname) {
      throw new Error(`${manifest.platform}: token ${manifest.token_env} is already sent to ${seen}; one token, one host`);
    }
    hostFor.set(manifest.token_env, url.hostname);
  }
  return manifests;
}
