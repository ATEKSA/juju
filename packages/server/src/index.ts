import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SimpleServer } from "./server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Support both monorepo dev layout and packaged standalone exe layout
const packagedWebDir = path.join(__dirname, "web");
const monoRootDir = path.resolve(__dirname, "..", "..", "..");
const monoWebDir = path.join(monoRootDir, "packages", "web", "dist");

const rootDir = process.env.SIMPLE_DATA_DIR
  ? path.resolve(process.env.SIMPLE_DATA_DIR)
  : fs.existsSync(packagedWebDir)
    ? path.resolve(__dirname, "..")
    : monoRootDir;

const webDistDir = process.env.SIMPLE_WEB_DIR
  ? path.resolve(process.env.SIMPLE_WEB_DIR)
  : fs.existsSync(packagedWebDir)
    ? packagedWebDir
    : monoWebDir;

const port = Number(process.env.SIMPLE_PORT ?? 11435);
const host = process.env.SIMPLE_HOST ?? "0.0.0.0";

const app = new SimpleServer({ rootDir, port, host, webDistDir });

const info = await app.start();
console.log(`[SiMplE] Studio & API ready -> http://127.0.0.1:${info.port}`);
console.log(`[SiMplE] Network bind       -> ${info.host}:${info.port} (remote requires Host Mode + Bearer token)`);
console.log(`[SiMplE] Data directory     -> ${rootDir}`);
console.log(`[SiMplE] OpenAI API         -> http://${info.host}:${info.port}/v1/chat/completions`);
console.log(`[SiMplE] Anthropic API      -> http://${info.host}:${info.port}/v1/messages`);

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
