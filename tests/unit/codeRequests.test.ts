import { expect, it, vi } from "vitest";
import { CodeRequests, projectRequests, syntaxRequests } from "@/services/codeRequests";
import { bridge } from "@/services/bridge";
import { buildByteToUtf16Table } from "@/codeblock/treeSitterPlugin";

it("shares identical work, caps concurrency and keeps syntax results within budget", async () => {
  const requests = new CodeRequests(1, 200);
  const task = vi.fn(async () => [1]);
  const first = requests.run("c:a", task, () => 32);
  expect(requests.run("c:a", task)).toBe(first);
  const second = requests.run("c:b", task, () => 32);
  expect(task).toHaveBeenCalledTimes(1);
  await Promise.all([first, second]);
  await requests.run("c:b", task);
  expect(task).toHaveBeenCalledTimes(2);
  await requests.run("c:a", task);
  expect(task).toHaveBeenCalledTimes(3);
});

it("drops in-flight and queued work on workspace change, including same keys", async () => {
  const requests = new CodeRequests(1);
  let finish!: (value: string) => void;
  const original = requests.run("same", () => new Promise<string>(resolve => { finish = resolve; }));
  const obsolete = vi.fn(async () => "stale");
  const queued = requests.run("queued", obsolete);
  requests.clear();
  const fresh = requests.run("same", async () => "new");
  finish("old");
  const results = await Promise.allSettled([original, queued, fresh]);
  expect(results.map(r => r.status)).toEqual(["rejected", "rejected", "fulfilled"]);
  expect(obsolete).not.toHaveBeenCalled();
  expect(await fresh).toBe("new");
});

it("retries failures and does not persist compiler results", async () => {
  const requests = new CodeRequests();
  await expect(requests.run("a", async () => { throw Error("busy"); })).rejects.toThrow("busy");
  expect(await requests.run("a", async () => 1)).toBe(1);
  expect(await requests.run("a", async () => 2)).toBe(2);
});

it("skips superseded work without cancelling another subscriber or stalling the queue", async () => {
  const requests = new CodeRequests(1);
  let release!: () => void;
  const busy = requests.run("busy", () => new Promise<void>(resolve => { release = resolve; }));
  let alive = true;
  const stale = vi.fn(async () => 1);
  const fetch = vi.fn(async () => 2);
  const skipped = requests.run("old", stale, undefined, () => alive);
  const shared = requests.run("same", fetch, undefined, () => alive);
  expect(requests.run("same", fetch, undefined, () => true)).toBe(shared);
  alive = false;
  release();
  await expect(skipped).rejects.toMatchObject({ name: "AbortError" });
  await busy;
  expect(await shared).toBe(2);
  expect(stale).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("maps UTF-8 offsets including CJK, emoji, combining marks and lone surrogates", () => {
  expect(buildByteToUtf16Table("int x;")).toBeNull();
  const text = "x中😀e\u0301\ud800!";
  const reference: number[] = [];
  let pos = 0;
  for (const ch of text) {
    for (const _byte of new TextEncoder().encode(ch)) reference.push(pos);
    pos += ch.length;
  }
  expect(Array.from(buildByteToUtf16Table(text)!)).toEqual([...reference, text.length]);
});

it("coalesces 100 pairs of syntax requests without changing native arguments", async () => {
  let running = 0;
  let peak = 0;
  const invoke = vi.fn(async (_command: string, _args: unknown) => {
    peak = Math.max(peak, ++running);
    await Promise.resolve();
    running--;
    return [];
  });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  syntaxRequests.clear();
  try {
    const jobs = Array.from({ length: 100 }, (_, i) => {
      const code = `int x${i % 10};`;
      return Promise.all([bridge.highlightCode("cpp", code), bridge.getCodeFolds("cpp", code)]);
    });
    await Promise.all(jobs);
    expect(peak).toBe(4);
    expect(invoke).toHaveBeenCalledTimes(20);
    expect(invoke.mock.calls[0].slice(0, 2)).toEqual(["highlight_code", { language: "cpp", code: "int x0;" }]);
    await bridge.highlightCode("cpp", "int x0;");
    expect(invoke).toHaveBeenCalledTimes(20);
    await bridge.highlightCode("c", "int x0;");
    await bridge.highlightCode("cpp", "int y0;");
    expect(invoke).toHaveBeenCalledTimes(22);
  } finally {
    syntaxRequests.clear();
    vi.unstubAllGlobals();
  }
});

it("shares only identical semantic and symbol queries and never retains a completed lookup", async () => {
  const invoke = vi.fn(async () => ({}));
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const params = { code: "int a;", language: "c", symbolName: "a", line: 1 };
  try {
    await Promise.all([
      bridge.lookupCodeSymbol(params), bridge.lookupCodeSymbol({ ...params }),
      bridge.lookupCodeSymbol({ ...params, line: 2 }),
      bridge.lookupCodeSymbol({ ...params, anchorSrc: "b.c" }),
      bridge.analyzeCodeSemantics(params), bridge.analyzeCodeSemantics(params),
      bridge.analyzeCodeSemantics({ ...params, abi: { pointerBits: 64, endian: "little", pack: null } }),
    ]);
    expect(invoke).toHaveBeenCalledTimes(5);
    await bridge.lookupCodeSymbol(params);
    expect(invoke).toHaveBeenCalledTimes(6);
  } finally {
    projectRequests.clear();
    vi.unstubAllGlobals();
  }
});
