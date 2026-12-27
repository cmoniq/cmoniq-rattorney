import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { afterEach, describe, it } from "node:test"
import { fileURLToPath } from "node:url"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const scriptPath = join(packageRoot, "scripts", "install_systemd_unit.sh")

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-unit-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("rattorney scripts/install_systemd_unit.sh", () => {
  it("prints a Restart=always loopback unit on port 4175 with --no-open", () => {
    const dir = makeTempDir()
    const fakeEntry = join(dir, "main.js")
    writeFileSync(fakeEntry, "// entry\n")

    const defaultUnit = spawnSync(
      "bash",
      [scriptPath, "--print-unit", "--entry", fakeEntry, "--node", "/usr/bin/node"],
      { encoding: "utf8" },
    )
    assert.equal(defaultUnit.status, 0, defaultUnit.stderr)
    assert.match(defaultUnit.stdout, /Description=rattorney-ui - Read-only Task Overview web UI/)
    assert.match(
      defaultUnit.stdout,
      new RegExp(`ExecStart=/usr/bin/node ${fakeEntry} ui --host 127\\.0\\.0\\.1 --port 4175 --no-open`),
    )
    assert.match(defaultUnit.stdout, /EnvironmentFile=-%h\/\.config\/quotapus\/remote\.env/)
    assert.match(defaultUnit.stdout, /Restart=always/)
    assert.doesNotMatch(defaultUnit.stdout, /\/usr\/bin:.*\/usr\/bin/)

    const customUnit = spawnSync(
      "bash",
      [scriptPath, "--print-unit", "--entry", fakeEntry, "--node", "/opt/node/bin/node", "--port", "4275"],
      { encoding: "utf8" },
    )
    assert.equal(customUnit.status, 0, customUnit.stderr)
    assert.match(customUnit.stdout, /Environment="PATH=\/opt\/node\/bin:/)
    assert.match(customUnit.stdout, /--host 127\.0\.0\.1 --port 4275 --no-open/)
  })

  it("refuses unknown arguments, non-loopback hosts, invalid ports, missing values, and missing builds loudly", () => {
    const dir = makeTempDir()
    const fakeEntry = join(dir, "main.js")
    writeFileSync(fakeEntry, "// entry\n")

    const unknown = spawnSync("bash", [scriptPath, "--bogus"], { encoding: "utf8" })
    assert.equal(unknown.status, 2)
    assert.match(unknown.stderr, /REFUSED:.*--bogus/)
    assert.match(unknown.stderr, /The way out:/)

    const missingVal = spawnSync("bash", [scriptPath, "--port"], { encoding: "utf8" })
    assert.equal(missingVal.status, 2)
    assert.match(missingVal.stderr, /REFUSED:.*--port/)

    for (const badPort of ["0", "70000", "abc"]) {
      const bad = spawnSync("bash", [scriptPath, "--print-unit", "--entry", fakeEntry, "--port", badPort], {
        encoding: "utf8",
      })
      assert.equal(bad.status, 2)
      assert.match(bad.stderr, /REFUSED:.*--port/)
    }

    const badHost = spawnSync("bash", [scriptPath, "--print-unit", "--entry", fakeEntry, "--host", "0.0.0.0"], {
      encoding: "utf8",
    })
    assert.equal(badHost.status, 2)
    assert.match(badHost.stderr, /REFUSED:.*--host/)

    const missingBuild = spawnSync(
      "bash",
      [scriptPath, "--print-unit", "--entry", join(dir, "missing.js")],
      { encoding: "utf8" },
    )
    assert.equal(missingBuild.status, 1)
    assert.match(missingBuild.stderr, /REFUSED:.*missing/)
  })
})
