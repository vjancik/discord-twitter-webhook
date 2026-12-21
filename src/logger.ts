import pino, { type DestinationStream } from "pino";
import { prettyFactory } from "pino-pretty";

export type Logger = pino.Logger;

/** A webhook URL is a password: anyone who has it can post. Error messages can contain it. */
const redact = (text: string) => text.replace(/(webhooks\/\d+\/)[\w-]+/g, "$1<redacted>");

/** Keeps only the useful parts. HTTP client errors carry whole requests, URLs and responses with them. */
export function serializeError(error: unknown) {
  if (!(error instanceof Error)) return { message: redact(String(error)) };
  const { code, status } = error as { code?: unknown; status?: unknown };
  return {
    type: error.name,
    message: redact(error.message),
    ...(code !== undefined && { code }),
    ...(status !== undefined && { status }),
    ...(error.stack && { stack: redact(error.stack) }),
  };
}

type Options = {
  level: pino.Level;
  /** Readable text for a person at a terminal, JSON for everything else */
  interactive?: boolean;
  /** Extra stream for the Discord log channel. It chooses which lines to forward */
  logChannel?: DestinationStream;
  /** Replaces standard output in tests */
  output?: DestinationStream;
};

export function createLogger(options: Options): Logger {
  const { level, interactive = process.stdout.isTTY ?? false, logChannel } = options;
  const output = options.output ?? pino.destination({ dest: 1, sync: true });
  const toText = prettyFactory({ colorize: true, translateTime: "SYS:HH:MM:ss", singleLine: true });
  const streams: pino.StreamEntry[] = [
    { level, stream: interactive ? { write: (line) => output.write(toText(line)) } : output },
  ];
  if (logChannel) streams.push({ level: "info", stream: logChannel });

  return pino(
    {
      // The log channel still gets warnings when the console is set to show errors only
      level: logChannel && pino.levels.values[level]! > pino.levels.values.info! ? "info" : level,
      base: undefined,
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      serializers: { err: serializeError },
    },
    pino.multistream(streams),
  );
}
