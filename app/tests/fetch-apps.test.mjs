import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, chmod, copyFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";

test("fetch-apps downloads the Windows tarball and requires cockpit.exe", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acme-fetch-"));
  const home = join(dir, "home");
  const tools = join(dir, "tools");
  await mkdir(home);
  await mkdir(tools);
  await writeFile(join(tools, "uname"), '#!/bin/sh\ncase "$1" in -s) echo MINGW64_NT-10.0 ;; -m) echo x86_64 ;; esac\n');
  await chmod(join(tools, "uname"), 0o755);
  const file = "cockpit-apps-9.9.9-x86_64-pc-windows-msvc.tar.gz";
  let archive;
  const requested = [];
  const server = createServer((req, res) => {
    requested.push(req.url);
    if (req.url === `/v9.9.9/${file}`) return res.end(archive);
    if (req.url === `/v9.9.9/${file}.sha256`) return res.end(`${createHash("sha256").update(archive).digest("hex")}  ${file}\n`);
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    for (const exe of ["cockpit.exe", "cockpit"]) {
      const root = join(dir, exe);
      const payload = join(root, "payload");
      await mkdir(payload, { recursive: true });
      await copyFile(new URL("../../herdr/fetch-apps.sh", import.meta.url), join(root, "fetch-apps.sh"));
      await writeFile(join(root, "herdr-plugin.toml"), 'version = "9.9.9"\n');
      await writeFile(join(payload, exe), "acme binary\n");
      // Relative names: GNU tar reads `C:` of an absolute Windows path as a host.
      const packed = spawnSync("tar", ["-czf", "asset.tar.gz", "-C", "payload", exe], { cwd: root });
      assert.equal(packed.status, 0, String(packed.stderr));
      archive = await readFile(join(root, "asset.tar.gz"));
      const child = spawn("sh", ["-c", 'tools=$1; if command -v cygpath >/dev/null; then tools=$(cygpath -u "$tools"); fi; PATH="$tools:$PATH" exec sh "$2"', "fetch-test", tools, join(root, "fetch-apps.sh")], { env: {
        ...process.env, HOME: home.replaceAll("\\", "/"),
        COCKPIT_RELEASES_URL: `http://127.0.0.1:${server.address().port}`,
      } });
      let stderr = "";
      child.stderr.on("data", (data) => { stderr += data; });
      const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
      assert.equal(code, exe === "cockpit.exe" ? 0 : 1, stderr);
      if (code === 0) {
        assert.equal(await readFile(join(root, "bin", "cockpit.exe"), "utf8"), "acme binary\n");
        assert.equal(await readFile(join(root, "bin", ".version"), "utf8"), "9.9.9\n");
      } else assert.match(stderr, /no cockpit binary in the archive/);
    }
    assert.deepEqual(requested, [file, `${file}.sha256`, file, `${file}.sha256`].map((name) => `/v9.9.9/${name}`));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
