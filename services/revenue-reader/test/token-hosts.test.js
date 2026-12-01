import test from 'node:test';
import assert from 'node:assert/strict';
import { assertTokenHosts } from '../src/token-hosts.js';

test('revenue-reader refuses hosts outside infodot.co.za and one token sent to two hosts (EA-7, S-11)', () => {
  const ok = { platform: 'a', signals_url: 'https://a.infodot.co.za/s', token_env: 'A' };
  assert.doesNotThrow(() => assertTokenHosts([ok]));
  assert.throws(() => assertTokenHosts([{ ...ok, signals_url: 'https://a.example.com/s' }]), /infodot/);
  assert.throws(() => assertTokenHosts([{ ...ok, signals_url: 'http://a.infodot.co.za/s' }]), /https/);
  assert.throws(() => assertTokenHosts([ok, { platform: 'b', signals_url: 'https://b.infodot.co.za/s', token_env: 'A' }]), /one token, one host/);
});
