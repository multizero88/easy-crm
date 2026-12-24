# Easy CRM Release & GitHub Publishing Rules

Whenever publishing a new version/release of **Easy CRM** (`multizero88/easy-crm`):

1. **Publish all 3 release assets to GitHub Releases (`latest`):**
   - Bump the release tag (`vX.YY`) with `draft: false`, `prerelease: false` — do not overwrite an existing tag when releasing updates.
   - Attach **all 3** binaries to the new release:
     - `easy-crm-desktop.exe`
     - `easy-crm.exe`
     - `easy-crm-owner.apk` (copy from the previous release/build so `/api/system/download_apk` always resolves to the latest release).
2. **Remember source code publishing (`Code` tab / commits):**
   - This workspace currently has no `.git` directory and `git` is not installed locally on Windows.
   - Releases `v3.18`–`v3.22` were uploaded via GitHub REST API (token in `.env` as `GITHUB_TOKEN`) **only to Releases**, while the repository branch commits remain at `e64c147` (`v2.01`, `2026-09-25`).
   - Whenever publishing a release or when requested, explicitly keep track of pushing source code (`easy-crm-rust`, `templates`, `static`, excluding `.env`, secrets, `*.db`, `*.WebView2`, and `target/`) via Git or GitHub API.
3. **Keep version strings & cache-busters in sync across every layer:**
   - `easy-crm-rust/crates/easy-crm-desktop/src/main.rs` (`easy-crm-assets-vXYZ` and app version string)
   - `easy-crm-rust/crates/easy-crm-server/src/main.rs`
   - `easy-crm-rust/crates/easy-crm-server/src/routes/system.rs`
   - `templates/index.html` (`style.css?v=...`, `app.js?v=...`)
   - `version.txt` (local root — currently stale at `3.20` while VPS is on `v3.22`)
   - VPS `/var/www/easy-crm/version.txt` and `/var/www/easy-crm/updates/version.txt`
4. **VPS disk hygiene (10 GB SSD):**
   - Hardlink the 4 `.exe` paths in `/var/www/easy-crm/` and `/var/www/easy-crm/updates/` (`ln -f`) so only 1 copy uses disk space.
   - Remove `/opt/easy-crm-rust/target` after copying the rebuilt `easy-crm-server` binary.
   - Never run `apt-get purge --auto-remove` against packages that pull in `libllvm17t64` (`postgresql-16` depends on it).
   - `apt-get purge -s` prints **`Purg`**, not `Remv` — any dry-run safety filter must match `^(Remv|Purg) `.
5. **Local tooling & Windows runtime invariants:**
   - `node` and `git` are not installed locally on Windows; verify frontend JS syntax/behavior with headless Microsoft Edge (`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe --headless=new --dump-dom`).
   - Do not launch `easy-crm-desktop.exe` from a hidden desktop session (locks `EBWebView\lockfile`; `v3.22+` uses a single-instance mutex).
   - Use WinAPI UTF-16 (`EnumPrintersW` / `GetDefaultPrinterW`) for Windows printer names containing Cyrillic (e.g., `(копия 1)`) instead of PowerShell stdout decoded as UTF-8/CP866.
   - Do not rely on legacy `deploy_update.py` as-is (it uses `cp -f` instead of `ln -f`, omits `easy-crm-desktop.exe`, and does not publish to GitHub Releases).
