use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_FILENAME_BYTES: usize = 200;
const MAX_COMPLETED_HISTORY: usize = 200;

const COMPOUND_EXTS: &[&str] = &[
  "tar.gz",
  "tar.bz2",
  "tar.xz",
  "tar.zst",
  "parquet.gz",
  "jsonl.gz",
  "ndjson.gz",
  "csv.gz",
  "tsv.gz",
  "json.gz",
  "sql.gz",
];

const WINDOWS_RESERVED_STEMS: &[&str] = &[
  "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
  "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Clone)]
pub struct TrackedDownload {
  pub target: PathBuf,
  pub existed_before: bool,
}

#[derive(Debug, Clone)]
pub struct FinishedDownload {
  pub file_name: String,
  pub saved_path: Option<PathBuf>,
  pub ok: bool,
}

#[derive(Default)]
pub struct DownloadTracker {
  pending_by_url: HashMap<String, VecDeque<TrackedDownload>>,
  unattributed_by_url: HashMap<String, usize>,
  reserved_lower: HashSet<String>,
  completed_paths: VecDeque<PathBuf>,
}

fn is_bidi_or_unsafe_char(c: char) -> bool {
  c.is_control()
    || matches!(
      c,
      '\u{202A}'..='\u{202E}'
        | '\u{2066}'..='\u{2069}'
        | '\u{200E}'
        | '\u{200F}'
        | '\u{061C}'
        | '<'
        | '>'
        | ':'
        | '"'
        | '/'
        | '\\'
        | '|'
        | '?'
        | '*'
    )
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
  if s.len() <= max_bytes {
    return s;
  }
  let mut idx = max_bytes;
  while idx > 0 && !s.is_char_boundary(idx) {
    idx -= 1;
  }
  &s[..idx]
}

fn path_key_lower(path: &Path) -> String {
  path.to_string_lossy().to_lowercase()
}

pub fn sanitize_download_name(raw_name: &str) -> String {
  let normalized = raw_name.replace('\\', "/");
  let base = Path::new(&normalized)
    .file_name()
    .and_then(|s| s.to_str())
    .unwrap_or("download");

  let clean: String = base
    .chars()
    .filter(|c| !is_bidi_or_unsafe_char(*c))
    .collect();

  // Strip leading dots (hidden dotfiles) and trailing dots/spaces (Windows invalid).
  let trimmed = clean.trim().trim_start_matches('.').trim_end_matches(['.', ' ']);
  if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
    return "download".to_string();
  }

  let (mut stem, ext) = split_stem_and_ext_raw(trimmed);
  if stem.is_empty() {
    stem = "download".to_string();
  }
  if WINDOWS_RESERVED_STEMS
    .iter()
    .any(|r| r.eq_ignore_ascii_case(&stem))
  {
    stem = format!("_{}", stem);
  }

  let assembled = match &ext {
    Some(e) if !e.is_empty() => {
      let ext_budget = e.len() + 1;
      if ext_budget < MAX_FILENAME_BYTES {
        let stem_max = MAX_FILENAME_BYTES - ext_budget;
        let clamped_stem = truncate_utf8_bytes(&stem, stem_max).trim_end();
        let final_stem = if clamped_stem.is_empty() {
          "download"
        } else {
          clamped_stem
        };
        format!("{}.{}", final_stem, e)
      } else {
        truncate_utf8_bytes(&stem, MAX_FILENAME_BYTES).to_string()
      }
    }
    _ => truncate_utf8_bytes(&stem, MAX_FILENAME_BYTES).to_string(),
  };

  if assembled.is_empty() {
    "download".to_string()
  } else {
    assembled
  }
}

fn split_stem_and_ext_raw(clean_name: &str) -> (String, Option<String>) {
  let lower = clean_name.to_ascii_lowercase();
  for compound in COMPOUND_EXTS {
    let suffix = format!(".{}", compound);
    if lower.ends_with(&suffix) && clean_name.len() > suffix.len() {
      let split_at = clean_name.len() - suffix.len();
      let stem = clean_name[..split_at].to_string();
      let ext = clean_name[split_at + 1..].to_string();
      return (stem, Some(ext));
    }
  }
  let p = Path::new(clean_name);
  let stem = p
    .file_stem()
    .and_then(|s| s.to_str())
    .unwrap_or(clean_name)
    .to_string();
  let ext = p
    .extension()
    .and_then(|s| s.to_str())
    .filter(|s| !s.is_empty())
    .map(|s| s.to_string());
  (stem, ext)
}

