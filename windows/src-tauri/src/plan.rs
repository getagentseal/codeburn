//! Claude subscription usage (the "Plan" insight). Mirrors the macOS SubscriptionClient:
//! read Claude Code's OAuth credentials, call the usage endpoint, adopt a token Claude Code
//! has already rotated on 401 (never spending the shared refresh token), and keep a rolling
//! snapshot file so a freshly reset window can still show last cycle's final.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

const CREDENTIALS_RELATIVE_PATH: &str = ".claude/.credentials.json";
const USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
const BETA_HEADER: &str = "oauth-2025-04-20";
const USER_AGENT: &str = "claude-code/2.1.0";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_CREDENTIAL_BYTES: u64 = 64 * 1024;
const SNAPSHOT_FILENAME: &str = "subscription-snapshots.json";
const SNAPSHOT_RETENTION: Duration = Duration::from_secs(30 * 24 * 3600);
const WINDOW_KEYS: [(&str, &str); 4] = [
    ("five_hour", "5-hour window"),
    ("seven_day", "7-day total"),
    ("seven_day_opus", "7-day Opus"),
    ("seven_day_sonnet", "7-day Sonnet"),
];

#[derive(Debug, Clone, Serialize)]
pub struct PlanWindow {
    pub key: String,
    pub label: String,
    /// 0..100
    pub percent: f64,
    /// RFC 3339 timestamp of the next reset, when the API supplied one.
    pub resets_at: Option<String>,
    /// Final percent reached in the immediately prior cycle, from the snapshot store.
    pub previous_final: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum PlanUsage {
    Ok {
        tier: String,
        raw_tier: Option<String>,
        windows: Vec<PlanWindow>,
        fetched_at: String,
    },
    NoCredentials,
    Failed {
        message: String,
    },
}

pub struct PlanClient {
    snapshot_lock: Mutex<()>,
}

impl PlanClient {
    pub fn new() -> Self {
        PlanClient {
            snapshot_lock: Mutex::new(()),
        }
    }

    pub async fn fetch(&self) -> Result<PlanUsage> {
        let creds = match load_credentials() {
            Ok(Some(c)) => c,
            Ok(None) => return Ok(PlanUsage::NoCredentials),
            Err(err) => {
                return Ok(PlanUsage::Failed {
                    message: err.to_string(),
                })
            }
        };

        let response = match fetch_usage(&creds.access_token).await {
            Ok(r) => r,
            // Parity with mac/Sources/CodeBurnMenubar/Data/ClaudeCredentialStore.swift
            // (`refreshAfter401`): Claude's refresh token is single-use and rotates, so
            // spending it here would invalidate the token Claude Code itself is holding and
            // break the user's `claude` login. Instead re-read Claude's own store for a
            // token it has already rotated; if there is nothing fresher yet, report a
            // transient failure and let the next refresh pick it up.
            Err(FetchError::Unauthorized) => {
                let rotated = load_credentials()
                    .ok()
                    .flatten()
                    .map(|c| c.access_token)
                    .filter(|t| *t != creds.access_token);
                let Some(token) = rotated else {
                    return Ok(PlanUsage::Failed {
                        message: "Claude is refreshing its session. This clears itself once Claude Code renews the token; run `claude login` if it persists.".into(),
                    });
                };
                match fetch_usage(&token).await {
                    Ok(r) => r,
                    Err(err) => {
                        return Ok(PlanUsage::Failed {
                            message: err.to_string(),
                        })
                    }
                }
            }
            Err(err) => {
                return Ok(PlanUsage::Failed {
                    message: err.to_string(),
                })
            }
        };

        let now = SystemTime::now();
        let mut windows = Vec::new();
        for (key, label) in WINDOW_KEYS {
            let Some(window) = response.window(key) else { continue };
            let Some(percent) = window.utilization else { continue };
            let resets_at = window.resets_at.clone().filter(|s| !s.is_empty());
            let previous_final = {
                let _guard = self.snapshot_lock.lock().await;
                if let Some(reset) = resets_at.as_deref() {
                    record_snapshot(key, percent, reset, now);
                    previous_window_final(key, reset)
                } else {
                    None
                }
            };
            windows.push(PlanWindow {
                key: key.to_string(),
                label: label.to_string(),
                percent: percent.clamp(0.0, 100.0),
                resets_at,
                previous_final,
            });
        }

        Ok(PlanUsage::Ok {
            tier: tier_display(creds.subscription_type.as_deref(), creds.rate_limit_tier.as_deref()),
            raw_tier: creds.rate_limit_tier,
            windows,
            fetched_at: to_rfc3339(now),
        })
    }
}

// ---- credentials -----------------------------------------------------------------------

struct StoredCredentials {
    access_token: String,
    expires_at: Option<f64>,
    rate_limit_tier: Option<String>,
    subscription_type: Option<String>,
}

#[derive(Deserialize)]
struct CredentialsRoot {
    #[serde(rename = "claudeAiOauth")]
    claude_ai_oauth: Option<OAuthBlock>,
}

#[derive(Deserialize)]
struct OAuthBlock {
    #[serde(rename = "accessToken")]
    access_token: Option<String>,
    #[serde(rename = "expiresAt")]
    expires_at: Option<serde_json::Value>,
    #[serde(rename = "rateLimitTier")]
    rate_limit_tier: Option<String>,
    #[serde(rename = "subscriptionType")]
    subscription_type: Option<String>,
}

fn credentials_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(CREDENTIALS_RELATIVE_PATH))
}

