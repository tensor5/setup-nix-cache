import { runDispatcher } from "./dispatcher";
import { positiveInt } from "./util";

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

function main(): void {
  const [stateDir, s3Url, rawMaxConcurrent] = process.argv.slice(2);
  if (!stateDir || !s3Url) {
    console.error("usage: daemon.js <state-dir> <s3-url> [max-concurrent]");
    process.exit(2);
  }
  const maxConcurrent = positiveInt(rawMaxConcurrent, 4);

  const { done, shutdown } = runDispatcher({
    stateDir,
    s3Url,
    maxConcurrent,
    log,
  });

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      log(`received ${signal}, waiting for in-flight uploads`);
      shutdown();
    });
  }

  void done.then(() => process.exit(0));
}

main();