fn strip_numeric_suffix(stem: &str) -> (&str, Option<u32>) {
  let Some(without_paren) = stem.strip_suffix(')') else {
    return (stem, None);
  };
  let Some(open_idx) = without_paren.rfind(" (") else {
    return (stem, None);
  };
  let num_part = &without_paren[open_idx + 2..];
  if num_part.is_empty() || !num_part.chars().all(|c| c.is_ascii_digit()) {
    return (stem, None);
  }
  let Ok(n) = num_part.parse::<u32>() else {
    return (stem, None);
  };
  let base = &without_paren[..open_idx];
  if base.is_empty() {
    (stem, None)
  } else {
    (base, Some(n))
  }
}

pub fn unique_download_path(
  dir: &Path,
  raw_name: &str,
  reserved_lower: &HashSet<String>,
) -> PathBuf {
  let clean_name = sanitize_download_name(raw_name);
  let first = dir.join(&clean_name);
  if !first.exists() && !reserved_lower.contains(&path_key_lower(&first)) {
    return first;
  }

  let (raw_stem, ext) = split_stem_and_ext_raw(&clean_name);
  let (base_stem, existing_n) = strip_numeric_suffix(&raw_stem);
  let start_idx = existing_n.map(|n| n.saturating_add(1)).unwrap_or(1).max(1);

  for offset in 0..1000u32 {
    let idx = start_idx.saturating_add(offset);
    let candidate = match &ext {
      Some(e) if !e.is_empty() => dir.join(format!("{} ({}).{}", base_stem, idx, e)),
      _ => dir.join(format!("{} ({})", base_stem, idx)),
    };
    if !candidate.exists() && !reserved_lower.contains(&path_key_lower(&candidate)) {
      return candidate;
    }
  }

  let millis = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_millis())
    .unwrap_or(0);
  match &ext {
    Some(e) if !e.is_empty() => dir.join(format!("{}-{}.{}", base_stem, millis, e)),
    _ => dir.join(format!("{}-{}", base_stem, millis)),
  }
}

pub fn resolve_download_dir(preferred: Option<&Path>) -> PathBuf {
  if let Some(dir) = preferred {
    if fs::create_dir_all(dir).is_ok() {
      return dir.to_path_buf();
    }
  }
  let fallback = std::env::temp_dir().join("storage-agent-downloads");
  let _ = fs::create_dir_all(&fallback);
  fallback
}

impl DownloadTracker {
  pub fn begin_download(
    &mut self,
    url: &str,
    raw_name: &str,
    preferred_dir: Option<&Path>,
  ) -> PathBuf {
    let dir = resolve_download_dir(preferred_dir);
    let target = unique_download_path(&dir, raw_name, &self.reserved_lower);
    let existed_before = target.exists();
    self.reserved_lower.insert(path_key_lower(&target));
    self
      .pending_by_url
      .entry(url.to_string())
      .or_default()
      .push_back(TrackedDownload {
        target: target.clone(),
        existed_before,
      });
    target
  }

