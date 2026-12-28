// Windows x64 pre-releases only. The upstream package.json and version stay intact.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const pkg = require("../package.json");

const root = path.resolve(__dirname, "..");
const productName = "Snow Sync";
const appId = "com.snow.private.sync";
const output = "release/sync-beta";

function versionFromTag(tag) {
  const match = /^sync-v(\d+\.\d+\.\d+)-beta\.([1-9]\d*)$/.exec(tag);
  assert(
    match && match[1] === pkg.version && Number(match[2]) <= 65535,
    `Expected sync-v${pkg.version}-beta.N (1–65535)`,
  );
  return tag.slice("sync-v".length);
}

function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

async function pack(tag) {
  const version = versionFromTag(tag);
  assert.equal(process.platform, "win32");
  assert.equal(process.arch, "x64");
  process.chdir(root);
  const { build, Platform, Arch } = require("electron-builder");
  const { extractFile } = require("@electron/asar");
  const prefix = `SnowSync-${version}-x64`;
  const setup = `${prefix}-Setup.exe`;
  const portable = `${prefix}-Portable.exe`;
  const run = (file, ...args) =>
    execFileSync(process.execPath, [file, ...args], { stdio: "inherit" });
  run("scripts/patch-nsis-keep-shortcuts.cjs");
  const artifacts = await build({
    targets: Platform.WINDOWS.createTarget(["nsis", "portable"], Arch.x64),
    publish: "never",
    config: {
      appId,
      productName,
      extraMetadata: {
        name: "snow-sync",
        productName,
        version,
        description: "Snow Sync — experimental feature test build",
      },
      directories: { output },
      electronDist: "node_modules/electron/dist",
      extraFiles: [{ from: "LICENSE", to: "Snow-Sync-LICENSE.txt" }],
      publish: null,
      win: { signExecutable: false, artifactName: portable },
      nsis: {
        guid: "1946e851-6398-4264-8ab4-4cef26a3c044",
        shortcutName: productName,
        allowElevation: false,
        perMachine: false,
        runAfterFinish: false,
        artifactName: setup,
      },
    },
  });

  const unpacked = path.join(output, "win-unpacked");
  const resources = path.join(unpacked, "resources");
  const archive = path.resolve(resources, "app.asar");
  run("scripts/check-packaged-runtime-deps.mjs", archive);
  assert(fs.statSync(path.join(unpacked, `${productName}.exe`)).size > 0);
  assert.equal(
    sha256(path.join(unpacked, "Snow-Sync-LICENSE.txt")),
    sha256("LICENSE"),
  );
  assert(
    !fs.existsSync(path.join(resources, "app-update.yml")),
    "Unexpected updater feed",
  );
  const read = (file) =>
    extractFile(archive, path.normalize(file)).toString("utf8");
  const metadata = JSON.parse(read("package.json"));
  assert.equal(metadata.productName, productName);
  assert.equal(metadata.version, version);
  assert(
    read("out/main/index.js").includes(appId),
    "Missing Snow Sync app identity",
  );
  assert(
    read("out/preload/index.cjs").includes("private-sync:status"),
    "Missing sync API",
  );
  const binding = "native/snow_native.win32-x64-msvc.node";
  assert.equal(
    sha256(path.join(`${archive}.unpacked`, binding)),
    sha256(binding),
  );

  // Do not glob release/: other local builds and diagnostic files live there.
  const sums = [setup, portable].map((name) => {
    const file = path.resolve(output, name);
    assert(
      artifacts.some((artifact) => path.resolve(artifact) === file),
      `Missing build output: ${name}`,
    );
    assert(fs.statSync(file).size > 0);
    return `${sha256(file)}  ${name}\n`;
  });
  fs.writeFileSync(path.join(output, "SHA256SUMS.txt"), sums.join(""));
  console.log(sums.join(""));
}

module.exports = { versionFromTag };
if (require.main === module) {
  pack(process.argv[2]).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