/// The Windows-home credential, or one from a running WSL distro when Claude Code lives
/// there (#1061): whichever expires last, since that is the one most recently renewed.
fn load_credentials() -> Result<Option<StoredCredentials>> {
    let native = match credentials_path() {
        Some(path) => read_credentials(&path),
        None => Ok(None),
    };
    freshest(native, wsl_credentials())
}

/// A malformed Windows file only surfaces as an error when nothing else is usable.
fn freshest(
    native: Result<Option<StoredCredentials>>,
    wsl: Vec<StoredCredentials>,
) -> Result<Option<StoredCredentials>> {
    let (native, error) = match native {
        Ok(found) => (found, None),
        Err(err) => (None, Some(err)),
    };
    let best = native.into_iter().chain(wsl).reduce(|best, next| {
        if next.expires_at.unwrap_or(f64::MIN) > best.expires_at.unwrap_or(f64::MIN) {
            next
        } else {
            best
        }
    });
    match (best, error) {
        (None, Some(err)) => Err(err),
        (best, _) => Ok(best),
    }
}

/// Ok(None) when the file does not exist (user never logged in); Err for malformed data.
fn read_credentials(path: &Path) -> Result<Option<StoredCredentials>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(_) => return Ok(None),
    };
    if meta.file_type().is_symlink() {
        bail!("credentials file is a symlink; refusing to read it");
    }
    if meta.len() > MAX_CREDENTIAL_BYTES {
        bail!("credentials file is unexpectedly large");
    }
    let bytes = fs::read(path).with_context(|| "failed to read Claude credentials")?;
    let root: CredentialsRoot =
        serde_json::from_slice(&bytes).with_context(|| "Claude credentials are malformed")?;
    let Some(oauth) = root.claude_ai_oauth else {
        return Ok(None);
    };
    let token = oauth.access_token.unwrap_or_default().trim().to_string();
    if token.is_empty() {
        return Ok(None);
    }
    Ok(Some(StoredCredentials {
        access_token: token,
        expires_at: oauth.expires_at.as_ref().and_then(serde_json::Value::as_f64),
        rate_limit_tier: oauth.rate_limit_tier,
        subscription_type: oauth.subscription_type,
    }))
}

