const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");

const dir = path.join(
  process.env.LOCALAPPDATA || os.homedir(),
  "MptWebDiary"
);
const file = path.join(dir, "http-session.dpapi");

const powershell = path.join(
  process.env.SystemRoot || "C:\\Windows",
  "System32", "WindowsPowerShell", "v1.0", "powershell.exe"
);

function transform(input, decrypt) {
  const operation = decrypt ? "Unprotect" : "Protect";
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
    $result = [System.Security.Cryptography.ProtectedData]::${operation}(
      $bytes, $null,
      [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    [Console]::Write([Convert]::ToBase64String($result))
  `;

  return execFileSync(
    powershell,
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { input, encoding: "utf8", windowsHide: true, timeout: 10000 }
  ).trim();
}

function readSession() {
  let encrypted;
  try {
    encrypted = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }

  const decoded = Buffer.from(transform(encrypted, true), "base64");
  const state = JSON.parse(decoded.toString("utf8"));

  if (!Array.isArray(state?.cookies) || !state.cookies.length) return null;
  return { cookies: state.cookies, origins: [] };
}

function saveSession(state) {
  const plain = Buffer.from(
    JSON.stringify({ cookies: state.cookies, origins: [] }),
    "utf8"
  ).toString("base64");

  const encrypted = transform(plain, false);
  fs.mkdirSync(dir, { recursive: true });

  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, encrypted, "utf8");
  fs.renameSync(temp, file);
}

function clearSession() {
  fs.rmSync(file, { force: true });
}

module.exports = { readSession, saveSession, clearSession };
