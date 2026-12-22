//! What this app floats over the desktop, for the code that shares this computer.

use std::sync::OnceLock;

/// Lets shared input reach the windows under the overlay instead of the overlay itself.
pub trait Overlay: Send + Sync {
    /// Passes every click through, then calls `done`. A closed overlay drops it.
    fn let_go(&self, done: Box<dyn FnOnce() + Send>);
    /// Takes clicks again.
    fn take_back(&self);
    /// The native windows that pass clicks through after `let_go`.
    fn windows(&self) -> Vec<u32>;
}

pub static OVERLAY: OnceLock<Box<dyn Overlay>> = OnceLock::new();