// ---- WSL (#1061) ------------------------------------------------------------------------
// Mirrors src/wsl.ts: running distros only (touching a stopped distro's share boots it),
// `CODEBURN_WSL=off|all` honoured, read-only.

#[cfg(windows)]
const WSL_SCAN_TIMEOUT: Duration = Duration::from_secs(5);

/// The scan runs on its own thread so a wedged wsl.exe or 9P share can never stall the
/// Plan poll; a scan still stuck from an earlier poll suppresses new ones until it ends.
#[cfg(windows)]
fn wsl_credentials() -> Vec<StoredCredentials> {
    use std::sync::atomic::{AtomicBool, Ordering};
    static IN_FLIGHT: AtomicBool = AtomicBool::new(false);
    let mode = std::env::var("CODEBURN_WSL").unwrap_or_default().trim().to_lowercase();
    if mode == "off" || IN_FLIGHT.swap(true, Ordering::AcqRel) {
        return Vec::new();
    }
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(scan_wsl_credentials(mode == "all"));
        IN_FLIGHT.store(false, Ordering::Release);
    });
    rx.recv_timeout(WSL_SCAN_TIMEOUT).unwrap_or_default()
}

#[cfg(not(windows))]
fn wsl_credentials() -> Vec<StoredCredentials> {
    Vec::new()
}

#[cfg(windows)]
fn scan_wsl_credentials(all: bool) -> Vec<StoredCredentials> {
    let mut cmd = crate::cli::system_command("wsl.exe");
    cmd.args(["--list", "--quiet"]);
    if !all {
        cmd.arg("--running");
    }
    cmd.stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    let Ok(out) = cmd.output() else { return Vec::new() };
    if !out.status.success() {
        return Vec::new();
    }
    let mut found = Vec::new();
    for distro in parse_wsl_distros(&out.stdout) {
        // `\\wsl$\` first: `wsl.localhost` is missing on older builds, where it stalls in DNS.
        for prefix in [r"\\wsl$\", r"\\wsl.localhost\"] {
            let homes = wsl_homes(&PathBuf::from(format!("{prefix}{distro}")));
            if homes.is_empty() {
                continue;
            }
            for home in homes {
                if let Ok(Some(creds)) = read_credentials(&home.join(CREDENTIALS_RELATIVE_PATH)) {
                    found.push(creds);
                }
            }
            break;
        }
    }
    found
}

#[cfg(windows)]
fn wsl_homes(base: &Path) -> Vec<PathBuf> {
    let mut homes: Vec<PathBuf> = fs::read_dir(base.join("home"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.path())
        .collect();
    let root = base.join("root");
    if root.is_dir() {
        homes.push(root);
    }
    homes
}

/// `wsl.exe --list --quiet` writes UTF-16LE (BOM optional) with CRLF; with nothing
/// installed it prints prose instead, which the single-token name rule filters out.
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_wsl_distros(raw: &[u8]) -> Vec<String> {
    let text = if raw.contains(&0) {
        let units: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(raw).into_owned()
    };
    text.lines()
        .map(|line| line.replace(['\0', '\u{feff}'], "").trim().to_string())
        .filter(|name| {
            !name.is_empty()
                && !name.ends_with('.')
                && !name.chars().any(|c| c.is_whitespace() || "\\/:*?\"<>|".contains(c))
                && !["docker-desktop", "podman-machine", "rancher-desktop"]
                    .iter()
                    .any(|utility| name.starts_with(utility))
        })
        .collect()
}

fn tier_display(subscription_type: Option<&str>, rate_limit_tier: Option<&str>) -> String {
    let subscription_type = subscription_type.map(|s| s.to_lowercase()).unwrap_or_default();
    let tier = rate_limit_tier.map(|r| r.to_lowercase()).unwrap_or_default();
    let multiplier = tier.find("max").and_then(|i| {
        let rest = tier[i + 3..].trim_start_matches(['_', '-']);
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        (!digits.is_empty() && rest[digits.len()..].starts_with('x')).then_some(digits)
    });
    let has_max = tier.contains("max");
    if subscription_type == "team" || (subscription_type.is_empty() && tier.contains("team")) {
        return if has_max { "Team Premium".into() } else { "Team".into() };
    }
    if subscription_type == "enterprise" || (subscription_type.is_empty() && tier.contains("enterprise")) {
        return if has_max { "Enterprise Premium".into() } else { "Enterprise".into() };
    }
    if tier.contains("ultra") || multiplier.as_deref() == Some("20") {
        return "Ultra".into();
    }
    if let Some(n) = multiplier {
        return format!("Max {n}x");
    }
    if subscription_type == "max" || has_max {
        return "Max".into();
    }
    if subscription_type == "pro" || tier.contains("pro") {
        return "Pro".into();
    }
    let readable = tier.strip_prefix("default_claude_").unwrap_or(&tier).replace('_', " ");
    let mut chars = readable.chars();
    match chars.next() {
        Some(c) => c.to_uppercase().chain(chars).collect(),
        None => "Subscription".into(),
    }
}

// ---- HTTP ------------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct UsageResponse {
    five_hour: Option<Window>,
    seven_day: Option<Window>,
    seven_day_opus: Option<Window>,
    seven_day_sonnet: Option<Window>,
}

