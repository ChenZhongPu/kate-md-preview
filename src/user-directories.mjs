import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const WINDOWS_FOLDER_QUERY = [
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$folders = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders' -ErrorAction SilentlyContinue",
  "$downloads = $folders.'{374DE290-123F-4565-9164-39C4925E467B}'",
  "ConvertTo-Json -Compress -InputObject @(" +
    "[Environment]::GetFolderPath('DesktopDirectory'), " +
    "[Environment]::GetFolderPath('CommonDesktopDirectory'), " +
    "[Environment]::ExpandEnvironmentVariables([string]$downloads))",
].join("\n");

export function getUserDropDirectories({ platform, env, homeDir }) {
  if (platform === "win32") {
    const publicDirs = env.PUBLIC
      ? [env.PUBLIC, path.join(env.PUBLIC, "Downloads")]
      : [];
    try {
      const powershell = path.join(env.SystemRoot || "C:\\Windows", "System32",
        "WindowsPowerShell", "v1.0", "powershell.exe");
      const output = execFileSync(powershell, [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_FOLDER_QUERY,
      ], { encoding: "utf8", windowsHide: true, timeout: 2500 });
      const folders = JSON.parse(output);
      return [...folders, ...publicDirs].filter((dir) => typeof dir === "string" && path.isAbsolute(dir));
    } catch {
      return publicDirs;
    }
  }

  if (platform !== "linux") return [];
  const configDir = env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
  try {
    const config = fs.readFileSync(path.join(configDir, "user-dirs.dirs"), "utf8");
    const dirs = [];
    for (const entry of config.matchAll(/^\s*XDG_(?:DESKTOP|DOWNLOAD|PUBLICSHARE)_DIR="((?:\\.|[^"\\])*)"\s*$/gm)) {
      const dir = entry[1]
        .replace(/^\$HOME(?=\/|$)/, () => homeDir)
        .replace(/\\(["\\$])/g, "$1");
      if (path.isAbsolute(dir)) dirs.push(dir);
    }
    return dirs;
  } catch {
    return [];
  }
}
