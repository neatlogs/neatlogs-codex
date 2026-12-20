import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { CodexHookPayload } from "./codex-events";

export const DEFAULT_WORKFLOW_NAME = "Codex CLI";
export const MAX_TITLE_CODE_POINTS = 255;

const RAW_SCAN_CEILING = 65_536;
const CLEANED_BUFFER_LIMIT = 1_024;
const MAX_TOKEN_CONTINUATION = 8_192;
const MAX_GIT_FILE_BYTES = 4_096;
const MAX_GIT_PARENT_DEPTH = 32;
const SHORT_ID_LENGTH = 8;
const SHORT_ID_SCAN_LIMIT = 4_096;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\b(?:nli|nlsa|nloa|nlor|nldc|nlpk|nlac|nlw)_[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.(?:[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]*)/g,
];

const TRUNCATED_SECRET_PREFIX_RE =
  /\b(?:eyJ|sk-|(?:nli|nlsa|nloa|nlor|nldc|nlpk|nlac|nlw)_|(?:AKIA|ASIA)|gh[pousr]_|github_pat_|xox[baprs]-)/;

export interface SessionTitleInput {
  sessionId: string;
  cwd?: string;
  payloadSessionName?: string;
  payloadThreadTitle?: string;
  payloadCustomTitle?: string;
  transcriptSessionTitle?: string;
  persistedSessionName?: string;
  transcriptGitBranch?: string;
  persistedGitBranch?: string;
  env?: NodeJS.ProcessEnv;
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function isStrippedCode(code: number): boolean {
  // Non-whitespace ASCII controls (\u0000-\u0008, \u000E-\u001F, \u007F)
  // and C1 controls (\u0080-\u009F)
  if (
    code <= 0x08 ||
    (code >= 0x0e && code <= 0x1f) ||
    (code >= 0x7f && code <= 0x9f)
  ) {
    return true;
  }
  // Zero-width / invisible format chars (\u00AD, \u200B-\u200D, \u2060, \uFEFF)
  if (
    code === 0xad ||
    (code >= 0x200b && code <= 0x200d) ||
    code === 0x2060 ||
    code === 0xfeff
  ) {
    return true;
  }
  // 12 Unicode Bidi controls (\u061C, \u200E-\u200F, \u202A-\u202E, \u2066-\u2069)
  return (
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function scanSinglePass(value: string): string {
  const len = value.length;
  let cleaned = "";
  let cleanedLen = 0;
  let pendingSpace = false;
  let inToken = false;
  let lastTokenStart = 0;
  let i = 0;

  while (i < len && i < RAW_SCAN_CEILING && cleanedLen < CLEANED_BUFFER_LIMIT) {
    const code = value.charCodeAt(i);
    if (isWhitespaceCode(code)) {
      if (cleanedLen > 0) pendingSpace = true;
      inToken = false;
      i += 1;
      continue;
    }
    if (isStrippedCode(code)) {
      i += 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < len) {
        const low = value.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          if (pendingSpace) {
            cleaned += " ";
            cleanedLen += 1;
            pendingSpace = false;
          }
          if (!inToken) lastTokenStart = cleaned.length;
          cleaned += value.slice(i, i + 2);
          cleanedLen += 2;
          inToken = true;
          i += 2;
          continue;
        }
      }
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      i += 1;
      continue;
    }
    if (pendingSpace) {
      cleaned += " ";
      cleanedLen += 1;
      pendingSpace = false;
    }
    if (!inToken) lastTokenStart = cleaned.length;
    cleaned += value[i];
    cleanedLen += 1;
    inToken = true;
    i += 1;
  }

  // If the scan ceiling or cleaned buffer limit was hit inside a non-whitespace
  // token, finish reading that token (bounded to +8_192 raw units) so large
  // tokens such as RS256/OIDC JWTs are not sliced mid-token before regex scrubbing.
  if (inToken && i < len) {
    let extraRaw = 0;
    while (i < len && extraRaw < MAX_TOKEN_CONTINUATION) {
      const code = value.charCodeAt(i);
      if (isWhitespaceCode(code)) break;
      if (isStrippedCode(code)) {
        i += 1;
        extraRaw += 1;
        continue;
      }
      if (code >= 0xd800 && code <= 0xdbff) {
        if (i + 1 < len) {
          const low = value.charCodeAt(i + 1);
          if (low >= 0xdc00 && low <= 0xdfff) {
            cleaned += value.slice(i, i + 2);
            i += 2;
            extraRaw += 2;
            continue;
          }
        }
        i += 1;
        extraRaw += 1;
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        i += 1;
        extraRaw += 1;
        continue;
      }
      cleaned += value[i];
      i += 1;
      extraRaw += 1;
    }

    // If a token is still cut mid-token after the +8_192 continuation ceiling
    // and starts with a known secret prefix, redact the truncated token cleanly.
    if (i < len && !isWhitespaceCode(value.charCodeAt(i))) {
      const tail = cleaned.slice(lastTokenStart);
      const prefixMatch = TRUNCATED_SECRET_PREFIX_RE.exec(tail);
      if (prefixMatch) {
        cleaned = `${cleaned.slice(0, lastTokenStart + prefixMatch.index)}[REDACTED]`;
      } else {
        const beforeToken = cleaned.slice(0, lastTokenStart);
        if (/\bBearer $/i.test(beforeToken)) {
          cleaned = beforeToken.replace(/\bBearer $/i, "[REDACTED]");
        }
      }
    }
  }

  return cleaned;
}

export function sanitizeTitle(
  value: unknown,
  maxCodePoints = MAX_TITLE_CODE_POINTS,
): string | undefined {
  try {
    if (typeof value !== "string" || value.length === 0) return undefined;
    if (!Number.isFinite(maxCodePoints) || maxCodePoints <= 0) return undefined;
    const limit = Math.floor(maxCodePoints);

    let scrubbed = scanSinglePass(value);
    if (!scrubbed) return undefined;

    for (const pattern of SECRET_PATTERNS) {
      scrubbed = scrubbed.replace(pattern, "[REDACTED]");
    }

    const collapsed = scrubbed.replace(/\s+/g, " ").trim();
    if (!collapsed) return undefined;

    const capped = Array.from(collapsed).slice(0, limit).join("").trim();
    return capped || undefined;
  } catch {
    return undefined;
  }
}

function readBoundedRegularFile(
  filePath: string,
  maxBytes = MAX_GIT_FILE_BYTES,
): string | undefined {
  const linkStat = lstatSync(filePath);
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) return undefined;
  const fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) return undefined;
    const buffer = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function parseGitHeadBranch(headContent: string | undefined): string | undefined {
  if (!headContent) return undefined;
  const firstLine = headContent.split(/\r?\n/, 1)[0]?.trim();
  if (!firstLine) return undefined;
  const match = /^ref:\s+refs\/heads\/(.+)$/.exec(firstLine);
  if (!match) return undefined;
  return sanitizeTitle(match[1]);
}

