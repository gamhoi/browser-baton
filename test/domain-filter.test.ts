import assert from 'node:assert/strict';
import test from 'node:test';
import {
  matchBlockedDomain,
  parseBlockedDomainRules,
} from '../src/shared/domain-filter.js';

test('parseBlockedDomainRules normalizes separators, schemes, paths, and duplicates', () => {
  const rules = parseBlockedDomainRules(
    ' *.bank, https://www.PayPal.com/signin ; paypal.com\n*.chase.com:8443/login\n , ',
  );
  assert.deepEqual(rules, ['*.bank', 'www.paypal.com', 'paypal.com', '*.chase.com']);
});

test('matchBlockedDomain matches exact domains, subdomains, and *.tld wildcards', () => {
  const rules = parseBlockedDomainRules('*.bank, paypal.com, *.internal.corp');

  assert.equal(matchBlockedDomain('https://paypal.com/checkout', rules), 'paypal.com');
  assert.equal(matchBlockedDomain('https://www.paypal.com/myaccount', rules), 'paypal.com');
  assert.equal(matchBlockedDomain('https://evilpaypal.com/', rules), null);

  assert.equal(matchBlockedDomain('https://chase.bank/login', rules), '*.bank');
  assert.equal(matchBlockedDomain('https://login.chase.bank/', rules), '*.bank');
  assert.equal(matchBlockedDomain('https://bank.example.com/', rules), null);

  assert.equal(
    matchBlockedDomain('https://sso.internal.corp/auth', rules),
    '*.internal.corp',
  );
  assert.equal(matchBlockedDomain('chrome://extensions', rules), null);
  assert.equal(matchBlockedDomain('about:blank', rules), null);
});