impl UsageResponse {
    fn window(&self, key: &str) -> Option<&Window> {
        match key {
            "five_hour" => self.five_hour.as_ref(),
            "seven_day" => self.seven_day.as_ref(),
            "seven_day_opus" => self.seven_day_opus.as_ref(),
            "seven_day_sonnet" => self.seven_day_sonnet.as_ref(),
            _ => None,
        }
    }
}

#[derive(Debug, Deserialize)]
struct Window {
    utilization: Option<f64>,
    resets_at: Option<String>,
}

#[derive(Debug, thiserror::Error)]
enum FetchError {
    #[error("Claude session is no longer authorized")]
    Unauthorized,
    #[error("Usage fetch failed ({0}){1}")]
    Http(u16, String),
    #[error("{0}")]
    Other(String),
}

fn client() -> Result<reqwest::Client, FetchError> {
    reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .https_only(true)
        .build()
        .map_err(|e| FetchError::Other(e.to_string()))
}

async fn fetch_usage(token: &str) -> Result<UsageResponse, FetchError> {
    let response = client()?
        .get(USAGE_URL)
        .bearer_auth(token)
        .header("Accept", "application/json")
        .header("anthropic-beta", BETA_HEADER)
        .header("User-Agent", USER_AGENT)
        .send()
        .await
        .map_err(|e| FetchError::Other(e.to_string()))?;
    let status = response.status();
    if status.as_u16() == 401 {
        return Err(FetchError::Unauthorized);
    }
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let detail = if body.is_empty() { String::new() } else { format!(": {}", truncate(&body, 200)) };
        return Err(FetchError::Http(status.as_u16(), detail));
    }
    response
        .json::<UsageResponse>()
        .await
        .map_err(|e| FetchError::Other(format!("Decode failed: {e}")))
}

fn truncate(text: &str, max: usize) -> String {
    let mut out: String = text.chars().take(max).collect();
    if text.chars().count() > max {
        out.push_str("...");
    }
    out
}

// ---- snapshots -------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Snapshot {
    #[serde(rename = "windowKey")]
    window_key: String,
    percent: f64,
    #[serde(rename = "resetsAt")]
    resets_at: String,
    #[serde(rename = "capturedAt")]
    captured_at: String,
    #[serde(rename = "effectiveTokens")]
    effective_tokens: Option<f64>,
}

/// None when there is no cache dir and no home dir: writing the snapshot store into the
/// process's current directory would scatter a file wherever the tray happened to be
/// launched from, so we simply skip snapshots instead.
fn snapshots_path() -> Option<PathBuf> {
    std::env::var_os("CODEBURN_CACHE_DIR")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|h| h.join(".cache").join("codeburn")))
        .map(|dir| dir.join(SNAPSHOT_FILENAME))
}