export function readGitBranchFromCwd(cwd?: string): string | undefined {
  try {
    if (typeof cwd !== "string" || !cwd.trim()) return undefined;
    const startDir = resolve(cwd);
    if (!statSync(startDir).isDirectory()) return undefined;

    let current = startDir;
    for (let depth = 0; depth < MAX_GIT_PARENT_DEPTH; depth += 1) {
      const dotGitPath = join(current, ".git");
      let dotGitStat;
      try {
        dotGitStat = lstatSync(dotGitPath);
      } catch {
        const parent = dirname(current);
        if (parent === current) return undefined;
        current = parent;
        continue;
      }

      if (dotGitStat.isSymbolicLink()) return undefined;

      if (dotGitStat.isDirectory()) {
        return parseGitHeadBranch(readBoundedRegularFile(join(dotGitPath, "HEAD")));
      }

      if (dotGitStat.isFile()) {
        const pointer = readBoundedRegularFile(dotGitPath);
        const firstLine = pointer?.split(/\r?\n/, 1)[0]?.trim();
        const match = firstLine ? /^gitdir:\s*(.+)$/i.exec(firstLine) : null;
        if (!match) return undefined;
        const rawGitDir = match[1].trim();
        if (!rawGitDir || rawGitDir.includes("\0")) return undefined;
        const resolvedGitDir = isAbsolute(rawGitDir) ? rawGitDir : resolve(current, rawGitDir);
        const gitDirStat = lstatSync(resolvedGitDir);
        if (gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) return undefined;
        return parseGitHeadBranch(readBoundedRegularFile(join(resolvedGitDir, "HEAD")));
      }

      return undefined;
    }

    return undefined;
  } catch {
    return undefined;
  }
}

function extractRepoName(cwd: string | undefined): string | undefined {
  if (typeof cwd !== "string") return undefined;
  const trimmedRaw = cwd.trim();
  let end = trimmedRaw.length;
  while (
    end > 0 &&
    (trimmedRaw.charCodeAt(end - 1) === 47 || trimmedRaw.charCodeAt(end - 1) === 92)
  ) {
    end -= 1;
  }
  const trimmed = end === trimmedRaw.length ? trimmedRaw : trimmedRaw.slice(0, end);
  if (!trimmed || trimmed === "." || trimmed === "..") return undefined;
  if (/^[A-Za-z]:$/.test(trimmed)) return undefined;
  const lastSep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed;
  if (!base || base === "." || base === "..") return undefined;
  return sanitizeTitle(base);
}

