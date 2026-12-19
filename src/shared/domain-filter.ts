/**
 * Parses a comma-, semicolon-, or newline-separated list of sensitive domain
 * rules (e.g. `*.bank, paypal.com`) into normalized unique lowercase rules.
 */
export function parseBlockedDomainRules(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const part of raw.split(/[\n,;]+/)) {
    let token = part.trim().toLowerCase();
    if (!token) continue;
    token = token.replace(/^[a-z]+:\/\//, '');
    const slashIdx = token.indexOf('/');
    if (slashIdx !== -1) token = token.slice(0, slashIdx);
    const colonIdx = token.indexOf(':');
    if (colonIdx !== -1) token = token.slice(0, colonIdx);
    token = token.replace(/^\.+|\.+$/g, '');
    if (!token || token === '*' || token === '*.') continue;
    if (!seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }

  return out;
}

/**
 * Checks whether an http/https URL matches any sensitive-domain rule.
 * Supports exact host/domain suffixes (e.g. `paypal.com` matches `paypal.com`
 * and `www.paypal.com`) and wildcard prefixes (`*.bank` matches `chase.bank`
 * and `login.chase.bank`, `*.chase.com` matches subdomains of `chase.com`).
 */
export function matchBlockedDomain(
  url: string,
  rules: readonly string[],
): string | null {
  if (!url || rules.length === 0) return null;
  let hostname: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
  if (!hostname) return null;

  for (const rawRule of rules) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(2);
      if (!suffix) continue;
      if (hostname.endsWith(`.${suffix}`) || hostname === suffix) {
        return rawRule;
      }
      continue;
    }
    if (hostname === rule || hostname.endsWith(`.${rule}`)) {
      return rawRule;
    }
  }

  return null;
}
