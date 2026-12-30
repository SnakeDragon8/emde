import { execFileSync, spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { FullConfig } from "@playwright/test";
import { createServer, type Plugin } from "vite";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURE_DIR = path.join(REPO_ROOT, "tests/fixtures/e2e-workspace");

function guessMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".svg":
      return "image/svg+xml";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
    case ".enet":
      return "application/json; charset=utf-8";
    case ".pdf":
      return "application/pdf";
    case ".epro":
    case ".epro2":
    case ".zip":
      return "application/zip";
    default:
      return "application/octet-stream";
  }
}

class RustRpcClient {
  private proc: ChildProcessByStdio<Writable, Readable, null>;
  private queue: Promise<unknown> = Promise.resolve();
  private waiters: Array<{
    resolve: (line: string) => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(binPath: string) {
    this.proc = spawn(binPath, [], {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "inherit"],
    });
    const rl = readline.createInterface({ input: this.proc.stdout });
    const rejectAll = (err: Error) => {
      while (this.waiters.length > 0) {
        this.waiters.shift()!.reject(err);
      }
    };
    rl.on("line", (line) => {
      const next = this.waiters.shift();
      if (next) next.resolve(line);
    });
    this.proc.on("error", (err) => {
      rejectAll(err instanceof Error ? err : new Error(String(err)));
    });
    this.proc.on("exit", (code, signal) => {
      rejectAll(
        new Error(
          `e2e_bridge process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`
        )
      );
    });
  }

  call(
    session: string,
    cmd: string,
    args: Record<string, unknown> = {}
  ): Promise<{ ok: boolean; data?: unknown; error?: string }> {
    const job = this.queue.then(
      () =>
        new Promise<{ ok: boolean; data?: unknown; error?: string }>((resolve, reject) => {
          if (this.proc.killed || this.proc.exitCode !== null) {
            reject(new Error("e2e_bridge process exited"));
            return;
          }
          this.waiters.push({
            resolve: (line) => {
              try {
                resolve(JSON.parse(line));
              } catch (err) {
                reject(err);
              }
            },
            reject,
          });
          this.proc.stdin.write(JSON.stringify({ session, cmd, args }) + "\n");
        })
    );
    this.queue = job.catch(() => {});
    return job;
  }

  close() {
    try {
      this.proc.stdin.end();
      this.proc.kill();
    } catch {
      // ignore
    }
  }
}

function readBody(req: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Own both Vite and the real Rust e2e_bridge process directly so teardown is clean on Windows.
export default async function startServer(config: FullConfig) {
  execFileSync("cargo", ["build", "-p", "emde-app", "--example", "e2e_bridge"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  const exeExt = process.platform === "win32" ? ".exe" : "";
  const binPath = path.join(REPO_ROOT, "target/debug/examples", `e2e_bridge${exeExt}`);
  const rpc = new RustRpcClient(binPath);

  const sessionDirs = new Map<string, string>();
  const cleanupSession = (sessionId: string) => {
    const dir = sessionDirs.get(sessionId);
    if (!dir) return;
    sessionDirs.delete(sessionId);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows transient locks
    }
  };
  const cleanupAll = () => {
    for (const sid of Array.from(sessionDirs.keys())) {
      cleanupSession(sid);
    }
  };

  const rpcPlugin: Plugin = {
    name: "emde-e2e-rust-rpc",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const reqUrl = req.url || "";
        if (req.method === "POST" && reqUrl === "/__emde_create_session") {
          try {
            const sessionId = crypto.randomUUID();
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emde-e2e-"));
            fs.cpSync(FIXTURE_DIR, dir, { recursive: true });
            sessionDirs.set(sessionId, dir);
            const normalized = dir.replace(/\\/g, "/");
            const r = await rpc.call(sessionId, "__set_workspace", { path: normalized });
            if (!r.ok) throw new Error(r.error || "create session failed");
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({
                sessionId,
                root: (r.data as { workspaceRoot: string }).workspaceRoot,
              })
            );
          } catch (err) {
            res.statusCode = 500;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: String(err) }));
          }
          return;
        }

        if (req.method === "POST" && reqUrl === "/__emde_release_session") {
          try {
            const raw = await readBody(req);
            const { sessionId } = JSON.parse(raw || "{}") as { sessionId?: string };
            if (sessionId) {
              await rpc.call(sessionId, "__release_session", {});
              cleanupSession(sessionId);
            }
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: true }));
          } catch (err) {
            res.statusCode = 500;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: String(err) }));
          }
          return;
        }

        if (req.method === "POST" && reqUrl === "/__emde_rpc") {
          try {
            const raw = await readBody(req);
            const parsed = JSON.parse(raw || "{}") as {
              session?: string;
              cmd?: string;
              args?: Record<string, unknown>;
            };
            const r = await rpc.call(parsed.session || "default", parsed.cmd || "", parsed.args || {});
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(r));
          } catch (err) {
            res.statusCode = 500;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: false, error: String(err) }));
          }
          return;
        }

        if (req.method === "GET" && reqUrl.startsWith("/__emde_asset/")) {
          const rest = reqUrl.slice("/__emde_asset/".length).split("?")[0];
          const slashIdx = rest.indexOf("/");
          if (slashIdx <= 0) {
            res.statusCode = 404;
            res.end();
            return;
          }
          const sessionId = rest.slice(0, slashIdx);
          const dir = sessionDirs.get(sessionId);
          if (!dir) {
            res.statusCode = 404;
            res.end();
            return;
          }
          const relRaw = decodeURIComponent(rest.slice(slashIdx + 1));
          const target = path.resolve(dir, relRaw);
          const rootResolved = path.resolve(dir);
          if (!target.startsWith(rootResolved + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
            res.statusCode = 404;
            res.end();
            return;
          }
          res.statusCode = 200;
          res.setHeader("Content-Type", guessMime(target));
          res.end(fs.readFileSync(target));
          return;
        }

        next();
      });
    },
  };

  const url = new URL(config.projects[0].use.baseURL!);
  const server = await createServer({
    plugins: [rpcPlugin],
    server: {
      host: url.hostname,
      port: Number(url.port),
      strictPort: true,
      watch: null,
      hmr: false,
    },
  });
  try {
    await server.listen();
    return async () => {
      await server.close();
      rpc.close();
      cleanupAll();
    };
  } catch (error) {
    await server.close();
    rpc.close();
    cleanupAll();
    throw error;
  }
}
