export interface DoctorCliArgs {
  command: string | null;
  domain: string | null;
  ip?: string;
  smtpHost?: string;
  /** serve: listen port. */
  port?: string;
  /** serve: bind address. */
  bind?: string;
  selectors?: string[];
  json: boolean;
  help: boolean;
  version: boolean;
}

/** Thrown when argv is malformed; the bin turns it into a usage message. */
export class CliUsageError extends Error {}

/**
 * Hand-rolled argv parser — deliberately not node:util parseArgs,
 * which prints an ExperimentalWarning on Node 18.
 */
export function parseDoctorArgs(argv: readonly string[]): DoctorCliArgs {
  const args: DoctorCliArgs = { command: null, domain: null, json: false, help: false, version: false };
  const value = (flag: string, index: number): string => {
    const v = argv[index];
    if (v === undefined || v.startsWith("--")) throw new CliUsageError(`${flag} needs a value`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        args.help = true;
        break;
      case "--version":
        args.version = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "--ip":
        args.ip = value("--ip", ++i);
        break;
      case "--host":
        args.smtpHost = value("--host", ++i);
        break;
      case "--port":
        args.port = value("--port", ++i);
        break;
      case "--bind":
        args.bind = value("--bind", ++i);
        break;
      case "--selector":
        (args.selectors ??= []).push(value("--selector", ++i));
        break;
      default:
        if (arg.startsWith("-")) throw new CliUsageError(`unknown option: ${arg}`);
        if (args.command === null) args.command = arg;
        else if (args.domain === null) args.domain = arg;
        else throw new CliUsageError(`unexpected extra argument: ${arg}`);
    }
  }
  return args;
}
