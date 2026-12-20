import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_WORKFLOW_NAME,
  MAX_TITLE_CODE_POINTS,
  formatTurnTitle,
  readGitBranchFromCwd,
  resolveSessionTitle,
  sanitizeTitle,
  shortSessionId,
} from "../src/session-naming";

function buildRuntimeSecrets() {
  return {
    neatlogs: [
      "nli",
      "nlsa",
      "nloa",
      "nlor",
      "nldc",
      "nlpk",
      "nlac",
      "nlw",
    ].map((prefix) => `${prefix}_AbCdEf0123456789`),
    openaiProj: ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWx"].join("-"),
    anthropic: ["sk", "ant", "api03", "AbCdEfGhIjKlMnOpQrSt"].join("-"),
    openaiLive: ["sk", "live", "1234567890abcdef1234"].join("-"),
    openaiTest: ["sk", "test", "1234567890abcdef1234"].join("-"),
    openaiPlain: ["sk", "1234567890abcdef1234"].join("-"),
    awsAkia: ["AKIA", "0123456789ABCDEF"].join(""),
    awsAsia: ["ASIA", "FEDCBA9876543210"].join(""),
    githubGhp: ["ghp", "1234567890abcdefghij123456"].join("_"),
    githubPat: ["github", "pat", "11ABCDEF0123456789_xyz123"].join("_"),
    slackBot: ["xoxb", "1234567890", "abcdefghij"].join("-"),
    jwt: [
      "eyJ" + "hbGciOiJIUzI1NiJ9",
      "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    ].join("."),
    bearer: `Bearer ${"AbCdEf0123456789+/=~._-"}`,
    pemClosed: [
      "-----BEGIN " + "RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn",
      "-----END " + "RSA PRIVATE KEY-----",
    ].join("\n"),
    pemUnclosed: [
      "-----BEGIN " + "EC PRIVATE KEY-----",
      "MHcCAQEEIPartialTruncatedKeyMaterialWithoutEndMarker",
    ].join("\n"),
  };
}

describe("session-naming", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = "neatlogs-codex-naming-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("sanitizeTitle", () => {
    it("exports the expected default workflow name and code-point limit", () => {
      expect(DEFAULT_WORKFLOW_NAME).toBe("Codex CLI");
      expect(MAX_TITLE_CODE_POINTS).toBe(255);
    });

    it("preserves normal and hyphenated titles without false-positive redactions", () => {
      expect(sanitizeTitle("task-router-fix")).toBe("task-router-fix");
      expect(sanitizeTitle("risk-audit")).toBe("risk-audit");
      expect(sanitizeTitle("ask-question-handler-helper")).toBe("ask-question-handler-helper");
      expect(sanitizeTitle("nl-2458-semantic-session-naming")).toBe("nl-2458-semantic-session-naming");
      expect(sanitizeTitle("  Fix\tauth\nmiddleware\r\nnow  ")).toBe("Fix auth middleware now");
    });

    it("strips ASCII controls, C1 controls, zero-width format chars, all 12 Bidi controls, and lone surrogates", () => {
      const bidiAll12 = [
        "\u061c",
        "\u200e",
        "\u200f",
        "\u202a",
        "\u202b",
        "\u202c",
        "\u202d",
        "\u202e",
        "\u2066",
        "\u2067",
        "\u2068",
        "\u2069",
      ].join("");
      const zeroWidth = "\u00ad\u200b\u200c\u200d\u2060\ufeff";
      const controls = "\u0000\u0007\u001b\u007f\u0080\u0085\u009f";
      const loneSurrogates = "\ud83d\ude80"; // valid pair when adjacent, so test separated:
      expect(loneSurrogates).toBe("🚀");

      const dirty = `A${controls}B${zeroWidth}C${bidiAll12}D\ud83dE\ude80F 🚀`;
      expect(sanitizeTitle(dirty)).toBe("ABCDEF 🚀");
      expect(sanitizeTitle(`${controls}${zeroWidth}${bidiAll12}\ud83d\ude80`.replace("🚀", ""))).toBeUndefined();
      expect(sanitizeTitle("\ud83d")).toBeUndefined();
      expect(sanitizeTitle("\ude80")).toBeUndefined();
    });

    it("scrubs all high-confidence secret families including unclosed PEM headers", () => {
      const secrets = buildRuntimeSecrets();
      for (const key of secrets.neatlogs) {
        expect(sanitizeTitle(`use ${key} here`)).toBe("use [REDACTED] here");
      }
      expect(sanitizeTitle(`key=${secrets.openaiProj}`)).toBe("key=[REDACTED]");
      expect(sanitizeTitle(`key=${secrets.anthropic}`)).toBe("key=[REDACTED]");
      expect(sanitizeTitle(`key=${secrets.openaiLive}`)).toBe("key=[REDACTED]");
      expect(sanitizeTitle(`key=${secrets.openaiTest}`)).toBe("key=[REDACTED]");
      expect(sanitizeTitle(`key=${secrets.openaiPlain}`)).toBe("key=[REDACTED]");
      expect(sanitizeTitle(`aws ${secrets.awsAkia} and ${secrets.awsAsia}`)).toBe(
        "aws [REDACTED] and [REDACTED]",
      );
      expect(sanitizeTitle(`gh ${secrets.githubGhp} / ${secrets.githubPat}`)).toBe(
        "gh [REDACTED] / [REDACTED]",
      );
      expect(sanitizeTitle(`slack ${secrets.slackBot}`)).toBe("slack [REDACTED]");
      expect(sanitizeTitle(`jwt ${secrets.jwt}`)).toBe("jwt [REDACTED]");
      expect(sanitizeTitle(`auth ${secrets.bearer}`)).toBe("auth [REDACTED]");
      expect(sanitizeTitle(`prefix ${secrets.pemClosed} suffix`)).toBe("prefix [REDACTED] suffix");
      expect(sanitizeTitle(`prefix ${secrets.pemUnclosed}`)).toBe("prefix [REDACTED]");
      expect(sanitizeTitle(`prefix ${secrets.pemUnclosed}`)).not.toContain("MHcCAQEEI");
    });

    it("catches secrets obfuscated with embedded zero-width or control characters", () => {
      const obfuscated = ["sk", "\u200bproj", "\u0000AbCdEfGhIjKlMnOpQrSt"].join("-");
      expect(sanitizeTitle(obfuscated)).toBe("[REDACTED]");
    });

    it("redacts trailing JWT and API keys after 2000+ leading whitespace and control characters", () => {
      const secrets = buildRuntimeSecrets();
      const leading = " \t\n\u0000\u200b\u202e".repeat(400); // 2400 chars
      expect(sanitizeTitle(`${leading}${secrets.jwt}`)).toBe("[REDACTED]");
      expect(sanitizeTitle(`${leading}${secrets.openaiProj}`)).toBe("[REDACTED]");
      expect(sanitizeTitle(`${leading}${secrets.pemUnclosed}`)).toBe("[REDACTED]");
    });

    it("does not slice a secret mid-token at the 65_536 raw scan ceiling or 1024 cleaned limit", () => {
      const secrets = buildRuntimeSecrets();
      const rawBoundaryInput = `${" ".repeat(65_530)}${secrets.openaiProj}`;
      const rawBoundaryResult = sanitizeTitle(rawBoundaryInput);
      expect(rawBoundaryResult).toBe("[REDACTED]");
      expect(rawBoundaryResult).not.toContain("sk-");

      // Token crossing 1024 cleaned units where earlier redactions pull it into the 255-char window:
      // 14 * (72 + 1) = 1022 cleaned chars; JWT starts at 1010..1022 and crosses 1024 mid-token.
      const longOpenaiKey = ["sk", "proj", "A".repeat(64)].join("-"); // 72 chars
      const cleanedBoundaryInput = `${`${longOpenaiKey} `.repeat(14)}${secrets.jwt}`;
      const cleanedBoundaryResult = sanitizeTitle(cleanedBoundaryInput);
      expect(cleanedBoundaryResult).toBe(`${"[REDACTED] ".repeat(14)}[REDACTED]`);
      expect(cleanedBoundaryResult).not.toContain("eyJ");
      expect(cleanedBoundaryResult).not.toContain("sk-proj-");

      // Also test starting 12 chars before 1024 so a naive hard-cut at 1024 would leak "eyJhbGciOiJI"
      const longKeyPrefix = `${`${longOpenaiKey} `.repeat(13)}${"z".repeat(61)} `; // 13*73 + 62 = 1011
      const midTokenJwtResult = sanitizeTitle(`${longKeyPrefix}${secrets.jwt}`);
      expect(midTokenJwtResult).toBe(`${"[REDACTED] ".repeat(13)}${"z".repeat(61)} [REDACTED]`);
      expect(midTokenJwtResult).not.toContain("eyJ");
    });

    it("caps at 255 Unicode code points without splitting 4-byte emoji surrogate pairs", () => {
      const manyEmojis = "🚀".repeat(260);
      const result = sanitizeTitle(manyEmojis);
      expect(result).toBe("🚀".repeat(255));
      expect(Array.from(result!).length).toBe(255);
      expect(result!.length).toBe(510);

      const boundaryEmoji = `${"a".repeat(254)}🚀z`;
      const boundaryResult = sanitizeTitle(boundaryEmoji);
      expect(boundaryResult).toBe(`${"a".repeat(254)}🚀`);
      expect(Array.from(boundaryResult!).length).toBe(255);
    });

    it("handles 1 MiB adversarial inputs in under 20 ms", () => {
      const inputs = [
        " ".repeat(1_048_576),
        "\u200b".repeat(1_048_576),
        `a${"\u200b".repeat(1_048_576)}`,
        "word ".repeat(210_000),
      ];
      for (const input of inputs) {
        const start = performance.now();
        sanitizeTitle(input);
        const elapsed = performance.now() - start;
        expect(elapsed).toBeLessThan(20);
      }
      expect(sanitizeTitle(" ".repeat(1_048_576))).toBeUndefined();
      expect(sanitizeTitle(`a${"\u200b".repeat(1_048_576)}`)).toBe("a");
    });

    it("fails open on non-string and invalid limit inputs", () => {
      expect(sanitizeTitle(undefined)).toBeUndefined();
      expect(sanitizeTitle(null)).toBeUndefined();
      expect(sanitizeTitle(12345)).toBeUndefined();
      expect(sanitizeTitle({})).toBeUndefined();
      expect(sanitizeTitle("valid", 0)).toBeUndefined();
      expect(sanitizeTitle("valid", Number.NaN)).toBeUndefined();
    });
  });

  describe("readGitBranchFromCwd", () => {
    it("reads branch from standard .git/HEAD and subdirectories", () => {
      const repo = makeTempDir();
      const nested = join(repo, "packages", "sdk");
      mkdirSync(join(repo, ".git"), { recursive: true });
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/feat/nl-2458\n");

      expect(readGitBranchFromCwd(repo)).toBe("feat/nl-2458");
      expect(readGitBranchFromCwd(nested)).toBe("feat/nl-2458");
    });

    it("reads branch from a worktree .git gitdir pointer file (absolute and relative)", () => {
      const root = makeTempDir();
      const gitDir = join(root, "canonical", ".git", "worktrees", "wt-1");
      const wtAbsolute = join(root, "wt-abs");
      const wtRelative = join(root, "wt-rel");
      mkdirSync(gitDir, { recursive: true });
      mkdirSync(wtAbsolute, { recursive: true });
      mkdirSync(wtRelative, { recursive: true });
      writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/fix/worktree-branch\n");
      writeFileSync(join(wtAbsolute, ".git"), `gitdir: ${gitDir}\n`);
      writeFileSync(join(wtRelative, ".git"), "gitdir: ../canonical/.git/worktrees/wt-1\n");

      expect(readGitBranchFromCwd(wtAbsolute)).toBe("fix/worktree-branch");
      expect(readGitBranchFromCwd(wtRelative)).toBe("fix/worktree-branch");
    });

    it("returns undefined for detached HEAD and missing .git", () => {
      const repo = makeTempDir();
      mkdirSync(join(repo, ".git"), { recursive: true });
      writeFileSync(
        join(repo, ".git", "HEAD"),
        "45cf96afeb8a8bd8cf44851cbd029a2095245b9e\n",
      );
      expect(readGitBranchFromCwd(repo)).toBeUndefined();

      const plain = makeTempDir();
      expect(readGitBranchFromCwd(plain)).toBeUndefined();
      expect(readGitBranchFromCwd(join(plain, "does-not-exist"))).toBeUndefined();
    });

    it("rejects symlinked .git, symlinked HEAD, and symlinked worktree targets", () => {
      const root = makeTempDir();
      const realGit = join(root, "real-git");
      mkdirSync(realGit, { recursive: true });
      writeFileSync(join(realGit, "HEAD"), "ref: refs/heads/secret-branch\n");

      // Symlinked .git directory
      const symlinkDotGitRepo = join(root, "symlink-dot-git");
      mkdirSync(symlinkDotGitRepo, { recursive: true });
      symlinkSync(realGit, join(symlinkDotGitRepo, ".git"));
      expect(readGitBranchFromCwd(symlinkDotGitRepo)).toBeUndefined();

      // Symlinked .git/HEAD file
      const symlinkHeadRepo = join(root, "symlink-head");
      mkdirSync(join(symlinkHeadRepo, ".git"), { recursive: true });
      symlinkSync(join(realGit, "HEAD"), join(symlinkHeadRepo, ".git", "HEAD"));
      expect(readGitBranchFromCwd(symlinkHeadRepo)).toBeUndefined();

      // Regular .git pointer file pointing to a symlinked gitdir
      const symlinkTarget = join(root, "symlink-gitdir");
      symlinkSync(realGit, symlinkTarget);
      const pointerToSymlink = join(root, "pointer-to-symlink");
      mkdirSync(pointerToSymlink, { recursive: true });
      writeFileSync(join(pointerToSymlink, ".git"), `gitdir: ${symlinkTarget}\n`);
      expect(readGitBranchFromCwd(pointerToSymlink)).toBeUndefined();

      // Regular .git pointer file pointing to a real dir with symlinked HEAD
      const dirWithSymlinkHead = join(root, "real-wt-gitdir");
      mkdirSync(dirWithSymlinkHead, { recursive: true });
      symlinkSync(join(realGit, "HEAD"), join(dirWithSymlinkHead, "HEAD"));
      const pointerToSymlinkHead = join(root, "pointer-to-symlink-head");
      mkdirSync(pointerToSymlinkHead, { recursive: true });
      writeFileSync(join(pointerToSymlinkHead, ".git"), `gitdir: ${dirWithSymlinkHead}\n`);
      expect(readGitBranchFromCwd(pointerToSymlinkHead)).toBeUndefined();
    });
  });

  describe("shortSessionId", () => {
    it("strips sess_/session_/thread_ prefix only when followed by >= 8 alphanumerics", () => {
      expect(shortSessionId("sess_abcdef123456")).toBe("abcdef12");
      expect(shortSessionId("session_9876543210")).toBe("98765432");
      expect(shortSessionId("thread_a1b2-c3d4-e5f6")).toBe("a1b2c3d4");
      expect(shortSessionId("sess_abc")).toBe("sessabc");
      expect(shortSessionId("session_1")).toBe("session1");
      expect(shortSessionId("session-1")).toBe("session1");
      expect(shortSessionId("0195f3a2-7b4c-7d1e-8f90-123456789abc")).toBe("0195f3a2");
      expect(shortSessionId("___---___")).toBe("session");
      expect(shortSessionId("")).toBe("session");
    });
  });

  describe("resolveSessionTitle & formatTurnTitle", () => {
    it("follows exact 5-level priority order without ever using prompt text", () => {
      const repo = makeTempDir("neatlogs-repo-");
      mkdirSync(join(repo, ".git"), { recursive: true });
      writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");

      expect(
        resolveSessionTitle({
          sessionId: "sess_1234567890",
          cwd: repo,
          payloadSessionName: "Payload Name",
          payloadThreadTitle: "Thread Title",
          payloadCustomTitle: "Custom Title",
          transcriptSessionTitle: "Transcript Title",
          persistedSessionName: "Persisted Title",
          env: { NEATLOGS_SESSION_NAME: "Env Name" },
        }),
      ).toBe("Env Name");

      expect(
        resolveSessionTitle({
          sessionId: "sess_1234567890",
          cwd: repo,
          payloadSessionName: "Payload Name",
          transcriptSessionTitle: "Transcript Title",
          persistedSessionName: "Persisted Title",
          env: {},
        }),
      ).toBe("Payload Name");

      expect(
        resolveSessionTitle({
          sessionId: "sess_1234567890",
          cwd: repo,
          payloadThreadTitle: "Thread Title",
          payloadCustomTitle: "Custom Title",
          transcriptSessionTitle: "Transcript Title",
          env: {},
        }),
      ).toBe("Thread Title");

      expect(
        resolveSessionTitle({
          sessionId: "sess_1234567890",
          cwd: repo,
          payloadCustomTitle: "Custom Title",
          transcriptSessionTitle: "Transcript Title",
          env: {},
        }),
      ).toBe("Custom Title");

      expect(
        resolveSessionTitle({
          sessionId: "sess_1234567890",
          cwd: repo,
          transcriptSessionTitle: "Transcript Title",
          persistedSessionName: "Persisted Title",
          env: {},
        }),
      ).toBe("Transcript Title");

      expect(
        resolveSessionTitle({
          sessionId: "sess_1234567890",
          cwd: repo,
          persistedSessionName: "Persisted Title",
          env: {},
        }),
      ).toBe("Persisted Title");
    });

    it("formats structural fallback without leaking parent path segments", () => {
      const repo = makeTempDir("my-app-");
      mkdirSync(join(repo, ".git"), { recursive: true });
      writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/feat/naming\n");
      const baseName = repo.split("/").pop()!;

      const withBranch = resolveSessionTitle({
        sessionId: "sess_abcd1234ef56",
        cwd: repo,
        env: {},
      });
      expect(withBranch).toBe(`${baseName} (feat/naming) · abcd1234`);
      expect(withBranch).not.toContain("/var/");
      expect(withBranch).not.toContain("/tmp/");

      expect(
        resolveSessionTitle({
          sessionId: "sess_abcd1234ef56",
          cwd: "/Users/alice/private-dir/my-service/",
          env: {},
        }),
      ).toBe("my-service · abcd1234");

      expect(
        resolveSessionTitle({
          sessionId: "sess_abcd1234ef56",
          cwd: "/",
          env: {},
        }),
      ).toBe("Session · abcd1234");

      expect(
        resolveSessionTitle({
          sessionId: "sess_abcd1234ef56",
          cwd: ".",
          env: {},
        }),
      ).toBe("Session · abcd1234");

      expect(
        resolveSessionTitle({
          sessionId: "sess_abcd1234ef56",
          env: {},
        }),
      ).toBe("Session · abcd1234");
    });

    it("preserves Turn N suffix within 255 Unicode code points including 4-byte emojis", () => {
      expect(formatTurnTitle("my-repo (main) · abcd1234", 1)).toBe(
        "my-repo (main) · abcd1234 · Turn 1",
      );

      const emojiTitle = "🚀".repeat(255);
      const turnTitle = formatTurnTitle(emojiTitle, 12);
      expect(turnTitle.endsWith(" · Turn 12")).toBe(true);
      expect(Array.from(turnTitle).length).toBeLessThanOrEqual(255);
      expect(turnTitle).toBe(`${"🚀".repeat(245)} · Turn 12`);
    });
  });
});
