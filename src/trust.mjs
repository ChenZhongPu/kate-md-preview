import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isPreviewSecurityLevel, PREVIEW_SECURITY } from "./preview-security.mjs";

const LEGACY_RECORD_NAME = /^[0-9a-f]{64}\.json$/;

export function getTrustFilePath({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "kate-md-preview", "trusted.json");
  }
  if (platform === "win32") {
    return path.join(
      env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"),
      "kate-md-preview",
      "trusted.json"
    );
  }
  const configRoot = env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
  return path.join(configRoot, "kate-md-preview", "trusted.json");
}

export function canonicalizePath(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export const canonicalizeDir = canonicalizePath;

export function getPathIdentity(canonicalPath) {
  try {
    if (fs.realpathSync(canonicalPath) !== canonicalPath) return null;
    const stat = fs.lstatSync(canonicalPath, { bigint: true });
    if (!stat.isDirectory() && !stat.isFile()) return null;
    // Creation time distinguishes reused inode numbers where the filesystem provides it.
    return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  } catch {
    return null;
  }
}

export function writeFileAtomic0600(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, { mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // ignore chmod failures on non-POSIX filesystems
      }
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function createTrustStore({ filePath = getTrustFilePath(), persist = true } = {}) {
  // Legacy path-only grants require fresh approval. Independent records let
  // writers grant or revoke one path without reading and rewriting other grants.
  const storeDir = persist && filePath ? `${filePath}.d` : null;
  const memory = new Map();

  function recordHash(value) {
    return crypto.createHash("sha256").update(value).digest("hex");
  }

  function recordName(identity) {
    return `id-${recordHash(identity)}.json`;
  }

  function readRecord(name) {
    try {
      return JSON.parse(fs.readFileSync(path.join(storeDir, name), "utf8"));
    } catch (err) {
      return err.code === "ENOENT" ? undefined : null;
    }
  }

  function recordNames() {
    try {
      return fs.readdirSync(storeDir);
    } catch {
      return [];
    }
  }

  function* legacyRecords(identity) {
    for (const name of recordNames()) {
      if (!LEGACY_RECORD_NAME.test(name)) continue;
      const record = readRecord(name);
      if (record?.identity === identity && typeof record.path === "string" &&
          name === `${recordHash(record.path)}.json`) {
        yield record;
      }
    }
  }

  function recordLevel(record) {
    if (!record) return PREVIEW_SECURITY.DEFAULT;
    // Identity-bound grants from before the security menu allowed HTTPS only.
    if (record.level === undefined) return PREVIEW_SECURITY.HTTPS;
    return isPreviewSecurityLevel(record.level) ? record.level : PREVIEW_SECURITY.DEFAULT;
  }

  function getSecurityLevel(targetPath, expectedIdentity) {
    const canonical = expectedIdentity === undefined ? canonicalizePath(targetPath) : targetPath;
    const identity = getPathIdentity(canonical);
    if (!identity || (expectedIdentity !== undefined && identity !== expectedIdentity)) {
      return PREVIEW_SECURITY.DEFAULT;
    }
    const record = storeDir ? readRecord(recordName(identity)) : memory.get(identity);
    if (record !== undefined || !storeDir) {
      return record?.identity === identity && typeof record.path === "string" &&
        getPathIdentity(record.path) === identity
        ? recordLevel(record)
        : PREVIEW_SECURITY.DEFAULT;
    }

    let level;
    for (const legacy of legacyRecords(identity)) {
      if (getPathIdentity(legacy.path) !== identity) continue;
      const savedLevel = recordLevel(legacy);
      // Aliases may have had different grants. Use their most restrictive level.
      if (savedLevel === PREVIEW_SECURITY.DEFAULT) return savedLevel;
      if (level === undefined || savedLevel === PREVIEW_SECURITY.HTTPS) level = savedLevel;
    }
    return level ?? PREVIEW_SECURITY.DEFAULT;
  }

  function setSecurityLevel(targetPath, level, expectedIdentity) {
    if (!isPreviewSecurityLevel(level)) throw new Error("Invalid preview security level.");
    const trusted = level !== PREVIEW_SECURITY.DEFAULT;
    const canonical = expectedIdentity === undefined ? canonicalizePath(targetPath) : targetPath;
    const identity = getPathIdentity(canonical);
    if ((trusted && !identity) || (expectedIdentity !== undefined && identity !== expectedIdentity)) {
      throw new Error("Trust target changed or is unavailable. Reopen the preview to change security settings.");
    }
    if (!identity) return level;

    const record = { path: canonical, identity, level };
    if (!storeDir) {
      if (trusted) memory.set(identity, record);
      else memory.delete(identity);
      return level;
    }

    const recordPath = path.join(storeDir, recordName(identity));
    // A default record takes precedence over old path grants, including ones
    // temporarily unreadable during revocation.
    if (trusted || recordNames().some((name) => LEGACY_RECORD_NAME.test(name))) {
      writeFileAtomic0600(recordPath, `${JSON.stringify(record)}\n`);
    } else {
      try {
        fs.unlinkSync(recordPath);
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }
    }
    return level;
  }

  return {
    filePath,
    getSecurityLevel,
    setSecurityLevel,
    isTrusted(targetPath, expectedIdentity) {
      return getSecurityLevel(targetPath, expectedIdentity) !== PREVIEW_SECURITY.DEFAULT;
    },
    setTrusted(targetPath, trusted, expectedIdentity) {
      const level = trusted ? PREVIEW_SECURITY.HTTPS : PREVIEW_SECURITY.DEFAULT;
      return setSecurityLevel(targetPath, level, expectedIdentity) !== PREVIEW_SECURITY.DEFAULT;
    },
    list() {
      const records = storeDir
        ? recordNames().filter((name) => /^(?:id-)?[0-9a-f]{64}\.json$/.test(name)).map(readRecord)
        : memory.values();
      const paths = new Map();
      for (const record of records) {
        if (typeof record?.path !== "string" || typeof record.identity !== "string" ||
            paths.has(record.identity)) continue;
        if (getSecurityLevel(record.path, record.identity) !== PREVIEW_SECURITY.DEFAULT) {
          paths.set(record.identity, record.path);
        }
      }
      return [...paths.values()].sort();
    },
  };
}
