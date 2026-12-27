import { describe, expect, it } from "vitest";
import { checkBlocklists } from "../src/doctor/blocklist.js";
import { parseDoctorArgs, CliUsageError } from "../src/doctor/cli-args.js";
import { checkDkim } from "../src/doctor/dkim.js";
import { checkDmarc } from "../src/doctor/dmarc.js";
import { checkPort25, checkPtr } from "../src/doctor/network.js";
import { renderReport } from "../src/doctor/report.js";
import { checkSpf, parseSpf } from "../src/doctor/spf.js";
import { runDoctor } from "../src/doctor/run.js";
import type { DoctorDeps } from "../src/doctor/types.js";

// ---------------------------------------------------------------------------
// Fake DNS/network surface — no test ever touches the real network.
// ---------------------------------------------------------------------------

interface FakeDns {
  txt: Record<string, string[][]>;
  a: Record<string, string[]>;
  mx: Record<string, { exchange: string; priority: number }[]>;
  ptr: Record<string, string[]>;
  port25?: { ok: true } | { ok: false; error: string };
}

const ENOTFOUND = (name: string) => Object.assign(new Error(`query ${name} ENOTFOUND`), { code: "ENOTFOUND" });

function makeDeps(fake: FakeDns): DoctorDeps {
  return {
    async resolveTxt(name) {
      if (!(name in fake.txt)) throw ENOTFOUND(name);
      return fake.txt[name];
    },
    async resolveMx(name) {
      if (!(name in fake.mx)) throw ENOTFOUND(name);
      return fake.mx[name];
    },
    async resolveA(name) {
      if (!(name in fake.a)) throw ENOTFOUND(name);
      return fake.a[name];
    },
    async reverse(ip) {
      if (!(ip in fake.ptr)) throw ENOTFOUND(ip);
      return fake.ptr[ip];
    },
    async connectPort() {
      return fake.port25 ?? { ok: false, error: "connect EACCES" };
    },
  };
}

const emptyFake: FakeDns = { txt: {}, a: {}, mx: {}, ptr: {} };

// ---------------------------------------------------------------------------
// SPF
// ---------------------------------------------------------------------------

