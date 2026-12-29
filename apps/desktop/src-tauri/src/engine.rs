use sha2::{Digest, Sha256};
use std::time::Duration;

/// Restarts allowed before the shell gives up and shows the boot-error screen.
const MAX_RESTARTS: u32 = 3;
/// An engine that ran this long counts as recovered, so the next crash gets a fresh allowance.
const STABLE_UPTIME: Duration = Duration::from_secs(5 * 60);

#[derive(Default)]
pub struct RestartBudget {
  used: u32,
}

impl RestartBudget {
  /// Records that the engine died after `uptime`. Returns whether it may be started again.
  pub fn allow(&mut self, uptime: Duration) -> bool {
    if uptime >= STABLE_UPTIME {
      self.used = 0;
    }
    if self.used >= MAX_RESTARTS {
      return false;
    }
    self.used += 1;
    true
  }
}

fn hex(bytes: &[u8]) -> String {
  bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 24 bytes from the operating system's random source, hex encoded.
pub fn random_hex() -> Result<String, String> {
  let mut bytes = [0u8; 24];
  getrandom::fill(&mut bytes).map_err(|e| format!("No secure random source: {e}"))?;
  Ok(hex(&bytes))
}

pub fn sha256_hex(text: &str) -> String {
  hex(&Sha256::digest(text.as_bytes()))
}

/// Keeps only the last `max` bytes of the engine's stderr, where a crash message is.
pub fn push_tail(tail: &mut Vec<u8>, chunk: &[u8], max: usize) {
  tail.extend_from_slice(chunk);
  if tail.len() > max {
    tail.drain(..tail.len() - max);
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn restarts_are_bounded_and_reset_after_a_stable_run() {
    let mut budget = RestartBudget::default();
    let short = Duration::from_secs(2);
    for _ in 0..MAX_RESTARTS {
      assert!(budget.allow(short));
    }
    assert!(!budget.allow(short));
    assert!(budget.allow(STABLE_UPTIME));
  }

  #[test]
  fn hashes_and_randomness() {
    assert_eq!(
      sha256_hex("abc"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    let (a, b) = (random_hex().unwrap(), random_hex().unwrap());
    assert_eq!(a.len(), 48);
    assert_ne!(a, b);
  }

  #[test]
  fn stderr_tail_keeps_the_end() {
    let mut tail = Vec::new();
    push_tail(&mut tail, b"start ", 8);
    push_tail(&mut tail, b"fatal error", 8);
    assert_eq!(tail, b"al error");
  }
}
