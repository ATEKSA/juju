import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const installerDir = path.join(rootDir, "installer");
const stageDir = path.join(rootDir, "dist-bundle");
const releaseDir = path.join(rootDir, "release");
const webDistDir = path.join(rootDir, "packages", "web", "dist");

/**
 * Generates a crisp 32x32 32-bit BGRA Windows .ico file featuring
 * the SiMplE 3-tier stratification bars (Cyan VRAM, Amber RAM, Violet NVMe)
 * on anodized slate (#171A20).
 */
function buildSimpleIco() {
  const w = 32;
  const h = 32;
  const pixelBytes = w * h * 4;
  const maskStride = Math.ceil(w / 32) * 4;
  const maskBytes = maskStride * h;
  const dibHeaderSize = 40;
  const imageSize = dibHeaderSize + pixelBytes + maskBytes;

  const buf = Buffer.alloc(6 + 16 + imageSize);
  // ICONDIR
  buf.writeUInt16LE(0, 0);
  buf.writeUInt16LE(1, 2);
  buf.writeUInt16LE(1, 4);

  // ICONDIRENTRY
  buf.writeUInt8(w, 6);
  buf.writeUInt8(h, 7);
  buf.writeUInt8(0, 8);
  buf.writeUInt8(0, 9);
  buf.writeUInt16LE(1, 10);
  buf.writeUInt16LE(32, 12);
  buf.writeUInt32LE(imageSize, 14);
  buf.writeUInt32LE(22, 18);

  // BITMAPINFOHEADER
  let off = 22;
  buf.writeUInt32LE(dibHeaderSize, off); off += 4;
  buf.writeInt32LE(w, off); off += 4;
  buf.writeInt32LE(h * 2, off); off += 4; // XOR + AND height
  buf.writeUInt16LE(1, off); off += 2;
  buf.writeUInt16LE(32, off); off += 2;
  buf.writeUInt32LE(0, off); off += 4;
  buf.writeUInt32LE(pixelBytes + maskBytes, off); off += 4;
  buf.writeInt32LE(0, off); off += 4;
  buf.writeInt32LE(0, off); off += 4;
  buf.writeUInt32LE(0, off); off += 4;
  buf.writeUInt32LE(0, off); off += 4;

  // Pixels (bottom-up BGRA)
  for (let row = 0; row < h; row++) {
    const y = h - 1 - row;
    for (let x = 0; x < w; x++) {
      let r = 0x17, g = 0x1a, b = 0x20, a = 0xff;
      // Rounded corner cutout
      const inCorner =
        (x < 3 && y < 3 && x + y < 3) ||
        (x > 28 && y < 3 && (31 - x) + y < 3) ||
        (x < 3 && y > 28 && x + (31 - y) < 3) ||
        (x > 28 && y > 28 && (31 - x) + (31 - y) < 3);

      if (inCorner) {
        a = 0;
      } else if (x === 0 || x === 31 || y === 0 || y === 31) {
        r = 0x36; g = 0x3f; b = 0x4f;
      } else if (x >= 5 && x <= 26) {
        if (y >= 6 && y <= 10) {
          r = 0x38; g = 0xbd; b = 0xf8; // VRAM cyan
        } else if (y >= 13 && y <= 17) {
          r = 0xe5; g = 0xa0; b = 0x38; // RAM amber
        } else if (y >= 20 && y <= 24) {
          r = 0x8b; g = 0x7c; b = 0xf6; // NVMe violet
        }
      }

      buf.writeUInt8(b, off++);
      buf.writeUInt8(g, off++);
      buf.writeUInt8(r, off++);
      buf.writeUInt8(a, off++);
    }
  }
  return buf;
}

function findEsbuildBin() {
  const pnpmDir = path.join(rootDir, "node_modules", ".pnpm");
  const dirs = fs.readdirSync(pnpmDir).filter((d) => d.startsWith("@esbuild+win32-x64@"));
  if (dirs.length === 0) throw new Error("esbuild win32-x64 binary not found in node_modules/.pnpm");
  return path.join(pnpmDir, dirs[0], "node_modules", "@esbuild", "win32-x64", "esbuild.exe");
}

async function copyDir(src, dst) {
  await fsp.mkdir(dst, { recursive: true });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) await copyDir(s, d);
    else await fsp.copyFile(s, d);
  }
}

