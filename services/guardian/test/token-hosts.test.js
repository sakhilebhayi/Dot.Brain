import test from 'node:test';
import assert from 'node:assert/strict';
import { assertTokenHosts } from '../src/token-hosts.js';
import { loadManifests } from '../src/registry.js';

test('every committed guardian manifest sends its token only to that token\'s own host (EA-7, S-11)', () => {
  const manifests = loadManifests(new URL('../../../platforms/guardian', import.meta.url).pathname);
  assert.doesNotThrow(() => assertTokenHosts(manifests));
  assert.throws(() => assertTokenHosts([{ ...manifests[0], health_url: 'https://evil.example/guardian/health' }]), /may only be sent/);
});
