import "server-only";

import { spawn } from "node:child_process";

const STDERR_TAIL = 1_500;

/**
 * Run a program with `input` on stdin and return its stdout. Rejects with
 * the tail of stderr when it fails or runs longer than `timeoutMs` (then it
 * is killed). Nothing touches the disk: plaintext pieces only pass through
 * the pipes.
 */
export function pipeThrough(
  command: string,
  args: string[],
  input: Buffer,
  timeoutMs: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      err = (err + chunk.toString()).slice(-STDERR_TAIL);
    });
    // ffmpeg may stop reading early (bad input); its exit code tells why.
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else {
        const why = timedOut ? "timed out" : `exited with ${signal ?? code}`;
        reject(new Error(`${command} ${why}: ${err.trim() || "(no output)"}`));
      }
    });
    child.stdin.end(input);
  });
}
