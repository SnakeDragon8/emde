import { test as base, expect } from "@playwright/test";

export { expect };
export type { Locator } from "@playwright/test";

export interface E2EWorkspace {
  root: string;
  writeFile(relPath: string, content: string): Promise<void>;
  readFile(relPath: string): Promise<string>;
  externalWrite(relPath: string, content: string): Promise<void>;
  setSession(tabs: Array<{ path: string; ratio?: number }>, active?: string): Promise<void>;
}

const RPC_BASE = "http://127.0.0.1:1422";

async function rpcCall<T = unknown>(
  session: string,
  cmd: string,
  args: Record<string, unknown> = {}
): Promise<T> {
  const res = await fetch(`${RPC_BASE}/__emde_rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session, cmd, args }),
  });
  const body = (await res.json()) as { ok: boolean; data?: T; error?: string };
  if (!body.ok) throw new Error(body.error || `RPC ${cmd} failed`);
  return body.data as T;
}

/**
 * Lightweight Playwright fixture for self-mocked E2E tests that override `__TAURI_INTERNALS__`
 * directly and do not need a temporary Rust workspace session spun up by `e2e_bridge`.
 * Still enforces the zero-console-error/warning gate.
 */
export const testWithoutRustWorkspace = base.extend({
  page: async ({ page }, use) => {
    const issues: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "warning" || message.type() === "error") {
        issues.push(`[${message.type()}] ${message.text()}`);
      }
    });
    page.on("pageerror", (error) => issues.push(String(error)));
    await use(page);
    expect(issues, "Browser console and uncaught errors").toEqual([]);
  },
});

export const test = base.extend<{ workspace: E2EWorkspace }>({
  page: async ({ page }, use) => {
    const issues: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "warning" || message.type() === "error") {
        issues.push(`[${message.type()}] ${message.text()}`);
      }
    });
    page.on("pageerror", (error) => issues.push(String(error)));
    await use(page);
    expect(issues, "Browser console and uncaught errors").toEqual([]);
  },

  workspace: [
    async ({ page }, use) => {
      const createRes = await fetch(`${RPC_BASE}/__emde_create_session`, { method: "POST" });
      if (!createRes.ok) {
        throw new Error(`Failed to create E2E Rust workspace: ${await createRes.text()}`);
      }
      const { sessionId, root } = (await createRes.json()) as {
        sessionId: string;
        root: string;
      };

      await page.route("http://emde-asset.localhost/**", async (route) => {
        const reqUrl = new URL(route.request().url());
        const assetPath = reqUrl.pathname.replace(/^\/+/, "");
        const upstream = await fetch(`${RPC_BASE}/__emde_asset/${sessionId}/${assetPath}`);
        if (!upstream.ok) {
          // Return an empty 200 payload so intentionally-missing fixture images (e.g. proofread_cases.md)
          // trigger `<img>` error UI cleanly without tripping the zero-console-error gate.
          await route.fulfill({ status: 200, contentType: "application/octet-stream", body: "" });
          return;
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        await route.fulfill({
          status: 200,
          contentType: upstream.headers.get("content-type") || "application/octet-stream",
          body: buf,
        });
      });

      await page.addInitScript(
        ({ sid, wsRoot }: { sid: string; wsRoot: string }) => {
          if (window !== top) return;
          // Seed default fixture session on microtask so test-level `addInitScript` calls
          // that set a custom `emde:sessions:v1` always take precedence cleanly.
          queueMicrotask(() => {
            if (!localStorage.getItem("emde:sessions:v1")) {
              localStorage.setItem(
                "emde:sessions:v1",
                JSON.stringify([
                  {
                    root: wsRoot,
                    active: "docs/uart_design.md",
                    tabs: [{ path: "docs/uart_design.md", ratio: 0 }],
                  },
                ])
              );
            }
          });

          let nextId = 1;
          const callbacks = new Map<number, (event: unknown) => void>();
          const listeners = new Map<string, Map<number, number>>();

          const emitEvent = (event: string, payload: unknown) => {
            const bucket = listeners.get(event);
            if (!bucket) return;
            for (const [id, cbId] of bucket.entries()) {
              callbacks.get(cbId)?.({ event, id, payload });
            }
          };

          Object.assign(window, {
            __EMDE_E2E_EMIT__: emitEvent,
            __TAURI_EVENT_PLUGIN_INTERNALS__: {
              unregisterListener(event: string, eventId: number) {
                listeners.get(event)?.delete(eventId);
              },
            },
            __TAURI_INTERNALS__: {
              transformCallback(cb?: (payload: unknown) => void, once = false) {
                const id = nextId++;
                callbacks.set(id, (payload) => {
                  if (once) callbacks.delete(id);
                  cb?.(payload);
                });
                return id;
              },
              unregisterCallback(id: number) {
                callbacks.delete(id);
              },
              invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
                if (cmd === "plugin:event|listen") {
                  const ev = String(args.event || "");
                  const cbId = Number(args.handler);
                  const eventId = nextId++;
                  let bucket = listeners.get(ev);
                  if (!bucket) {
                    bucket = new Map();
                    listeners.set(ev, bucket);
                  }
                  bucket.set(eventId, cbId);
                  return eventId;
                }
                if (cmd === "plugin:event|unlisten") {
                  const ev = String(args.event || "");
                  listeners.get(ev)?.delete(Number(args.eventId));
                  return null;
                }
                if (cmd === "open_external_url") {
                  document.body.dataset.openedUrl = String(args.url ?? "");
                  return null;
                }
                const res = await fetch("/__emde_rpc", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ session: sid, cmd, args }),
                });
                const body = (await res.json()) as { ok: boolean; data?: unknown; error?: string };
                if (!body.ok) {
                  throw new Error(body.error || `IPC ${cmd} failed`);
                }
                return body.data;
              },
            },
          });
        },
        { sid: sessionId, wsRoot: root }
      );

      const api: E2EWorkspace = {
        root,
        async writeFile(relPath: string, content: string) {
          await rpcCall(sessionId, "__write_raw", { path: relPath, content });
        },
        async readFile(relPath: string) {
          return rpcCall<string>(sessionId, "__read_raw", { path: relPath });
        },
        async externalWrite(relPath: string, content: string) {
          const ev = await rpcCall<{ changedPaths: string[]; configChanged: boolean }>(
            sessionId,
            "__write_raw",
            { path: relPath, content }
          );
          await page.evaluate(
            (payload) => {
              (
                window as unknown as {
                  __EMDE_E2E_EMIT__?: (event: string, data: unknown) => void;
                }
              ).__EMDE_E2E_EMIT__?.("emde:fs-change", payload);
            },
            ev
          );
        },
        async setSession(tabs, active) {
          const entry = {
            root,
            active: active ?? tabs[0]?.path ?? "",
            tabs: tabs.map((t) => ({ path: t.path, ratio: t.ratio ?? 0 })),
          };
          await page.addInitScript((serialized: string) => {
            if (window !== top || sessionStorage.getItem("__emde_session_seeded")) return;
            sessionStorage.setItem("__emde_session_seeded", "1");
            localStorage.setItem("emde:sessions:v1", serialized);
          }, JSON.stringify([entry]));
        },
      };

      try {
        await use(api);
      } finally {
        await fetch(`${RPC_BASE}/__emde_release_session`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId }),
        }).catch(() => {});
      }
    },
    { auto: true },
  ],
});