function extractAlnum(value: string, maxChars: number): string {
  let result = "";
  const limit = Math.min(value.length, SHORT_ID_SCAN_LIMIT);
  for (let i = 0; i < limit && result.length < maxChars; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a)
    ) {
      result += value[i];
    }
  }
  return result;
}

export function shortSessionId(sessionId: unknown): string {
  try {
    if (typeof sessionId !== "string" || !sessionId) return "session";
    const prefixMatch = /^(?:sess|session|thread)_/i.exec(sessionId);
    if (prefixMatch) {
      const afterPrefix = extractAlnum(sessionId.slice(prefixMatch[0].length), SHORT_ID_LENGTH);
      if (afterPrefix.length >= SHORT_ID_LENGTH) return afterPrefix;
    }
    const alnum = extractAlnum(sessionId, SHORT_ID_LENGTH);
    return alnum || "session";
  } catch {
    return "session";
  }
}

export function extractPayloadSessionName(
  payload: Pick<CodexHookPayload, "session_name" | "thread_title" | "custom_title">,
): string | undefined {
  return (
    sanitizeTitle(payload.session_name) ??
    sanitizeTitle(payload.thread_title) ??
    sanitizeTitle(payload.custom_title)
  );
}

function capPreservingSuffix(
  prefix: string,
  suffix: string,
  maxCodePoints = MAX_TITLE_CODE_POINTS,
): string {
  const limit =
    Number.isFinite(maxCodePoints) && maxCodePoints > 0
      ? Math.floor(maxCodePoints)
      : MAX_TITLE_CODE_POINTS;
  const suffixChars = Array.from(suffix);
  const maxPrefix = Math.max(0, limit - suffixChars.length);
  if (maxPrefix === 0) {
    return suffixChars.slice(0, limit).join("").trim();
  }
  const prefixChars = Array.from(prefix);
  const truncatedPrefix =
    prefixChars.length <= maxPrefix
      ? prefix
      : prefixChars.slice(0, maxPrefix).join("").trim();
  return truncatedPrefix ? `${truncatedPrefix}${suffix}` : suffix.trim();
}

export function resolveSessionTitle(input: SessionTitleInput): string {
  try {
    const env = input.env ?? process.env;
    const fromEnv = sanitizeTitle(env["NEATLOGS_SESSION_NAME"]);
    if (fromEnv) return fromEnv;

    const fromPayload =
      sanitizeTitle(input.payloadSessionName) ??
      sanitizeTitle(input.payloadThreadTitle) ??
      sanitizeTitle(input.payloadCustomTitle);
    if (fromPayload) return fromPayload;

    const fromTranscript = sanitizeTitle(input.transcriptSessionTitle);
    if (fromTranscript) return fromTranscript;

    const fromPersisted = sanitizeTitle(input.persistedSessionName);
    if (fromPersisted) return fromPersisted;

    const shortId = shortSessionId(input.sessionId);
    const repo = extractRepoName(input.cwd);
    if (!repo) {
      return `Session · ${shortId}`;
    }

    const branch =
      sanitizeTitle(input.transcriptGitBranch) ??
      sanitizeTitle(input.persistedGitBranch) ??
      readGitBranchFromCwd(input.cwd);

    const suffix = ` · ${shortId}`;
    const label = branch ? `${repo} (${branch})` : repo;
    const sanitizedLabel = sanitizeTitle(label) ?? repo;
    return capPreservingSuffix(sanitizedLabel, suffix, MAX_TITLE_CODE_POINTS);
  } catch {
    return `Session · ${shortSessionId(input?.sessionId)}`;
  }
}

export function formatTurnTitle(
  sessionTitle: string,
  turnNumber: number,
  maxCodePoints = MAX_TITLE_CODE_POINTS,
): string {
  try {
    const safeTurnNumber =
      Number.isFinite(turnNumber) && turnNumber >= 1 ? Math.floor(turnNumber) : 1;
    const suffix = ` · Turn ${safeTurnNumber}`;
    const base = sanitizeTitle(sessionTitle, maxCodePoints) ?? "Session";
    return capPreservingSuffix(base, suffix, maxCodePoints);
  } catch {
    return "Session · Turn 1";
  }
}
