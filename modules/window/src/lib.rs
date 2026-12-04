#![cfg(any(target_os = "macos", windows))]
#![deny(clippy::all)]

#[cfg(windows)]
pub mod windows;

#[cfg(target_os = "macos")]
pub mod macos;