fn load_snapshots() -> Vec<Snapshot> {
    snapshots_path()
        .and_then(|p| fs::read(p).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// Mirrors `mac/Sources/CodeBurnMenubar/Security/SafeFile.swift`: write to a temp file with
/// owner-only permissions and rename over the target, and refuse a target that has been
/// replaced by a symlink pointing somewhere else.
fn save_snapshots(all: &[Snapshot]) {
    let Some(path) = snapshots_path() else { return };
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() {
            return;
        }
    }
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let Ok(bytes) = serde_json::to_vec_pretty(all) else { return };
    let tmp = path.with_extension("tmp");
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let Ok(mut file) = options.open(&tmp) else { return };
    use std::io::Write;
    if file.write_all(&bytes).is_ok() && file.flush().is_ok() {
        drop(file);
        let _ = fs::rename(&tmp, &path);
    } else {
        drop(file);
        let _ = fs::remove_file(&tmp);
    }
}

fn record_snapshot(window_key: &str, percent: f64, resets_at: &str, now: SystemTime) {
    let mut all = load_snapshots();
    let reset = parse_rfc3339(resets_at);
    match all.iter_mut().find(|s| {
        s.window_key == window_key
            && match (parse_rfc3339(&s.resets_at), reset) {
                (Some(stored), Some(reset)) => same_cycle(stored, reset),
                _ => s.resets_at == resets_at,
            }
    }) {
        Some(existing) => {
            if percent > existing.percent {
                existing.percent = percent;
                existing.captured_at = to_rfc3339(now);
            }
        }
        None => all.push(Snapshot {
            window_key: window_key.to_string(),
            percent,
            resets_at: resets_at.to_string(),
            captured_at: to_rfc3339(now),
            effective_tokens: None,
        }),
    }
    let cutoff = now.checked_sub(SNAPSHOT_RETENTION).unwrap_or(UNIX_EPOCH);
    all.retain(|s| parse_rfc3339(&s.captured_at).map(|t| t >= cutoff).unwrap_or(true));
    save_snapshots(&all);
}

fn previous_window_final(window_key: &str, current_resets_at: &str) -> Option<f64> {
    let current = parse_rfc3339(current_resets_at)?;
    let all = load_snapshots();
    let priors: Vec<(SystemTime, f64)> = all
        .iter()
        .filter(|s| s.window_key == window_key)
        .filter_map(|s| parse_rfc3339(&s.resets_at).map(|t| (t, s.percent)))
        .filter(|(t, _)| *t < current && !same_cycle(*t, current))
        .collect();
    let latest = priors.iter().map(|(t, _)| *t).max()?;
    priors
        .iter()
        .filter(|(t, _)| same_cycle(*t, latest))
        .map(|(_, p)| *p)
        .fold(None, |acc: Option<f64>, p| Some(acc.map_or(p, |a| a.max(p))))
}

/// Claude's `resets_at` carries microseconds that change from one response to the next
/// (`…T06:59:59.599658+00:00`, then `…T06:59:59.457220+00:00`), sometimes across a whole
/// second, so two readings of one cycle rarely match as text or to the second. Resets this
/// close together are one cycle.
fn same_cycle(a: SystemTime, b: SystemTime) -> bool {
    let gap = match a.duration_since(b) {
        Ok(gap) => gap,
        Err(err) => err.duration(),
    };
    gap.as_secs_f64() <= crate::quota_pace::SAME_CYCLE_TOLERANCE_SECS
}

// ---- time helpers (RFC 3339 without pulling in chrono) --------------------------------

fn to_rfc3339(t: SystemTime) -> String {
    let secs = t.duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) as i64;
    let (y, m, d, hh, mm, ss) = civil_from_unix(secs);
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

/// Accepts `2026-08-18T10:00:00Z`, with optional fractional seconds and `+hh:mm` offsets.
fn parse_rfc3339(text: &str) -> Option<SystemTime> {
    let bytes = text.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let num = |a: usize, b: usize| text.get(a..b)?.parse::<i64>().ok();
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (h, mi, s) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    let mut rest = &text[19..];
    if rest.starts_with('.') {
        let end = rest[1..]
            .find(|c: char| !c.is_ascii_digit())
            .map(|i| i + 1)
            .unwrap_or(rest.len());
        rest = &rest[end..];
    }
    let offset_secs = match rest {
        "" | "Z" | "z" => 0,
        _ => {
            let sign = if rest.starts_with('-') { -1 } else { 1 };
            let oh = rest.get(1..3)?.parse::<i64>().ok()?;
            let om = rest.get(4..6)?.parse::<i64>().ok()?;
            sign * (oh * 3600 + om * 60)
        }
    };
    let unix = unix_from_civil(y, mo, d) + h * 3600 + mi * 60 + s - offset_secs;
    if unix < 0 {
        return None;
    }
    Some(UNIX_EPOCH + Duration::from_secs(unix as u64))
}

fn unix_from_civil(y: i64, m: i64, d: i64) -> i64 {
    // Howard Hinnant's days_from_civil.
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    (era * 146_097 + doe - 719_468) * 86_400
}

fn civil_from_unix(secs: i64) -> (i64, i64, i64, i64, i64, i64) {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d, rem / 3600, (rem % 3600) / 60, rem % 60)
}

