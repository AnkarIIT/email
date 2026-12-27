import type { CheckResult, CheckStatus, DoctorReport } from "./types.js";

const GLYPH: Record<CheckStatus, string> = { pass: "✓", warn: "⚠", fail: "✗", info: "ℹ" };
const LABEL: Record<CheckStatus, string> = { pass: "pass", warn: "warn", fail: "FAIL", info: "info" };

interface Painter {
  (s: string): string;
}

function palette(enabled: boolean): Record<CheckStatus | "bold" | "dim", Painter> {
  if (!enabled) {
    const plain: Painter = (s) => s;
    return { pass: plain, warn: plain, fail: plain, info: plain, bold: plain, dim: plain };
  }
  const wrap = (code: string): Painter => (s) => `\x1b[${code}m${s}\x1b[0m`;
  return {
    pass: wrap("32"),
    warn: wrap("33"),
    fail: wrap("31"),
    info: wrap("36"),
    bold: wrap("1"),
    dim: wrap("2"),
  };
}

function supportsColor(): boolean {
  return process.stdout.isTTY === true && !process.env.NO_COLOR;
}

/** Renders a DoctorReport as a human-readable terminal report. */
export function renderReport(report: DoctorReport, options: { color?: boolean } = {}): string {
  const c = palette(options.color ?? supportsColor());
  const lines: string[] = [];
  lines.push(c.bold(`mailkey doctor — deliverability report for ${report.domain}`), "");

  for (const result of report.results as CheckResult[]) {
    const tag = `${GLYPH[result.status]} ${LABEL[result.status]}`.padEnd(9);
    lines.push(`  ${c[result.status](tag)} ${c.bold(result.title)} — ${result.detail}`);
    if (result.fix) lines.push(`    ${c.dim(`↳ ${result.fix}`)}`);
  }

  const count = (status: CheckStatus) => report.results.filter((r) => r.status === status).length;
  lines.push("");
  lines.push(
    c.bold(
      `Summary: ${count("pass")} pass, ${count("warn")} warning(s), ${count("fail")} failure(s), ${count("info")} note(s)`,
    ),
  );
  if (report.exitCode !== 0) {
    lines.push(c.dim("→ fix the failures above before betting your reputation on this sending path."));
  }
  return lines.join("\n");
}
