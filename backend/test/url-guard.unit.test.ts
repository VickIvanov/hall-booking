/** SSRF guard for webhook URLs (pure; DNS is injected). */
import { describe, expect, it } from 'vitest';
import {
  isAllowlisted,
  isBlockedAddress,
  webhookDestinationProblem,
  webhookUrlProblem,
} from '../src/lib/url-guard';

const policy = { allowedPrefixes: ['http://mock-crm:4000/webhooks/hall-booking'], requireHttps: false };

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '127.1.2.3',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::10.0.0.1',
    'not-an-ip',
  ])('blocks %s', (ip) => expect(isBlockedAddress(ip)).toBe(true));

  it.each(['93.184.215.14', '8.8.8.8', '172.32.0.1', '2a00:1450:4010::8a', '::ffff:8.8.8.8'])(
    'allows public %s',
    (ip) => expect(isBlockedAddress(ip)).toBe(false),
  );
});

describe('webhookUrlProblem (syntactic, on create / update)', () => {
  it('refuses internal hosts, allows public ones and the allowlisted demo prefix only', () => {
    for (const bad of [
      'http://backend:3000/',
      'http://localhost/',
      'http://api.localhost/',
      'http://db.internal/',
      'http://10.0.0.1/',
      'http://[::1]/',
      'http://2130706433/',
      'http://mock-crm:4000/api/reset',
      'http://mock-crm:4000/webhooks/hall-booking/../../api/reset',
      'ftp://example.com/',
      'not a url',
    ]) {
      expect(webhookUrlProblem(bad, policy), bad).not.toBeNull();
    }
    for (const good of [
      'https://example.com/hook',
      'http://hooks.example.com:8080/x',
      'http://mock-crm:4000/webhooks/hall-booking',
      'http://mock-crm:4000/webhooks/hall-booking/sub',
    ]) {
      expect(webhookUrlProblem(good, policy), good).toBeNull();
    }
  });

  it('production requires https except for allowlisted prefixes', () => {
    const prod = { ...policy, requireHttps: true };
    expect(webhookUrlProblem('http://example.com/hook', prod)).not.toBeNull();
    expect(webhookUrlProblem('https://example.com/hook', prod)).toBeNull();
    expect(webhookUrlProblem('http://mock-crm:4000/webhooks/hall-booking', prod)).toBeNull();
  });

  it('allowlist matches scheme + host + port + path boundary, never credentials', () => {
    const p = ['http://mock-crm:4000/webhooks/'];
    expect(isAllowlisted(new URL('http://mock-crm:4000/webhooks/x'), p)).toBe(true);
    expect(isAllowlisted(new URL('https://mock-crm:4000/webhooks/x'), p)).toBe(false);
    expect(isAllowlisted(new URL('http://mock-crm:4001/webhooks/x'), p)).toBe(false);
    expect(isAllowlisted(new URL('http://mock-crm:4000/webhooksX'), p)).toBe(false);
    expect(isAllowlisted(new URL('http://u:p@mock-crm:4000/webhooks/x'), p)).toBe(false);
    const anyPort = ['http://host.docker.internal:*/webhooks/'];
    expect(isAllowlisted(new URL('http://host.docker.internal:53111/webhooks/hall-booking'), anyPort)).toBe(
      true,
    );
    expect(isAllowlisted(new URL('http://host.docker.internal/webhooks/x'), anyPort)).toBe(true);
    expect(isAllowlisted(new URL('http://host.docker.internal:5432/'), anyPort)).toBe(false);
    expect(isAllowlisted(new URL('http://evil.example.com:1/webhooks/'), anyPort)).toBe(false);
  });
});

describe('webhookDestinationProblem (send time, resolved)', () => {
  it('refuses a public-looking name that resolves to a private address (DNS rebinding)', async () => {
    expect(
      await webhookDestinationProblem('https://rebind.example.com/', policy, async () => ['127.0.0.1']),
    ).toMatch(/внутреннюю сеть/);
    expect(
      await webhookDestinationProblem('https://mixed.example.com/', policy, async () => [
        '8.8.8.8',
        '10.0.0.1',
      ]),
    ).not.toBeNull();
    expect(
      await webhookDestinationProblem('https://ok.example.com/', policy, async () => ['8.8.8.8']),
    ).toBeNull();
    expect(
      await webhookDestinationProblem('https://nx.example.com/', policy, async () => {
        throw new Error('ENOTFOUND');
      }),
    ).toMatch(/DNS/);
    // Allowlisted internal targets are not resolved at all.
    let resolved = false;
    expect(
      await webhookDestinationProblem('http://mock-crm:4000/webhooks/hall-booking', policy, async () => {
        resolved = true;
        return ['172.18.0.5'];
      }),
    ).toBeNull();
    expect(resolved).toBe(false);
  });
});