  pub fn finish_download(
    &mut self,
    url: &str,
    reported_path: Option<&Path>,
    success: bool,
  ) -> FinishedDownload {
    let mut tracked: Option<TrackedDownload> = None;
    let mut ambiguous_no_path = false;

    if let Some(q) = self.pending_by_url.get_mut(url) {
      if let Some(rp) = reported_path {
        let rp_key = path_key_lower(rp);
        if let Some(idx) = q.iter().position(|e| path_key_lower(&e.target) == rp_key) {
          tracked = q.remove(idx);
        } else if q.len() == 1 {
          tracked = q.pop_front();
        }
      } else if q.len() == 1 {
        tracked = q.pop_front();
      } else if q.len() > 1 {
        // Multiple concurrent downloads share this exact URL and the callback
        // omitted the destination path — do NOT guess/pop a sibling's FIFO entry
        // or delete its in-flight file. Track the unattributed completion so
        // reservations still drain cleanly once all siblings settle.
        ambiguous_no_path = true;
        *self.unattributed_by_url.entry(url.to_string()).or_insert(0) += 1;
      }

      if let Some(ref entry) = tracked {
        self.reserved_lower.remove(&path_key_lower(&entry.target));
      }

      let unattributed = self.unattributed_by_url.get(url).copied().unwrap_or(0);
      if unattributed >= q.len() {
        while let Some(rem) = q.pop_front() {
          self.reserved_lower.remove(&path_key_lower(&rem.target));
        }
        self.unattributed_by_url.remove(url);
      }

      if q.is_empty() {
        self.pending_by_url.remove(url);
        self.unattributed_by_url.remove(url);
      }
    }

    let resolved_path = if ambiguous_no_path {
      None
    } else {
      reported_path
        .map(|p| p.to_path_buf())
        .or_else(|| tracked.as_ref().map(|e| e.target.clone()))
    };

    if !success {
      // Remove any partial/empty artifact ONLY when this failure was unambiguously
      // correlated to a tracked download target that did not exist before.
      let should_remove = !ambiguous_no_path
        && tracked.as_ref().is_some_and(|e| {
          !e.existed_before
            && resolved_path
              .as_ref()
              .is_some_and(|p| path_key_lower(p) == path_key_lower(&e.target))
        });
      if let Some(p) = resolved_path.as_ref().filter(|p| should_remove && p.is_file()) {
        let _ = fs::remove_file(p);
      }
    } else if let Some(ref p) = resolved_path {
      if self.completed_paths.len() >= MAX_COMPLETED_HISTORY {
        self.completed_paths.pop_front();
      }
      self.completed_paths.push_back(p.clone());
    }

    let file_name = resolved_path
      .as_ref()
      .and_then(|p| p.file_name())
      .and_then(|s| s.to_str())
      .filter(|s| !s.is_empty())
      .unwrap_or("file")
      .to_string();

    FinishedDownload {
      file_name,
      saved_path: if success { resolved_path } else { None },
      ok: success,
    }
  }

