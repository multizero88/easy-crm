---
name: easy-crm-release
description: >-
  Runbook for building, verifying, deploying to the VPS (10 GB SSD), and
  publishing Easy CRM releases and source code to GitHub (multizero88/easy-crm).
  Use when the user asks to bump a version, build/release Easy CRM, deploy
  updates to the VPS, upload release assets, or sync source code to GitHub.
---

# Easy CRM Release & Deploy Runbook

Follow these steps whenever releasing a new version (`vX.YY`) of **Easy CRM**.
Never hardcode or print secrets, passwords, or `GITHUB_TOKEN` (read them from
`.env` at runtime only).

## 1. Sync Version Strings & Cache-Busters

Update the version number consistently in all 6 locations before building:

1. `easy-crm-rust/crates/easy-crm-desktop/src/main.rs` (`easy-crm-assets-vXYZ` and app version string)
2. `easy-crm-rust/crates/easy-crm-server/src/main.rs`
3. `easy-crm-rust/crates/easy-crm-server/src/routes/system.rs`
4. `templates/index.html` (`style.css?v=...`, `app.js?v=...`)
5. `version.txt` (local workspace root)
6. VPS `/var/www/easy-crm/version.txt` and `/var/www/easy-crm/updates/version.txt` (during step 3)

## 2. Local Verification & Build

`node` and `git` are not installed locally on Windows; use PowerShell 5.1 syntax
(`;` + check `$LASTEXITCODE`, never `&&` or `||`).

1. Run workspace tests:
   `cargo test --offline --workspace`
2. Verify frontend JS syntax and key DOM behavior using headless Microsoft Edge:
   `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe --headless=new --dump-dom`
   When modifying UI templates or scripts, audit `onclick` / `onchange` / `oninput`
   handlers against defined JS functions.
3. Build the release desktop binary:
   - Keep `easy-crm-desktop.exe` and copy it to `easy-crm.exe` for legacy path
     compatibility.
   - Do **not** launch `easy-crm-desktop.exe` from a hidden desktop session
     (it locks `EBWebView\lockfile`). If checking single-instance behavior, verify
     against an already-running interactive instance and ensure the second launch
     exits cleanly with code `0`.
   - For Windows printer enumeration/default lookup with Cyrillic names (e.g.,
     `(копия 1)`), keep using WinAPI UTF-16 (`EnumPrintersW` / `GetDefaultPrinterW`),
     never PowerShell stdout decoded as UTF-8/CP866.

## 3. Deploy to VPS (10 GB SSD Hygiene)

Do **not** run legacy `deploy_update.py` as-is (it uses `cp -f` instead of `ln -f`,
omits `easy-crm-desktop.exe`, and skips GitHub Releases).

1. Connect via SSH/SFTP (`paramiko`) and enable `transport.set_keepalive(15)` to
   prevent `10054` connection drops during uploads.
2. Upload updated Rust/template/static sources (and rebuilt desktop binaries as
   `.tmp` files).
3. On the VPS:
   - Rebuild `easy-crm-server` (`cargo build --release --offline`), install the
     new binary, and restart `easy-crm-rust`.
   - Remove `/opt/easy-crm-rust/target` immediately after copying the binary to
     reclaim SSD space.
   - Move/link all 4 `.exe` paths under `/var/www/easy-crm/` and
     `/var/www/easy-crm/updates/` (`easy-crm.exe` and `easy-crm-desktop.exe`)
     using **`ln -f`** hardlinks so only one copy consumes disk space.
   - Write the new version string to both `/var/www/easy-crm/version.txt` and
     `/var/www/easy-crm/updates/version.txt`.
   - Fix ownership/permissions (`chown -R www-data:www-data /var/www/easy-crm`
     and `chmod -R 755 /var/www/easy-crm`).
4. **Disk cleanup safety:** Never run `apt-get purge --auto-remove` against
   packages that pull in `libllvm17t64` (`postgresql-16` depends on it).
   Remember that `apt-get purge -s` outputs **`Purg`**, not `Remv`, so any
   dry-run safety grep must match `^(Remv|Purg) `.

## 4. Publish to GitHub Releases (`multizero88/easy-crm`)

1. Read `GITHUB_TOKEN` from `.env` in memory (never log or commit it).
2. Create a **new** release tag `vX.YY` via the GitHub REST API with
   `draft: false`, `prerelease: false` — do not overwrite an existing tag when
   shipping updates.
3. Attach **all 3** assets to the release:
   - `easy-crm-desktop.exe`
   - `easy-crm.exe`
   - `easy-crm-owner.apk` (if the APK was not rebuilt, copy it from the latest
     previous release that contains it, e.g. `v3.20`, so `/api/system/download_apk`
     always resolves against `releases/latest`).
4. **Source code tracking:** This workspace has no `.git` directory and `git` is
   absent locally; releases after `v2.01` (`e64c147`) were published to Releases
   only. Report clearly in the release summary whether source code
   (`easy-crm-rust`, `templates`, `static`, excluding `.env`, secrets, `*.db`,
   `*.WebView2`, and `target/`) was synced to the default branch.

## 5. Post-Release Validation

1. On VPS, confirm services and free disk space:
   - `systemctl is-active easy-crm-rust postgresql nginx`
   - `df -h /`
   - `cat /var/www/easy-crm/version.txt /var/www/easy-crm/updates/version.txt`
   - Verify the 4 `.exe` files share the same inode (`ls -li`).
2. Verify live HTTP endpoints:
   - `GET /api/system/download_apk` resolves cleanly.
   - Smoke-check modified API routes (and clean up any temporary test rows).
3. Verify GitHub `releases/latest` reports `vX.YY` with all 3 assets attached
   and expected file sizes.