describe("doctor/spf", () => {
  it("parses lookup-consuming mechanisms per RFC 7208", () => {
    const spf = parseSpf("v=spf1 include:_spf.google.com a mx:backup.com ptr exists:x.com ip4:1.2.3.4 redirect=_spf2.com ~all");
    expect(spf.lookupCount).toBe(6); // include, a, mx, ptr, exists, redirect
    expect(spf.redirect).toBe("_spf2.com");
    expect(spf.all).toBe("~");
    expect(spf.hasIp4).toBe(true);
    expect(spf.hasIp6).toBe(false);
  });

  it("treats a bare 'all' as +all and ignores ip4 in lookup count", () => {
    const spf = parseSpf("v=spf1 ip4:1.2.3.4 ip6:::1 all");
    expect(spf.all).toBe("+");
    expect(spf.lookupCount).toBe(0);
  });

  it("fails when no SPF record exists", async () => {
    const r = await checkSpf(makeDeps({ ...emptyFake, txt: { "d.com": [["v=DMARC1; p=none"]] } }), "d.com");
    expect(r.status).toBe("fail");
    expect(r.fix).toMatch(/TXT record at the apex/);
  });

  it("fails when more than one SPF record exists", async () => {
    const r = await checkSpf(
      makeDeps({ ...emptyFake, txt: { "d.com": [["v=spf1 ~all"], ["v=spf1 -all"]] } }),
      "d.com",
    );
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("2 SPF records");
  });

  it("fails on +all (anyone may send as the domain)", async () => {
    const r = await checkSpf(makeDeps({ ...emptyFake, txt: { "d.com": [["v=spf1 +all"]] } }), "d.com");
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("+all");
  });

  it("passes a sane softfail record and reports lookups", async () => {
    const r = await checkSpf(
      makeDeps({ ...emptyFake, txt: { "d.com": [["v=spf1 mx a ip4:1.2.3.4 ~all"]] } }),
      "d.com",
    );
    expect(r.status).toBe("pass");
    expect(r.detail).toContain("2 DNS lookups"); // ip4 doesn't consume a lookup
    expect(r.detail).toContain("~all (softfail)");
  });

  it("warns when the record has no all mechanism", async () => {
    const r = await checkSpf(makeDeps({ ...emptyFake, txt: { "d.com": [["v=spf1 mx"]] } }), "d.com");
    expect(r.status).toBe("warn");
    expect(r.fix).toContain("~all");
  });

  it("fails past the 10-lookup limit and warns near it", async () => {
    const many = (n: number) => `v=spf1 ${Array.from({ length: n }, (_, i) => `include:spf${i}.com`).join(" ")} ~all`;
    const over = await checkSpf(makeDeps({ ...emptyFake, txt: { "d.com": [[many(11)]] } }), "d.com");
    expect(over.status).toBe("fail");
    expect(over.detail).toContain("10-lookup limit");

    const near = await checkSpf(makeDeps({ ...emptyFake, txt: { "d.com": [[many(9)]] } }), "d.com");
    expect(near.status).toBe("warn");
  });

  it("treats a redirect= record as delegated policy, not a missing all", async () => {
    const r = await checkSpf(
      makeDeps({ ...emptyFake, txt: { "d.com": [["v=spf1 redirect=_spf.provider.com"]] } }),
      "d.com",
    );
    expect(r.status).toBe("info");
    expect(r.detail).toContain("delegated");
    expect(r.fix).toContain("_spf.provider.com");
  });
});

// ---------------------------------------------------------------------------
// DMARC
// ---------------------------------------------------------------------------

describe("doctor/dmarc", () => {
  it("fails when the record is missing", async () => {
    const r = await checkDmarc(makeDeps(emptyFake), "d.com");
    expect(r.status).toBe("fail");
    expect(r.fix).toContain("_dmarc.d.com");
  });

  it("fails on a DMARC1 record without a p= tag", async () => {
    const r = await checkDmarc(
      makeDeps({ ...emptyFake, txt: { "_dmarc.d.com": [["v=DMARC1; rua=mailto:d@d.com"]] } }),
      "d.com",
    );
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("p=");
  });

  it("warns on p=none (monitoring only)", async () => {
    const r = await checkDmarc(
      makeDeps({ ...emptyFake, txt: { "_dmarc.d.com": [["v=DMARC1; p=none; rua=mailto:d@d.com"]] } }),
      "d.com",
    );
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("monitors");
  });

  it("passes on enforcing policies and notes a missing rua", async () => {
    const withRua = await checkDmarc(
      makeDeps({ ...emptyFake, txt: { "_dmarc.d.com": [["v=DMARC1; p=quarantine; rua=mailto:d@d.com"]] } }),
      "d.com",
    );
    expect(withRua.status).toBe("pass");

    const noRua = await checkDmarc(
      makeDeps({ ...emptyFake, txt: { "_dmarc.d.com": [["v=DMARC1; p=reject"]] } }),
      "d.com",
    );
    expect(noRua.status).toBe("pass");
    expect(noRua.detail).toContain("rua=");
  });
});

// ---------------------------------------------------------------------------
// DKIM
// ---------------------------------------------------------------------------

