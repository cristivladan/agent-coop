import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));

function isCoveredByFiles(relPath, files) {
  const normalized = relPath.replace(/^\.\//, "");
  return files.some((entry) => {
    const clean = entry.replace(/^\.\//, "").replace(/\/+$/, "");
    return normalized === clean || normalized.startsWith(`${clean}/`);
  });
}

test("package.json whitelists runtime files cleanly with zero dependencies and valid bin targets", () => {
  assert.equal(pkg.name, "@cristivladan/agent-coop");
  assert.equal(pkg.dependencies, undefined, "package must remain zero-dependency");
  assert.match(pkg.repository?.url ?? "", /^git\+https:\/\//, "repository.url must be normalized for npm publish");
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, "package.json must declare an explicit files whitelist");

  // Must include runtime skill, templates, rules, README, LICENSE, and README images
  for (const required of ["skills/agent-coop/", "templates/", "rules/", "assets/", "README.md", "LICENSE"]) {
    assert.ok(pkg.files.includes(required), `package.json files must include ${required}`);
  }

  // Must not ship tests, CI workflows, scoreboard, or Claude directory plugin archive in npm tarball
  for (const excluded of ["test", "test/", ".github", ".github/", "scoreboard", "scoreboard/", "plugins", "plugins/"]) {
    assert.ok(!pkg.files.includes(excluded), `package.json files must exclude ${excluded}`);
  }

  // Every bin target exists, has a Node shebang, and is covered by package.json files
  assert.deepEqual(Object.keys(pkg.bin).sort(), ["agent-coop", "agent-coop-status", "agent-coop-wake"]);
  for (const [cmd, relTarget] of Object.entries(pkg.bin)) {
    assert.ok(!relTarget.startsWith("./"), `bin target for ${cmd} must be normalized without leading './'`);
    const absTarget = resolve(root, relTarget);
    assert.ok(existsSync(absTarget), `Missing bin target for ${cmd}: ${relTarget}`);
    assert.ok(isCoveredByFiles(relTarget, pkg.files), `bin target ${relTarget} must be covered by package.json files`);
    const firstLine = readFileSync(absTarget, "utf8").split(/\r?\n/, 1)[0];
    assert.equal(firstLine, "#!/usr/bin/env node", `${relTarget} must start with #!/usr/bin/env node`);
  }

  // Every local image embedded in README.md is also included so npmjs.com renders cleanly
  const readme = readFileSync(resolve(root, "README.md"), "utf8");
  for (const [, src] of readme.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)) {
    if (/^https?:\/\//i.test(src)) continue;
    assert.ok(isCoveredByFiles(src, pkg.files), `README image ${src} must be included in package.json files`);
  }
});

test("all exposed bin scripts execute cleanly through symlinked/junctioned npm bin paths and remain import-safe", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "agent-coop-bin-"));
  const repoDir = join(tempRoot, "repo");
  const scriptsDir = resolve(root, "skills", "agent-coop", "scripts");
  const linkedScriptsDir = join(tempRoot, "linked-scripts");
  const linkType = process.platform === "win32" ? "junction" : "dir";

  try {
    symlinkSync(scriptsDir, linkedScriptsDir, linkType);

    // Initialize a minimal git repo for status/wake bin smoke checks
    const gitInit = spawnSync("git", ["init", repoDir], { encoding: "utf8" });
    assert.equal(gitInit.status, 0, gitInit.stderr);

    // 1. agent-coop via linked path runs --help and initializes state
    const helpRes = spawnSync(process.execPath, [join(linkedScriptsDir, "coop.mjs"), "--help"], {
      encoding: "utf8",
      cwd: repoDir,
    });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /agent-coop CLI/);

    const initRes = spawnSync(process.execPath, [join(linkedScriptsDir, "coop.mjs"), "init"], {
      encoding: "utf8",
      cwd: repoDir,
    });
    assert.equal(initRes.status, 0, initRes.stderr);

    // 2. agent-coop-status via linked path executes report --json
    const statusRes = spawnSync(process.execPath, [join(linkedScriptsDir, "coop-status.mjs"), "report", "--json"], {
      encoding: "utf8",
      cwd: repoDir,
    });
    assert.equal(statusRes.status, 0, statusRes.stderr);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.ok(statusJson && typeof statusJson === "object");

    // 3. agent-coop-wake via linked path executes status cleanly with a minimal wake.json
    const wakeCfgPath = join(repoDir, ".git", "agent-coop", "wake.json");
    writeFileSync(
      wakeCfgPath,
      JSON.stringify({ targets: [{ name: "demo", via: "command", agents: ["codex"], command: ["echo", "ok"] }] }),
      "utf8",
    );
    const wakeRes = spawnSync(process.execPath, [join(linkedScriptsDir, "coop-wake.mjs"), "status"], {
      encoding: "utf8",
      cwd: repoDir,
    });
    assert.equal(wakeRes.status, 0, wakeRes.stderr);
    const wakeJson = JSON.parse(wakeRes.stdout);
    assert.ok(Array.isArray(wakeJson) && wakeJson.some((t) => t.target === "demo"));

    // 4. Direct file symlink check on POSIX (exact match for npm node_modules/.bin/<cmd> file symlinks)
    if (process.platform !== "win32") {
      for (const [binName, scriptName, args, check] of [
        ["agent-coop", "coop.mjs", ["--help"], (out) => assert.match(out, /agent-coop CLI/)],
        ["agent-coop-status", "coop-status.mjs", ["report", "--json"], (out) => assert.ok(JSON.parse(out))],
        ["agent-coop-wake", "coop-wake.mjs", ["status"], (out) => assert.ok(Array.isArray(JSON.parse(out)))],
      ]) {
        const binLink = join(tempRoot, binName);
        symlinkSync(join(scriptsDir, scriptName), binLink);
        const res = spawnSync(process.execPath, [binLink, ...args], { encoding: "utf8", cwd: repoDir });
        assert.equal(res.status, 0, `${binName} via file symlink failed: ${res.stderr}`);
        check(res.stdout);
      }
    }

    // 5. Importing any bin module does not auto-run main()
    for (const scriptName of ["coop.mjs", "coop-status.mjs", "coop-wake.mjs"]) {
      const scriptUrl = pathToFileURL(join(scriptsDir, scriptName)).href;
      const imp = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", `await import(${JSON.stringify(scriptUrl)}); console.log("IMPORT_OK");`],
        { encoding: "utf8", cwd: repoDir },
      );
      assert.equal(imp.status, 0, `${scriptName} import failed: ${imp.stderr}`);
      assert.equal(imp.stdout.trim(), "IMPORT_OK");
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
