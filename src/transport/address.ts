/** An email address split into its structured parts. */
export interface ParsedAddress {
  email: string;
  name?: string;
}

/**
 * Splits RFC 5322-style addresses like `MyApp <no-reply@myapp.com>` into
 * name + email. Providers disagree on the input format: some want the
 * raw string (Postmark, SES From), others structured objects (SendGrid).
 */
export function parseAddress(value: string): ParsedAddress {
  const match = /^\s*(.*?)\s*<\s*([^>]+)\s*>\s*$/.exec(value);
  if (match) {
    const name = match[1].replace(/^"|"$/g, "").trim();
    return { email: match[2].trim(), ...(name ? { name } : {}) };
  }
  return { email: value.trim() };
}

/** Bare email list (no display names) — SES ToAddresses, SendGrid personalizations. */
export function bareEmails(values: readonly string[]): string[] {
  return values.map((v) => parseAddress(v).email);
}
