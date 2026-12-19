import { test as base, expect } from "@playwright/test";

export { expect };
export type { Locator } from "@playwright/test";

export const test = base.extend({
  page: async ({ page }, use) => {
    const issues: string[] = [];
    page.on("console", message => {
      if (message.type() === "warning" || message.type() === "error") {
        issues.push(`[${message.type()}] ${message.text()}`);
      }
    });
    page.on("pageerror", error => issues.push(String(error)));
    await use(page);
    expect(issues, "Browser console and uncaught errors").toEqual([]);
  },
});