describe("doctor/dkim", () => {
  it("passes when a common selector resolves", async () => {
    const r = await checkDkim(
      makeDeps({ ...emptyFake, txt: { "resend._domainkey.d.com": [["p=MIGfMA0GCSqGSIb3"]] } }),
      "d.com",
    );
    expect(r.status).toBe("pass");
    expect(r.detail).toContain("resend");
  });

  it("warns when no common selector resolves and honours --selector", async () => {
    const warn = await checkDkim(makeDeps(emptyFake), "d.com");
    expect(warn.status).toBe("warn");
    expect(warn.fix).toContain("--selector");

    const custom = await checkDkim(
      makeDeps({ ...emptyFake, txt: { "mykey._domainkey.d.com": [["p=MIIBIjANBgkq"]] } }),
      "d.com",
      ["mykey"],
    );
    expect(custom.status).toBe("pass");
    expect(custom.detail).toContain("mykey");
  });
});

// ---------------------------------------------------------------------------
// Blocklists
// ---------------------------------------------------------------------------

describe("doctor/blocklists", () => {
  const ip = "1.2.3.4";
  const rev = "4.3.2.1";

  it("passes when no DNSBL lists the IP", async () => {
    const r = await checkBlocklists(makeDeps(emptyFake), ip);
    expect(r.status).toBe("pass");
    expect(r.detail).toContain("3/3");
  });

  it("fails when an IP is listed", async () => {
    const r = await checkBlocklists(
      makeDeps({ ...emptyFake, a: { [`${rev}.bl.spamcop.net`]: ["127.0.0.4"] } }),
      ip,
    );
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("spamcop");
  });

  it("surfaces Spamhaus public-resolver refusals as info, not pass", async () => {
    const a: Record<string, string[]> = {};
    for (const list of ["zen.spamhaus.org", "bl.spamcop.net", "dnsbl.sorbs.net"]) {
      a[`${rev}.${list}`] = ["127.255.255.254"];
    }
    const r = await checkBlocklists(makeDeps({ ...emptyFake, a }), ip);
    expect(r.status).toBe("info");
    expect(r.fix).toContain("check.spamhaus.org");
  });
});

// ---------------------------------------------------------------------------
// PTR / rDNS + port 25
// ---------------------------------------------------------------------------

describe("doctor/network", () => {
  it("fails without a PTR record", async () => {
    const r = await checkPtr(makeDeps(emptyFake), "1.2.3.4");
    expect(r.status).toBe("fail");
    expect(r.fix).toMatch(/PTR/);
  });

  it("passes on a forward-confirmed PTR and warns on a mismatch", async () => {
    const good = await checkPtr(
      makeDeps({ ...emptyFake, ptr: { "1.2.3.4": ["mail.d.com"] }, a: { "mail.d.com": ["1.2.3.4"] } }),
      "1.2.3.4",
    );
    expect(good.status).toBe("pass");

    const bad = await checkPtr(
      makeDeps({ ...emptyFake, ptr: { "1.2.3.4": ["mail.d.com"] }, a: { "mail.d.com": ["9.9.9.9"] } }),
      "1.2.3.4",
    );
    expect(bad.status).toBe("warn");
    expect(bad.detail).toContain("forward-confirm");
  });

  it("passes an open port 25 and warns on a blocked one", async () => {
    const open = await checkPort25(makeDeps({ ...emptyFake, port25: { ok: true } }), "mx.d.com");
    expect(open.status).toBe("pass");

    const blocked = await checkPort25(
      makeDeps({ ...emptyFake, port25: { ok: false, error: "connection timed out" } }),
      "mx.d.com",
    );
    expect(blocked.status).toBe("warn");
    expect(blocked.fix).toContain("587");
  });
});

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

describe("doctor/cli-args", () => {
  it("parses the happy path with repeatable selectors", () => {
    const args = parseDoctorArgs(["doctor", "d.com", "--ip", "1.2.3.4", "--selector", "s1", "--selector", "k2", "--json"]);
    expect(args).toMatchObject({ command: "doctor", domain: "d.com", ip: "1.2.3.4", json: true });
    expect(args.selectors).toEqual(["s1", "k2"]);
  });

  it("recognises help/version and rejects unknown flags or missing values", () => {
    expect(parseDoctorArgs(["--help"]).help).toBe(true);
    expect(parseDoctorArgs(["--version"]).version).toBe(true);
    expect(() => parseDoctorArgs(["doctor", "d.com", "--wat"])).toThrow(CliUsageError);
    expect(() => parseDoctorArgs(["doctor", "d.com", "--ip"])).toThrow(/needs a value/);
    expect(() => parseDoctorArgs(["doctor", "d.com", "extra"])).toThrow(/extra argument/);
  });
});

