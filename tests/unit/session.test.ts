import { afterEach, expect, it } from "vitest";
import { readSessions, restoreTabs, writeSessions } from "@/services/session";
import { parseMarkdownToDoc, serializeDocToMarkdown } from "@/editor/markdownRoundtrip";

afterEach(() => localStorage.clear());

it("handles corrupt storage, duplicate entries, invalid active tabs and ratios", () => {
  localStorage.setItem("emde:sessions:v1", "{");
  expect(readSessions()).toEqual([]);
  const saved = { root: "A", active: "gone.md", tabs: [
    { path: "x.md", ratio: 0 }, { path: "x.md", ratio: 9 },
  ] };
  writeSessions([saved, saved]);
  expect(readSessions()).toEqual([{ root: "A", active: null, tabs: [{ path: "x.md", ratio: 1 }] }]);
});

it("skips missing and unreadable tabs, preserves empty sessions and falls back safely", async () => {
  const files = ["lost.md", "live.md"].map(path => ({ path, name: path, relPath: path, isDir: false, children: [] }));
  const session = { root: "A", active: "lost.md", tabs: [{ path: "lost.md", ratio: 0 }] };
  const read = async (path: string) => {
    if (path !== "live.md") throw new Error();
    return "ok";
  };
  expect((await restoreTabs(files, session, read)).active).toBe("live.md");
  expect((await restoreTabs(files, { ...session, tabs: [] }, read)).active).toBeNull();
  expect((await restoreTabs([], session, read)).tabs).toEqual([]);
});

it("round-trips 5,000+ lines across 50 C blocks with CRLF intact", () => {
  const blocks = Array.from({ length: 50 }, (_, i) => [
    "## HAL " + i, "", "```c",
    ...Array.from({ length: 97 }, (_, j) => `uint32_t pin_${i}_${j} = ${j}U;`),
    "```",
  ].join("\r\n"));
  const input = blocks.join("\r\n\r\n") + "\r\n";
  expect(input.split("\n").length).toBeGreaterThan(5000);
  const { doc, ctx } = parseMarkdownToDoc(input);
  expect(doc.childCount).toBe(100);
  expect(serializeDocToMarkdown(doc, ctx) === input).toBe(true);
});
