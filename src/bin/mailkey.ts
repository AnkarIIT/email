#!/usr/bin/env node
/**
 * mailkey CLI — `mailkey doctor` pre-flights a domain for deliverability
 * (SPF/DKIM/DMARC, PTR, blocklists, port 25). See docs/DELIVERABILITY.md.
 */
import { readFileSync } from "node:fs";
import { CliUsageError, parseDoctorArgs } from "../doctor/cli-args.js";
import { renderReport } from "../doctor/report.js";
import { runDoctor } from "../doctor/run.js";

const USAGE = `mailkey — embeddable OTP + transactional email

Usage:
  mailkey doctor <domain> [options]

Options:
  --ip <address>       sending IP — enables PTR and blocklist checks
  --host <host>        SMTP host for the port-25 probe (default: primary MX)
  --selector <name>    extra DKIM selector to probe (repeatable)
  --json               machine-readable output
  -h, --help           this help
  --version            print version

Examples:
  mailkey doctor myapp.com
  mailkey doctor myapp.com --ip 203.0.113.10 --selector s1
`;

function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

try {
  const args = parseDoctorArgs(process.argv.slice(2));
  if (args.help || (args.command === null && args.domain === null && !args.version)) {
    console.log(USAGE);
    process.exit(args.help ? 0 : 1);
  }
  if (args.version) {
    console.log(version());
    process.exit(0);
  }
  if (args.command !== "doctor" || !args.domain) {
    console.error(`Error: expected "mailkey doctor <domain>".`);
    console.error("Run `mailkey --help` for usage.");
    process.exit(1);
  }

  const report = await runDoctor({
    domain: args.domain,
    ip: args.ip,
    smtpHost: args.smtpHost,
    selectors: args.selectors,
  });
  console.log(args.json ? JSON.stringify(report, null, 2) : renderReport(report));
  process.exit(report.exitCode);
} catch (err) {
  if (err instanceof CliUsageError) {
    console.error(`Error: ${err.message}`);
    console.error("Run `mailkey --help` for usage.");
    process.exit(1);
  }
  throw err;
}
