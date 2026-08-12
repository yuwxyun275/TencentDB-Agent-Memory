import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  inferRepositoryPathEvidence,
  inferRepositoryPaths,
  selectRepositoryPromptPaths,
} from "./repository-paths.js";

describe("inferRepositoryPaths", () => {
  let workspace = "";

  afterEach(() => {
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it("keeps only tracked repository paths and prioritizes implementation files", async () => {
    workspace = mkdtempSync(path.join(tmpdir(), "topic4-paths-"));
    for (const directory of ["src/core", "testing", "docs"]) {
      mkdirSync(path.join(workspace, directory), { recursive: true });
    }
    writeFileSync(path.join(workspace, "src/core/unittest.py"), "class TestCase:\n    def tearDown(self): pass\n");
    writeFileSync(path.join(workspace, "testing/test_debugging.py"), "def test_tearDown(): pass\n");
    writeFileSync(path.join(workspace, "docs/unittest.md"), "TestCase.tearDown documentation\n");
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    execFileSync("git", ["add", "."], { cwd: workspace });

    const paths = await inferRepositoryPaths(
      workspace,
      "unittest.TestCase.tearDown fails; see /srv/external/test_repro.py",
    );

    expect(paths).not.toContain("srv/external/test_repro.py");
    expect(paths[0]).toBe("src/core/unittest.py");
    expect(paths).toContain("testing/test_debugging.py");
  });

  it("ranks exact definitions ahead of imports, tests, and documentation", async () => {
    workspace = mkdtempSync(path.join(tmpdir(), "topic4-paths-"));
    for (const directory of ["package", "tests", "docs"]) {
      mkdirSync(path.join(workspace, directory), { recursive: true });
    }
    writeFileSync(path.join(workspace, "package/selector.py"), "class SequentialFeatureSelector:\n    pass\n");
    writeFileSync(path.join(workspace, "package/__init__.py"), "from .selector import SequentialFeatureSelector\n");
    writeFileSync(path.join(workspace, "tests/test_selector.py"), "from package import SequentialFeatureSelector\n");
    writeFileSync(path.join(workspace, "docs/selector.md"), "SequentialFeatureSelector documentation\n");
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    execFileSync("git", ["add", "."], { cwd: workspace });

    const result = await inferRepositoryPathEvidence(
      workspace,
      "Unable to pass reusable splits to SequentialFeatureSelector",
    );

    expect(result.promptPaths[0]).toBe("package/selector.py");
    expect(result.promptPaths).toHaveLength(1);
    expect(result.candidates[0].definitionTerms).toContain("SequentialFeatureSelector");
  });

  it("uses domain-term co-occurrence when no explicit symbol exists", async () => {
    workspace = mkdtempSync(path.join(tmpdir(), "topic4-paths-"));
    mkdirSync(path.join(workspace, "package"), { recursive: true });
    writeFileSync(path.join(workspace, "package/proxy.py"), "# proxy authentication handling\ndef rebuild_auth(): pass\n");
    writeFileSync(path.join(workspace, "package/network.py"), "# generic proxy selection\n");
    writeFileSync(path.join(workspace, "README.md"), "proxy authentication 407\n");
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    execFileSync("git", ["add", "."], { cwd: workspace });

    const result = await inferRepositoryPathEvidence(workspace, "Proxy authentication returns HTTP 407");

    expect(result.paths[0]).toBe("package/proxy.py");
    expect(result.promptPaths).toEqual([]);
    expect(result.promptPaths).not.toContain("README.md");
  });

  it("allows a bounded domain-only route only with score, margin, and term agreement", () => {
    const selected = selectRepositoryPromptPaths([
      {
        path: "lib/contour.py",
        score: 24.8,
        strongTerms: [],
        definitionTerms: [],
        domainTerms: ["arrays", "passed", "contour"],
      },
      {
        path: "lib/tri/_tricontour.py",
        score: 20.24,
        strongTerms: [],
        definitionTerms: [],
        domainTerms: ["arrays", "contour"],
      },
      {
        path: "lib/status_codes.py",
        score: 9.97,
        strongTerms: [],
        definitionTerms: [],
        domainTerms: ["proxy", "auth", "407"],
      },
    ], []);

    expect(selected).toEqual(["lib/contour.py", "lib/tri/_tricontour.py"]);
    expect(selectRepositoryPromptPaths([
      {
        path: "lib/status_codes.py",
        score: 9.97,
        strongTerms: [],
        definitionTerms: [],
        domainTerms: ["proxy", "auth", "407"],
      },
    ], [])).toEqual([]);
  });
});
