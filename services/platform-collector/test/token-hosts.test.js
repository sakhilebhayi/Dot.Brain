import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { assertTokenHosts, TOKEN_HOSTS } from '../src/token-hosts.js';
import { loadManifests } from '../src/registry.js';

const DIR = fileURLToPath(new URL('../../../platforms/collector', import.meta.url));

test('every committed collector manifest sends its token only to that token\'s own host', () => {
  assert.doesNotThrow(() => assertTokenHosts(loadManifests(DIR)));
});

test('a manifest pointing the Memory write token elsewhere is refused (EA-7, S-11)', () => {
  const evil = { platform: 'dot-x', health_url: 'https://collector.example.com/h', token_env: 'DOT_MEMORY_TOKEN' };
  assert.throws(() => assertTokenHosts([evil]), /may only be sent to https:\/\/memory\.infodot\.co\.za/);
  const swapped = { platform: 'dot-mines', health_url: 'https://central.infodot.co.za/guardian/health', token_env: 'DOT_MINES_GUARDIAN_TOKEN' };
  assert.throws(() => assertTokenHosts([swapped]), /mines\.infodot\.co\.za/);
  assert.throws(() => assertTokenHosts([{ platform: 'p', health_url: 'https://p.infodot.co.za/h', token_env: 'SOME_OTHER_SECRET' }]), /no host in TOKEN_HOSTS/);
});

test('the guardian and the collector carry the same token map', () => {
  const guardian = readFileSync(new URL('../../guardian/src/token-hosts.js', import.meta.url), 'utf8');
  for (const [token, host] of Object.entries(TOKEN_HOSTS)) {
    assert.ok(guardian.includes(`${token}: '${host}'`), token);
  }
});
