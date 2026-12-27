// Secret shapes masked wherever text from a session is shown: session
// detail, titles. Kept apart so a small reader can mask without the report.

const PASSWORD = String.raw`(?:password|passwd|passphrase|passwort|kennwort|mot de passe|\bmdp|contrase\S{1,2}a|パスワード|비밀번호|패스워드|密[码碼]|口令)`
/// Told in words, only what no plain word looks like is a secret.
const NO_WORD = String.raw`(?!•)(?=[^\s"',;\u0080-\uffff]*?(?:\d|[!@#$%^&*+=~]\w))[^\s"',;\u0080-\uffff]{7,}`
/// What a secret is called. Where one follows another, as in "token password ...", the second is no secret itself.
const NAME = String.raw`(?:authorization|bearer|x-api-key|api[_-]?key|token|secret|password|passwd)`
const NEXT_NAME = String.raw`(?:${NAME}\s|[\w-]*${NAME}["']?\s*[:=]\s*["']?•)`
/// "Token counting" and "secret rotation" are topics. A real secret can be a plain word too, so only these are left.
const TOPIC = String.raw`(?:accounting|authentication|breakdown|budgeting|comparison|configuration|confirmation|consumption|counters?|counting|encryption|estimates?|estimation|expiration|generation|generator|handling|injection|management|middleware|optimization|pricing|protection|recovery|reduction|refresh|requirements?|rotation|savings|scanner|scanning|security|storage|strength|tracking|validation|verification)(?=[.:!?)]*(?:[\s"',;]|$))`

export const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{12,}/g, 'sk-••••'],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, '$1_••••'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_••••'],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, 'glpat-••••'],
  [/\b([sr]k_(?:live|test)_)[A-Za-z0-9]{10,}/g, '$1••••'],
  [/\b(aws_secret_access_key|aws_session_token)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1$2••••'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, '$1••••@'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, 'xox•-••••'],
  [/\b(npm_|hf_|do[opr]_v1_|gsk_|xai-|r8_|pplx-|shp(?:at|ca|pa|ss)_|lin_api_|ntn_|rubygems_|sbp_|whsec_|dapi(?=[0-9a-f]{32}))[A-Za-z0-9]{30,}/g, '$1••••'],
  [/\b(SG\.(?=[\w-]+\.[\w-]{16})|pypi-(?=AgE)|dckr_pat_|figd_|nvapi-|hvs\.|xapp-(?=\d)|PMAK-|ya29\.|gl(?:sa|c)_)[\w.+/=-]{25,}/g, '$1••••'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, '$1••••'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, 'AIza••••'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, 'eyJ••••'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[private key omitted]'],
  [/(authorization|bearer|x-api-key|api[_-]?key|access[_-]?token|token|secret|password|passwd)(["']?\s*[:=]\s*["']?)(?!•)[^\s"',;]{8,}/gi, '$1$2••••'],
  [new RegExp(String.raw`(${NAME})(\s+)(?!•|${TOPIC}|${NEXT_NAME})[^\s"',;]{8,}`, 'gi'), '$1$2••••'],
  [new RegExp(String.raw`(${PASSWORD}["']?\s*[:=：＝]\s*["']?)(?!•)[^\s"',;\u0080-\uffff]{8,}`, 'gi'), '$1••••'],
  [new RegExp(String.raw`((?:${PASSWORD}|(?:api|access|secret)[ _-]key)(?:["']?\s*[:=：＝]\s*["']?|(?:\s+(?:is|ist|est|es)\b|\s*[是は는은])\s*:?\s*))${NO_WORD}`, 'gi'), '$1••••'],
  [/(\b(?:sshpass|mysql|mariadb)[\w-]*\s(?:[^|;&\n]{0,200}?\s)?-p(?:\s+(?=["']|(?=\S*[a-z])(?=\S*\d)[^\s/]{6,}(?:\s|$)|\S+\s+(?:ssh|scp|sftp|rsync)\b))?)(?:'[^'\n]+'|"[^"$\n][^"\n]*"|(?![\d.]+:\d)[^\s"'`$•,;:.?!)\]<>|&]\S*)/g, '$1••••'],
  [/^([A-Z][A-Z0-9_]*(KEY|TOKEN|SECRET|PASSWORD|PASS|PWD|DSN|CREDENTIALS?)[A-Z0-9_]*\s*=\s*).+$/gm, '$1••••'],
  [/\b[A-Za-z0-9+/]{120,}={0,2}/g, '[base64 omitted]'],
]

export function redact(text: string): string {
  return SECRET_PATTERNS.reduce((acc, [re, rep]) => acc.replace(re, rep), text)
}