  pub fn is_revealable_path(&self, candidate: &Path) -> bool {
    let Ok(canon_candidate) = fs::canonicalize(candidate) else {
      return false;
    };
    if !canon_candidate.is_file() {
      return false;
    }
    self.completed_paths.iter().any(|p| {
      fs::canonicalize(p)
        .map(|cp| cp == canon_candidate)
        .unwrap_or(false)
    })
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn make_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
      .duration_since(UNIX_EPOCH)
      .map(|d| d.as_nanos())
      .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
      "sagent-dl-test-{}-{}-{}",
      label,
      std::process::id(),
      nanos
    ));
    fs::create_dir_all(&dir).expect("create temp test dir");
    dir
  }

  #[test]
  fn sanitizes_traversal_bidi_dotfiles_and_reserved_names() {
    assert_eq!(sanitize_download_name("../../etc/passwd"), "passwd");
    assert_eq!(sanitize_download_name(r"a\b\report.csv"), "report.csv");
    assert_eq!(sanitize_download_name(".env"), "env");
    assert_eq!(sanitize_download_name("..."), "download");
    assert_eq!(sanitize_download_name("CON.txt"), "_CON.txt");
    assert_eq!(sanitize_download_name("nul"), "_nul");
    // BiDi Right-to-Left Override spoofing stripped
    assert_eq!(
      sanitize_download_name("invoice\u{202E}gpj.exe"),
      "invoicegpj.exe"
    );
    // Long UTF-8 name preserves compound extension within byte limit
    let long_cjk = format!("{}.parquet.gz", "数据表".repeat(40));
    let sanitized = sanitize_download_name(&long_cjk);
    assert!(sanitized.ends_with(".parquet.gz"));
    assert!(sanitized.len() <= MAX_FILENAME_BYTES);
  }

  #[test]
  fn handles_compound_extensions_and_smart_numeric_increment() {
    let dir = make_temp_dir("compound");
    let reserved = HashSet::new();

    let first = dir.join("events.parquet.gz");
    fs::write(&first, b"v1").unwrap();
    let second = unique_download_path(&dir, "events.parquet.gz", &reserved);
    assert_eq!(
      second.file_name().unwrap().to_str().unwrap(),
      "events (1).parquet.gz"
    );

    fs::write(&second, b"v2").unwrap();
    // Re-downloading "events (1).parquet.gz" increments to (2), not (1) (1)
    let third = unique_download_path(&dir, "events (1).parquet.gz", &reserved);
    assert_eq!(
      third.file_name().unwrap().to_str().unwrap(),
      "events (2).parquet.gz"
    );

    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn persists_real_downloads_prevents_case_collisions_and_cleans_partials() {
    let dir = make_temp_dir("lifecycle");
    let mut tracker = DownloadTracker::default();

    let p1 = tracker.begin_download("http://127.0.0.1:17420/d/1", "Report.csv", Some(&dir));
    // Concurrent same-name download with different case (APFS case-insensitive)
    let p2 = tracker.begin_download("http://127.0.0.1:17420/d/2", "report.csv", Some(&dir));
    assert_eq!(p1.file_name().unwrap().to_str().unwrap(), "Report.csv");
    assert_eq!(p2.file_name().unwrap().to_str().unwrap(), "report (1).csv");

    // Simulate real disk write for p1 and completion
    fs::write(&p1, b"id,amount\n1,42\n").unwrap();
    let done1 = tracker.finish_download("http://127.0.0.1:17420/d/1", Some(&p1), true);
    assert!(done1.ok);
    assert_eq!(done1.file_name, "Report.csv");
    assert_eq!(done1.saved_path.as_deref(), Some(p1.as_path()));
    assert!(tracker.is_revealable_path(&p1));
    assert!(!tracker.is_revealable_path(Path::new("/etc/hosts")));
    let preexisting = dir.join("preexisting-secret.txt");
    fs::write(&preexisting, b"not-downloaded-by-app").unwrap();
    assert!(
      !tracker.is_revealable_path(&preexisting),
      "arbitrary pre-existing file in downloads dir must not be revealable"
    );

    // Simulate failed download leaving partial file -> must be deleted
    fs::write(&p2, b"partial").unwrap();
    assert!(p2.exists());
    let done2 = tracker.finish_download("http://127.0.0.1:17420/d/2", Some(&p2), false);
    assert!(!done2.ok);
    assert!(done2.saved_path.is_none());
    assert!(!p2.exists(), "partial failed download should be cleaned up");

    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn correlates_concurrent_same_url_downloads_and_protects_inflight_siblings() {
    let dir = make_temp_dir("concurrent-same-url");
    let mut tracker = DownloadTracker::default();
    let url = "http://127.0.0.1:17420/api/objects/download?key=report.csv";

    // Case 1: Second concurrent request for the same URL fails FIRST without reported path.
    // Must NOT delete the first download's in-flight file.
    let p1 = tracker.begin_download(url, "report.csv", Some(&dir));
    let p2 = tracker.begin_download(url, "report.csv", Some(&dir));
    assert_ne!(p1, p2);
    fs::write(&p1, b"first-in-progress-bytes").unwrap();

    let failed_no_path = tracker.finish_download(url, None, false);
    assert!(!failed_no_path.ok);
    assert!(failed_no_path.saved_path.is_none());
    assert!(
      p1.exists(),
      "in-flight sibling p1 must NOT be deleted when ambiguous same-URL download fails without path"
    );

    // First download then succeeds with its exact reported path -> correlated cleanly & drains queue.
    let ok1 = tracker.finish_download(url, Some(&p1), true);
    assert!(ok1.ok);
    assert_eq!(ok1.saved_path.as_deref(), Some(p1.as_path()));
    assert!(tracker.pending_by_url.is_empty());
    assert!(tracker.reserved_lower.is_empty());

    // Case 2: Out-of-order failure WITH exact reported path deletes ONLY the failed sibling.
    let p3 = tracker.begin_download(url, "batch.csv", Some(&dir));
    let p4 = tracker.begin_download(url, "batch.csv", Some(&dir));
    fs::write(&p3, b"p3-active").unwrap();
    fs::write(&p4, b"p4-partial").unwrap();

    let failed_p4 = tracker.finish_download(url, Some(&p4), false);
    assert!(!failed_p4.ok);
    assert!(!p4.exists(), "correlated failed sibling p4 should be cleaned up");
    assert!(p3.exists(), "sibling p3 must remain untouched");

    let ok3 = tracker.finish_download(url, Some(&p3), true);
    assert!(ok3.ok);
    assert_eq!(ok3.saved_path.as_deref(), Some(p3.as_path()));
    assert!(tracker.pending_by_url.is_empty());
    assert!(tracker.reserved_lower.is_empty());

    let _ = fs::remove_dir_all(&dir);
  }
}
