//! Quitting stops the local engine, and a change it is writing then ends half done. So look first.

#[derive(Debug, PartialEq)]
pub enum Quit {
  Now,
  Ask,
}

/// `running` is what the engine says, `None` when it did not answer. `page_busy`: the page shows
/// progress, for example between two files of one upload, when the engine itself is idle.
pub fn decide(engine_up: bool, running: Option<u64>, page_busy: bool) -> Quit {
  let busy = match running {
    _ if !engine_up => false,
    Some(0) => page_busy,
    // An engine that is up but does not answer may well be writing.
    _ => true,
  };
  if busy {
    Quit::Ask
  } else {
    Quit::Now
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn asks_only_when_something_could_be_lost() {
    assert_eq!(decide(true, Some(0), false), Quit::Now);
    assert_eq!(decide(true, Some(1), false), Quit::Ask);
    assert_eq!(decide(true, Some(0), true), Quit::Ask);
    assert_eq!(decide(true, None, false), Quit::Ask);
    // The start screen, or a dead engine: there is nothing left to stop.
    assert_eq!(decide(false, None, false), Quit::Now);
    assert_eq!(decide(false, None, true), Quit::Now);
  }
}
