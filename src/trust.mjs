import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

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
  const trustedPaths = new Set();

  function load() {
    trustedPaths.clear();
    if (!persist || !filePath || !fs.existsSync(filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const entries = Array.isArray(raw?.trustedPaths)
        ? raw.trustedPaths
        : Array.isArray(raw?.trustedDirs)
          ? raw.trustedDirs
          : [];
      for (const entry of entries) {
        if (typeof entry === "string" && entry.trim()) {
          trustedPaths.add(canonicalizePath(entry));
        }
      }
    } catch {
      // Ignore corrupt trust store and default to untrusted
    }
  }

  function save() {
    if (!persist || !filePath) return;
    const payload = JSON.stringify(
      { version: 1, trustedPaths: Array.from(trustedPaths).sort() },
      null,
      2
    );
    writeFileAtomic0600(filePath, `${payload}\n`);
  }

  load();

  return {
    filePath,
    isTrusted(targetPath) {
      return trustedPaths.has(canonicalizePath(targetPath));
    },
    setTrusted(targetPath, trusted) {
      const canonical = canonicalizePath(targetPath);
      if (trusted) {
        trustedPaths.add(canonical);
      } else {
        trustedPaths.delete(canonical);
      }
      save();
      return trustedPaths.has(canonical);
    },
    list() {
      return Array.from(trustedPaths).sort();
    },
  };
}
