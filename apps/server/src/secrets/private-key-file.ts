import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Run } from "./node-key.js";

/** Restrict the containing directory before writing any plaintext key bytes. */
export async function createPrivateKeyFile(
  file: string,
  key: Buffer,
  platform: NodeJS.Platform,
  run: Run,
): Promise<void> {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform === "win32") {
    // Use .NET directly: a PowerShell 7 parent can leave PSModulePath pointing at modules
    // that Windows PowerShell 5.1 cannot load (including Get-Acl and Set-Acl).
    const script = `$ErrorActionPreference = 'Stop'
try {
$dir = '${dir.replaceAll("'", "''")}'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [System.IO.Directory]::GetAccessControl($dir)
$acl.SetAccessRuleProtection($true, $false)
foreach ($existing in @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) { $acl.RemoveAccessRuleAll($existing) }
$acl.SetOwner($user)
$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($user, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit', [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)
$acl.AddAccessRule($rule)
[System.IO.Directory]::SetAccessControl($dir, $acl)
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}`;
    const result = await run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ]);
    if (result.code !== 0)
      throw new Error(
        `Could not restrict the key directory ${dir} to this user. ${result.stderr?.trim() ?? ""}`,
      );
  }
  // Exclusive creation never replaces an existing key, even during concurrent starts.
  try {
    writeFileSync(file, `${key.toString("base64")}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}
