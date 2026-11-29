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

export function canonicalizeDir(dirPath) {
  const abs = path.resolve(dirPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function createTrustStore({ filePath = getTrustFilePath(), persist = true } = {}) {
  const trustedDirs = new Set();

  function load() {
    trustedDirs.clear();
    if (!persist || !filePath || !fs.existsSync(filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (Array.isArray(raw?.trustedDirs)) {
        for (const entry of raw.trustedDirs) {
          if (typeof entry === "string" && entry.trim()) {
            trustedDirs.add(canonicalizeDir(entry));
          }
        }
      }
    } catch {
      // Ignore corrupt trust store and default to untrusted
    }
  }

  function save() {
    if (!persist || !filePath) return;
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload = JSON.stringify(
      { version: 1, trustedDirs: Array.from(trustedDirs).sort() },
      null,
      2
    );
    fs.writeFileSync(filePath, `${payload}\n`, { mode: 0o600 });
  }

  load();

  return {
    filePath,
    isTrusted(dirPath) {
      return trustedDirs.has(canonicalizeDir(dirPath));
    },
    setTrusted(dirPath, trusted) {
      const canonical = canonicalizeDir(dirPath);
      if (trusted) {
        trustedDirs.add(canonical);
      } else {
        trustedDirs.delete(canonical);
      }
      save();
      return trustedDirs.has(canonical);
    },
    list() {
      return Array.from(trustedDirs).sort();
    },
  };
}
