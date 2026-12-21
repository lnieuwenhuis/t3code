// oxlint-disable effecttsgo/node-builtin-import -- Run real Vite middleware with an isolated checkout and signing key.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import {
  DESKTOP_FRONTEND_HEADER,
  DESKTOP_FRONTEND_KEY,
  DESKTOP_FRONTEND_PROOF,
  DESKTOP_FRONTEND_WATCH_PATH,
  desktopViteClient,
  frontendProof,
} from "@t3tools/shared/devProxy";
import { createServer } from "vite-plus";
import { expect, it, vi } from "vite-plus/test";

import { desktopFrontendPlugin } from "../vite/desktopFrontend";

it.each([
  { bundledDev: false, clientPath: "/@vite/client" },
  { bundledDev: true, clientPath: "/bundledDevClient.mjs" },
])(
  "signs $clientPath and streamed assets for the same desktop connection",
  async ({ bundledDev, clientPath }) => {
    await using temp = await NodeFSP.mkdtempDisposable(
      NodePath.join(NodeOS.tmpdir(), "t3-frontend-"),
    );
    const root = NodePath.join(temp.path, "web");
    await NodeFSP.mkdir(NodePath.join(root, "public"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(root, "index.html"),
      '<script type="module">export default 1</script>',
    );
    const asset = NodeCrypto.randomBytes(128 * 1024);
    await NodeFSP.writeFile(NodePath.join(root, "public/asset.bin"), asset);
    const server = await createServer({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [desktopFrontendPlugin(NodePath.join(temp.path, "keys"))],
      experimental: { bundledDev },
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false, watch: null },
    });
    const httpServer = NodeHttp.createServer(server.middlewares);
    let connection: NodeHttp.IncomingMessage | undefined;
    try {
      const request = async (path: string) => {
        const challenge = NodeCrypto.randomBytes(16).toString("hex");
        // Run the HTTP parser and Vite middleware without binding a port.
        const [clientSocket, serverSocket] = NodeStream.duplexPair();
        httpServer.emit("connection", serverSocket);
        const response = await new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
          NodeHttp.get(
            {
              path,
              createConnection: () => clientSocket,
              headers: { [DESKTOP_FRONTEND_HEADER]: challenge },
            },
            resolve,
          ).on("error", reject);
        });
        return { response, challenge };
      };
      const watch = await request(DESKTOP_FRONTEND_WATCH_PATH);
      connection = watch.response;
      const instance = connection.headersDistinct[DESKTOP_FRONTEND_HEADER]![0]!;
      const key = NodeCrypto.createPublicKey({
        format: "der",
        type: "spki",
        key: Buffer.from(connection.headersDistinct[DESKTOP_FRONTEND_KEY]![0]!, "base64url"),
      });
      expect(key.asymmetricKeyType).toBe("ml-dsa-44");
      const verify = (response: NodeHttp.IncomingMessage, proof: Uint8Array) => {
        expect(response.statusCode).toBe(200);
        expect(response.headersDistinct[DESKTOP_FRONTEND_HEADER]).toEqual([instance]);
        const signature = Buffer.from(
          response.headersDistinct[DESKTOP_FRONTEND_PROOF]![0]!,
          "base64url",
        );
        expect(NodeCrypto.verify(null, proof, key, signature)).toBe(true);
      };
      verify(connection, frontendProof(watch.challenge, instance));
      const load = async (path: string) => {
        const { response, challenge } = await request(path);
        const body = Buffer.concat(await response.toArray());
        const type = response.headers["content-type"] ?? "";
        const digest = NodeCrypto.createHash("sha256").update(body).digest("hex");
        verify(
          response,
          frontendProof(challenge, instance, path, response.statusCode!, type, digest),
        );
        return body;
      };
      expect((await load("/asset.bin?v=1")).equals(asset)).toBe(true);
      const client = await load(clientPath);
      const target = new URL(clientPath, "https://dev.example.ts.net");
      const rewritten = desktopViteClient(client.toString(), target);
      expect(rewritten).toContain(`new URL("${target.href}")`);
      expect(rewritten).toContain("const directSocketHost = socketHost;");
      // Bundled dev builds in the background and reads its state when done. Closing mid-read
      // rejects that unawaited read ("Failed to get bundle state"), so let the first build finish.
      const bundled = server.environments.client.bundledDev;
      if (bundled !== undefined) {
        await vi.waitFor(() => expect(bundled["initialBuildCompleted"]).toBe(true), {
          timeout: 10_000,
        });
      }
    } finally {
      connection?.destroy();
      httpServer.closeAllConnections();
      await server.close();
    }
  },
);
