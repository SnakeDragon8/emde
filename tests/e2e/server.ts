import type { FullConfig } from "@playwright/test";
import { createServer } from "vite";

// Own the server directly so teardown also works on Windows without a shell process tree.
export default async function startServer(config: FullConfig) {
  const url = new URL(config.projects[0].use.baseURL!);
  const server = await createServer({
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
    return () => server.close();
  } catch (error) {
    await server.close();
    throw error;
  }
}
