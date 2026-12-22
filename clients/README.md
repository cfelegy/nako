# Nako clients

The Rust workspace uses [Rune](https://github.com/anomalyco/rune) for desktop, web and Android. `core/` and `crates/` share UI, state and the Portal connection. `desktop/` holds the native entry point and updater, `web/` the browser APIs and public files, and `android/` the app, services and resources.

Clients connect to an existing [Portal server](../portal/README.md) over HTTP and WebSocket. See the [design principles](../docs/design.md) and [client contract workflow](../docs/development.md#client-contracts) before changing the API.

Chat tiles request 512 px previews from Portal. The server caches them in memory and checks file access on every request. Opening an image loads the original, and downloads always use the original file. Animations, unsupported formats and older servers fall back to local scaling.

## Search context

In Settings → Context, type to search messages and cached docs together. Pick a filter below the search bar or type a key such as `channel:` to see choices. Select a tag to edit it. Message filters (`channel:`, `from:`, `to:` and `outcome:`) exclude docs. Choose `source:Docs` with no search text to browse synced folders. Opening a document keeps the search in place when you go back.

## Run locally

Keep Rust `1.99.1` (matching Rune) for verification and releases. For development, run `../scripts/nako-cargo run --locked` from `clients/`. The script works with plain Cargo. To enable both accelerators on x86-64 Linux, run once from the repository root:

```sh
cargo install kache --version '=2.5.1' --locked
rustup toolchain install nightly-2026-12-20 --profile minimal -c rustc-codegen-cranelift-preview
rustup target add --toolchain nightly-2026-12-20 wasm32-unknown-unknown aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
install -Dm755 scripts/nako-cargo "$HOME/.local/bin/nako-cargo"
```

Kache reuses builds across worktrees without global Cargo configuration. For native builds Cranelift compiles workspace crates and LLVM compiles dependencies. For web and Android development (e.g. `../scripts/nako-cargo check --locked --lib --target wasm32-unknown-unknown`), Cranelift builds host tools such as procedural macros, while LLVM compiles all target code. Without the matching nightly target the script uses the project toolchain. Use plain `cargo` for stable checks or `cargo run --release` for an optimized build.

On Linux, Rune opens native Wayland/X11 windows (`libxkbcommon0` / `libwayland-client0` / Vulkan or CPU fallback). On macOS it renders through Metal (`metal-backend`), and on Windows through D3D12.

## Headless verification

From `clients/`, render sample scenes to PNG without a display server. Set `NODEVICE_SELECT=1` if Mesa crashes during GPU selection:

```sh
../scripts/nako-cargo run --locked -- --scene chat --snap /tmp/nako-chat.png --size 1280x820
../scripts/nako-cargo run --locked -- --scene chat-light --snap /tmp/nako-chat-light.png --size 1280x820
../scripts/nako-cargo run --locked -- --scene streaming --snap /tmp/nako-streaming.png --size 1280x820
../scripts/nako-cargo run --locked -- --scene connect --snap /tmp/nako-connect.png --size 1280x820
../scripts/nako-cargo run --locked -- --scene search --snap /tmp/nako-search.png --size 1280x820
../scripts/nako-cargo run --locked -- --scene settings-context --snap /tmp/nako-context.png --size 1280x820
```

## Check changes

Run `cargo test --locked` and `cargo check --locked --lib --target wasm32-unknown-unknown` in `clients/`. Exercise the affected UI on the target device against an isolated server. Check native window behavior, browser sign-in handoff, settings and notifications on the platforms you changed. See [releases](../docs/development.md#releases) for publishing.
