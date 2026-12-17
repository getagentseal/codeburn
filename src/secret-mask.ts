// Secret shapes masked wherever text from a session is shown: session
// detail, titles. Kept apart so a small reader can mask without the report.

export const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{12,}/g, 'sk-••••'],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, '$1_••••'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_••••'],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, 'glpat-••••'],
  [/\b([sr]k_(?:live|test)_)[A-Za-z0-9]{10,}/g, '$1••••'],
  [/\b(aws_secret_access_key|aws_session_token)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1$2••••'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, '$1••••@'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, 'xox•-••••'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, '$1••••'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, 'AIza••••'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, 'eyJ••••'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[private key omitted]'],
  [/(authorization|bearer|x-api-key|api[_-]?key|access[_-]?token|token|secret|password|passwd)(["']?\s*[:=]\s*["']?|\s+)(?!•)[^\s"',;]{8,}/gi, '$1$2••••'],
  [/^([A-Z][A-Z0-9_]*(KEY|TOKEN|SECRET|PASSWORD|PASS|PWD|DSN|CREDENTIALS?)[A-Z0-9_]*\s*=\s*).+$/gm, '$1••••'],
  [/\b[A-Za-z0-9+/]{120,}={0,2}/g, '[base64 omitted]'],
]

export function redact(text: string): string {
  return SECRET_PATTERNS.reduce((acc, [re, rep]) => acc.replace(re, rep), text)
}
