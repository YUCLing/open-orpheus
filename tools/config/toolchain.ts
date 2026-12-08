/**
 * Pinned version of the build-time Rust toolchain the packagers and CI install.
 *
 * This is the single source of truth: the Flatpak sandbox vendors the toolchain
 * as an offline source, the deb/rpm source packages install the same version at
 * build time, and CI resolves it from here — so every consumer agrees.
 *
 * `wasm-bindgen` (Cargo.toml) and pnpm (`packageManager`) are deliberately
 * absent: they are derived from the project so they always track what it
 * actually builds with. Node is pinned here because it comes from the Flatpak
 * SDK extension for Flathub but must be embedded for deb-src/SRPM.
 */

/** Rust toolchain installed by the packagers and CI. */
export const RUST_VERSION = "1.100.1";

/**
 * Node.js version embedded in deb-src/SRPM vendor trees.
 *
 * The Flatpak build uses the SDK's node24 extension, which Launchpad/Copr
 * builders cannot rely on. The release builds pin the official Node binary
 * here so both source formats install the same runtime offline.
 */
export const NODE_VERSION = "24.22.0";
