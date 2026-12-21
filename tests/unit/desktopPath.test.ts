import { describe, expect, it } from "vitest";
import { isAbsolutePath, resolveRelativePath, toWorkspaceRelative } from "@/utils/path";
import { pushRecentFile } from "@/services/session";

describe("Desktop path & external file helpers", () => {
  it("resolves relative images inside external Windows absolute paths", () => {
    expect(isAbsolutePath("C:/Users/demo/Desktop/notes.md")).toBe(true);
    expect(isAbsolutePath("docs/notes.md")).toBe(false);
    expect(
      resolveRelativePath("C:/Users/demo/Desktop/notes.md", "./assets/wave.png")
    ).toBe("C:/Users/demo/Desktop/assets/wave.png");
    expect(
      resolveRelativePath("D:\\Projects\\sub\\doc.md", "../img/pinout.svg")
    ).toBe("D:/Projects/img/pinout.svg");
  });

  it("maps workspace files case-insensitively and returns null for external files", () => {
    expect(
      toWorkspaceRelative("D:/Desktop/workspace/EMDE", "d:\\desktop\\workspace\\emde\\docs\\guide.md")
    ).toBe("docs/guide.md");
    expect(
      toWorkspaceRelative("D:/Desktop/workspace/EMDE", "C:/Users/demo/Desktop/loose.md")
    ).toBeNull();
  });

  it("deduplicates and orders recent files case-insensitively", () => {
    let list = pushRecentFile([], "C:\\Notes\\A.md");
    list = pushRecentFile(list, "C:/Notes/B.md");
    list = pushRecentFile(list, "c:/notes/a.md");
    expect(list.map((i) => i.name)).toEqual(["a.md", "B.md"]);
  });
});
