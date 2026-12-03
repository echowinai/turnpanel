/** Things that must not travel in a package someone else installs. Findings never include the matched text. */
export interface PrivacyIssue {
  path: string;
  severity: "error" | "warning";
  message: string;
}

const CREDENTIALS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
];

export function inspectForPrivacy(files: readonly { path: string; data: Uint8Array }[]): PrivacyIssue[] {
  const issues: PrivacyIssue[] = [];
  for (const file of files) {
    const text = Buffer.from(file.data).toString("utf8");
    if (
      /(?:^|\/)(?:\.env(?:\.(?!example$|sample$)[^/]+)?|credentials\.json|id_rsa|id_ed25519)$/i.test(
        file.path,
      )
    ) {
      issues.push({
        path: file.path,
        severity: "error",
        message: "This file name holds credentials. Leave it out.",
      });
    } else if (CREDENTIALS.some((p) => p.test(text))) {
      issues.push({
        path: file.path,
        severity: "error",
        message: "This file holds what looks like a key or token. Remove it before sharing.",
      });
    }
    if (/(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\s/\\]+/.test(text)) {
      issues.push({
        path: file.path,
        severity: "warning",
        message: "This file names a folder on one computer. Replace it with something any space has.",
      });
    }
  }
  return issues;
}