#[cfg(test)]
mod tests {
    use super::{
        freshest, load_snapshots, parse_wsl_distros, previous_window_final, read_credentials,
        record_snapshot, tier_display, StoredCredentials,
    };
    use std::time::SystemTime;

    fn creds(token: &str, expires_at: Option<f64>) -> StoredCredentials {
        StoredCredentials {
            access_token: token.into(),
            expires_at,
            rate_limit_tier: None,
            subscription_type: None,
        }
    }

    fn token(result: anyhow::Result<Option<StoredCredentials>>) -> Option<String> {
        result.unwrap().map(|c| c.access_token)
    }

    #[test]
    fn freshest_credential_wins_across_windows_and_wsl() {
        assert_eq!(token(freshest(Ok(Some(creds("win", Some(1.0)))), vec![])), Some("win".into()));
        assert_eq!(token(freshest(Ok(None), vec![creds("wsl", Some(1.0))])), Some("wsl".into()));
        let both = |win: f64| freshest(Ok(Some(creds("win", Some(win)))), vec![creds("wsl", Some(2.0))]);
        assert_eq!(token(both(1.0)), Some("wsl".into()));
        assert_eq!(token(both(3.0)), Some("win".into()));
        assert_eq!(token(freshest(Ok(None), vec![])), None);
    }

    #[test]
    fn malformed_windows_file_errors_only_without_a_wsl_fallback() {
        let broken = || Err(anyhow::anyhow!("Claude credentials are malformed"));
        assert!(freshest(broken(), vec![]).is_err());
        assert_eq!(token(freshest(broken(), vec![creds("wsl", None)])), Some("wsl".into()));
    }

