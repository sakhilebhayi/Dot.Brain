/**
 * Which host each credential may be sent to (EA-7, S-11). The collector and the
 * guardian hold every platform token plus the Dot.Memory write token in one
 * process; a manifest that pointed DOT_MEMORY_TOKEN (or any token) at another
 * host would have sent it there on the next run. A manifest edit cannot change
 * this map: adding a platform means adding its line here, in code the owner
 * reviews (CODEOWNERS).
 */
export const TOKEN_HOSTS = Object.freeze({
  DOT_CENTRAL_GUARDIAN_TOKEN: 'central.infodot.co.za',
  DOT_CHARTS_GUARDIAN_TOKEN: 'charts.infodot.co.za',
  DOT_DOCS_GUARDIAN_TOKEN: 'doc.infodot.co.za',
  DOT_DOPEMINE_GUARDIAN_TOKEN: 'dopemine.infodot.co.za',
  DOT_ENGAGE_GUARDIAN_TOKEN: 'engage.infodot.co.za',
  DOT_FORMS_GUARDIAN_TOKEN: 'forms.infodot.co.za',
  DOT_MEMORY_TOKEN: 'memory.infodot.co.za',
  DOT_MINES_GUARDIAN_TOKEN: 'mines.infodot.co.za',
  DOT_PRESS_GUARDIAN_TOKEN: 'pres.infodot.co.za',
  DOT_PROJECTS_GUARDIAN_TOKEN: 'projects.infodot.co.za',
  DOT_SHEET_GUARDIAN_TOKEN: 'sheets.infodot.co.za',
});

/** Throw unless every manifest sends its token only to that token's own host, over https. */
export function assertTokenHosts(manifests) {
  for (const manifest of manifests) {
    const allowed = TOKEN_HOSTS[manifest.token_env];
    let url;
    try { url = new URL(manifest.health_url); } catch { url = null; }
    if (!allowed) {
      throw new Error(`${manifest.platform}: token ${manifest.token_env} has no host in TOKEN_HOSTS (token-hosts.js); add it there before enrolling`);
    }
    if (!url || url.protocol !== 'https:' || url.hostname !== allowed) {
      throw new Error(`${manifest.platform}: token ${manifest.token_env} may only be sent to https://${allowed}`);
    }
  }
  return manifests;
}
