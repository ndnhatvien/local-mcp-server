# Platform Baseline & Limitation Triage

This document classifies expected host-level differences across **Windows**, **Linux**, **macOS**, and **WSL** versus real defects. The E2E matrix (`npm run test:e2e`) asserts every expected limitation explicitly (`limitation` status) rather than silently skipping it, and fails on any unexpected behaviour.

## Windows Baseline

| Area | Expected Behaviour / Limitation | Structured Error / Fallback | Triage |
|---|---|---|---|
| **Default shell** | PowerShell 5 (`powershell.exe`) via UTF-16LE `-EncodedCommand` | — | Supported |
| **Legacy `System32\bash.exe`** | Ignored because it is the legacy WSL launcher, not Git Bash | `DEPENDENCY_MISSING` when Git Bash is absent | Expected limitation |
| **`cmd.exe` quoting** | Invoked with `/d /s /c` + `windowsVerbatimArguments: true` | — | Supported |
| **File permissions (`chmod`)** | Windows has no POSIX mode bits; maps owner write bit to read-only attribute | Reported in result `note`; `write_file` on read-only file returns `PERMISSION_DENIED` | Expected limitation |
| **Symlinks** | Directory symlinks fall back to NTFS junctions (`junction`); file symlinks require Developer Mode or elevation | `PRIVILEGE_REQUIRED` when unprivileged | Expected limitation |
| **Archives (`zip` / `tar.gz`)** | Pure-Node built-in archiver runs first (UTF-8 safe); `System32\tar.exe` and PowerShell are fallbacks (`tar.exe` mangles non-ASCII on ANSI code pages) | — | Supported |
| **Path normalization** | Case-insensitive sandbox matching; accepts `C:\x`, `C:/x`, `/c/x`, `/mnt/c/x`, `~` | — | Supported |
| **Long paths (> 260 chars)** | Supported when Windows LongPathsEnabled is set (standard on modern runners) | — | Supported |
| **SQLite tools** | Requires Node.js `>= 22.5` (`node:sqlite`) | `UNSUPPORTED_ON_PLATFORM` on Node 20 | Expected runtime limitation |

## Cross-Platform Limitation Summary

| Area | Linux | macOS | WSL | Windows |
|---|---|---|---|---|
| **Unicode NFC vs NFD** | Not normalized (`NOT_FOUND` on NFD for NFC file) | APFS/HFS+ may normalize | Depends on ext4 vs DrvFs | Not normalized |
| **Case sensitivity** | Case-sensitive | Case-insensitive by default (APFS) | ext4 sensitive, DrvFs insensitive | Case-insensitive |
| **Shell availability** | `powershell`/`cmd` → `UNSUPPORTED_ON_PLATFORM`; missing `zsh`/`pwsh` → `DEPENDENCY_MISSING` | Same as Linux (`zsh` installed) | `powershell`/`cmd`/`pwsh` via interop | `bash`/`sh`/`zsh`/`pwsh` depend on PATH (`DEPENDENCY_MISSING`) |
| **Running as `root` (POSIX)** | Permission bits not enforced by kernel | Same | Same | N/A |
| **SQLite (`node:sqlite`)** | Node >= 22.5 (`UNSUPPORTED_ON_PLATFORM` on Node 20) | Same | Same | Same |

## Verification Commands

```bash
npm run typecheck
npm test
npm run test:e2e
```