    #[test]
    fn reads_expires_at_and_rejects_malformed_json() {
        let dir = std::env::temp_dir().join(format!("codeburn-plan-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let good = dir.join("good.json");
        std::fs::write(&good, r#"{"claudeAiOauth":{"accessToken":"t","expiresAt":1760000000000}}"#).unwrap();
        let bad = dir.join("bad.json");
        std::fs::write(&bad, "{not json").unwrap();
        let read = read_credentials(&good).unwrap().unwrap();
        assert_eq!(read.expires_at, Some(1_760_000_000_000.0));
        assert!(read_credentials(&bad).is_err());
        assert!(read_credentials(&dir.join("missing.json")).unwrap().is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn snapshots_treat_a_jittering_reset_as_one_cycle() {
        // Nothing else in this crate reads the variable, so setting it here races no test.
        let previous = std::env::var_os("CODEBURN_CACHE_DIR");
        let dir = std::env::temp_dir().join(format!("codeburn-plan-snapshots-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::env::set_var("CODEBURN_CACHE_DIR", &dir);
        let now = SystemTime::now();

        // Last week's cycle, read twice: the API repeats the reset with new microseconds.
        record_snapshot("seven_day", 40.0, "2026-07-03T06:59:59.599658+00:00", now);
        record_snapshot("seven_day", 88.0, "2026-07-03T06:59:59.457220+00:00", now);
        // This week's cycle, read three times, its microseconds crossing a whole second.
        record_snapshot("seven_day", 2.0, "2026-07-10T06:59:59.912345+00:00", now);
        record_snapshot("seven_day", 3.0, "2026-07-10T07:00:00.104512+00:00", now);
        let current = "2026-07-10T07:00:00.231877+00:00";
        record_snapshot("seven_day", 4.0, current, now);
        // Two five-hour cycles back to back stay apart.
        record_snapshot("five_hour", 70.0, "2026-07-10T02:00:00.5+00:00", now);
        let five_hour_current = "2026-07-10T07:00:00.5+00:00";
        record_snapshot("five_hour", 1.0, five_hour_current, now);

        let weekly: Vec<f64> = load_snapshots()
            .iter()
            .filter(|s| s.window_key == "seven_day")
            .map(|s| s.percent)
            .collect();
        let weekly_prior = previous_window_final("seven_day", current);
        let five_hour_prior = previous_window_final("five_hour", five_hour_current);
        match previous {
            Some(value) => std::env::set_var("CODEBURN_CACHE_DIR", value),
            None => std::env::remove_var("CODEBURN_CACHE_DIR"),
        }
        let _ = std::fs::remove_dir_all(&dir);

        // One entry per cycle, holding the highest reading of that cycle.
        assert_eq!(weekly, vec![88.0, 4.0]);
        // The prior cycle is last week, not an earlier reading of this week.
        assert_eq!(weekly_prior, Some(88.0));
        assert_eq!(five_hour_prior, Some(70.0));
    }

    #[test]
    fn parses_wsl_list_output() {
        let utf16: Vec<u8> = "\u{feff}Ubuntu\r\ndocker-desktop\r\nDebian\r\n"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        assert_eq!(parse_wsl_distros(&utf16), vec!["Ubuntu", "Debian"]);
        let prose = b"Windows Subsystem for Linux has no installed distributions.\r\n";
        assert!(parse_wsl_distros(prose).is_empty());
    }

    #[test]
    fn tier_display_prefers_subscription_type() {
        let cases: [(Option<&str>, Option<&str>, &str); 14] = [
            (Some("max"), Some("default_claude_max_20x"), "Ultra"),
            (Some("team"), Some("default_claude_max_5x"), "Team Premium"),
            (Some("team"), None, "Team"),
            (Some("enterprise"), Some("default_claude_max_5x"), "Enterprise Premium"),
            (Some("pro"), Some("default_claude_pro"), "Pro"),
            (None, Some("max_5x"), "Max 5x"),
            (None, Some("max_20x"), "Ultra"),
            (None, Some("team"), "Team"),
            (None, Some("default_claude_max_10x"), "Max 10x"),
            (None, Some("default_claude_ultra"), "Ultra"),
            (None, Some("default_claude_foo_bar"), "Foo bar"),
            (Some("max"), Some(""), "Max"),
            (None, Some("default_claude_max"), "Max"),
            (None, None, "Subscription"),
        ];
        for (subscription_type, rate_limit_tier, expected) in cases {
            assert_eq!(tier_display(subscription_type, rate_limit_tier), expected);
        }
    }
}