async function main() {
  console.log("[1/6] Preparing staging & release folders...");
  await fsp.rm(stageDir, { recursive: true, force: true });
  await fsp.mkdir(path.join(stageDir, "app", "web"), { recursive: true });
  await fsp.mkdir(path.join(stageDir, "runtime"), { recursive: true });
  await fsp.mkdir(path.join(stageDir, "models"), { recursive: true });
  await fsp.mkdir(releaseDir, { recursive: true });

  if (!fs.existsSync(path.join(webDistDir, "index.html"))) {
    throw new Error("packages/web/dist/index.html not found — run `pnpm build` first.");
  }

  console.log("[2/6] Bundling SiMplE server + shared engine with esbuild...");
  const esbuildExe = findEsbuildBin();
  const bundledServerPath = path.join(stageDir, "app", "simple-server.mjs");
  execFileSync(
    esbuildExe,
    [
      path.join(rootDir, "packages", "server", "src", "index.ts"),
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--target=node22",
      `--outfile=${bundledServerPath}`
    ],
    { stdio: "inherit" }
  );

  console.log("[3/6] Copying Studio web build & portable Node.js runtime...");
  await copyDir(webDistDir, path.join(stageDir, "app", "web"));
  await fsp.copyFile(process.execPath, path.join(stageDir, "runtime", "node.exe"));

  console.log("[4/6] Generating icon & compiling native Windows binaries (SiMplE.exe + setup stub)...");
  const icoPath = path.join(installerDir, "simple.ico");
  const resPath = path.join(installerDir, "app.res");
  await fsp.writeFile(icoPath, buildSimpleIco());

  execFileSync("windres", [path.join(installerDir, "app.rc"), "-O", "coff", "-o", resPath], {
    cwd: installerDir,
    stdio: "inherit"
  });

  // Compile launcher SiMplE.exe (statically linked — zero external MinGW DLLs!)
  execFileSync(
    "g++",
    [
      "-O2",
      "-std=c++17",
      "-municode",
      "-static",
      "-static-libgcc",
      "-static-libstdc++",
      path.join(installerDir, "launcher.cpp"),
      resPath,
      "-o",
      path.join(stageDir, "SiMplE.exe"),
      "-lws2_32",
      "-lshell32"
    ],
    { stdio: "inherit" }
  );

  // Compile GUI setup stub (statically linked Win32 GUI app)
  const stubExe = path.join(installerDir, "setup_stub.exe");
  execFileSync(
    "g++",
    [
      "-O2",
      "-std=c++17",
      "-municode",
      "-mwindows",
      "-static",
      "-static-libgcc",
      "-static-libstdc++",
      path.join(installerDir, "setup.cpp"),
      resPath,
      "-o",
      stubExe,
      "-lole32",
      "-luuid",
      "-lshell32",
      "-lcomctl32",
      "-lgdi32"
    ],
    { stdio: "inherit" }
  );

  console.log("[5/6] Compressing standalone payload archive...");
  const payloadZip = path.join(installerDir, "payload.zip");
  await fsp.rm(payloadZip, { force: true });
  execFileSync("tar", ["-a", "-cf", payloadZip, "-C", stageDir, "."], { stdio: "inherit" });

  console.log("[6/6] Assembling single-file release/SiMplE-Setup.exe...");
  const finalExe = path.join(releaseDir, "SiMplE-Setup.exe");
  const stubBuf = await fsp.readFile(stubExe);
  const zipBuf = await fsp.readFile(payloadZip);
  const footer = Buffer.alloc(16);
  footer.writeBigUInt64LE(BigInt(zipBuf.byteLength), 0);
  footer.write("SMPLSFX1", 8, "ascii");

  await fsp.writeFile(finalExe, Buffer.concat([stubBuf, zipBuf, footer]));

  // Clean intermediate build artifacts
  await fsp.rm(stubExe, { force: true });
  await fsp.rm(payloadZip, { force: true });
  await fsp.rm(resPath, { force: true });

  const finalStat = await fsp.stat(finalExe);
  console.log(
    `\nSUCCESS! Built standalone Windows installer:\n  ${finalExe} (${(finalStat.size / (1024 * 1024)).toFixed(1)} MB)`
  );
}

main().catch((err) => {
  console.error("Installer build failed:", err);
  process.exit(1);
});