// ---------------------------------------------------------------------------
// Orchestration + report
// ---------------------------------------------------------------------------

describe("doctor/run", () => {
  const fake: FakeDns = {
    txt: {
      "d.com": [["v=spf1 mx ~all"]],
      "_dmarc.d.com": [["v=DMARC1; p=quarantine; rua=mailto:d@d.com"]],
      "resend._domainkey.d.com": [["p=MIIBIjANBgkq"]],
    },
    a: {},
    mx: { "d.com": [{ exchange: "mx1.d.com", priority: 10 }] },
    ptr: {},
    port25: { ok: true },
  };

  it("runs the DNS suite without --ip and exits 0 on warn-free output", async () => {
    const report = await runDoctor({ domain: "d.com", deps: makeDeps(fake) });
    expect(report.results.map((r) => r.id).sort()).toEqual(["dkim", "dmarc", "port25", "spf"]);
    expect(report.exitCode).toBe(0);
  });

  it("adds ptr/blocklist checks with --ip and probes the primary MX for port 25", async () => {
    const deps = makeDeps({
      ...fake,
      ptr: { "1.2.3.4": ["mail.d.com"] },
      a: { "mail.d.com": ["1.2.3.4"] },
    });
    const report = await runDoctor({ domain: "d.com", ip: "1.2.3.4", deps });
    expect(report.results.map((r) => r.id).sort()).toEqual(["blocklist", "dkim", "dmarc", "port25", "ptr", "spf"]);
    const port25 = report.results.find((r) => r.id === "port25");
    expect(port25?.detail).toContain("mx1.d.com");
    expect(report.exitCode).toBe(0);
  });

  it("a crashed check becomes a failed result instead of aborting the run", async () => {
    const boom: DoctorDeps = {
      ...makeDeps(fake),
      connectPort: () => {
        throw new Error("socket exploded");
      },
    };
    const report = await runDoctor({ domain: "d.com", deps: boom });
    const port25 = report.results.find((r) => r.id === "port25");
    expect(port25?.status).toBe("fail");
    expect(port25?.detail).toContain("socket exploded");
    expect(report.exitCode).toBe(1);
  });

  it("warnings alone do not fail the exit code", async () => {
    const report = await runDoctor({ domain: "d.com", deps: makeDeps({ ...fake, port25: { ok: false, error: "timed out" } }) });
    expect(report.results.some((r) => r.status === "warn")).toBe(true);
    expect(report.exitCode).toBe(0);
  });
});

describe("doctor/report", () => {
  const report = {
    domain: "d.com",
    results: [
      { id: "spf", title: "SPF record", status: "pass" as const, detail: "v=spf1 ~all · 1 DNS lookup" },
      { id: "ptr", title: "PTR / rDNS", status: "fail" as const, detail: "no PTR", fix: "set PTR in provider panel" },
    ],
    exitCode: 1,
  };

  it("renders glyphs, fixes and a summary without ANSI when colour is off", () => {
    const out = renderReport(report, { color: false });
    expect(out).toContain("✓ pass");
    expect(out).toContain("✗ FAIL");
    expect(out).toContain("↳ set PTR");
    expect(out).toContain("1 pass, 0 warning(s), 1 failure(s)");
    expect(out).not.toContain("\x1b[");
  });

  it("emits ANSI codes when colour is enabled", () => {
    expect(renderReport(report, { color: true })).toContain("\x1b[31m");
  });
});
