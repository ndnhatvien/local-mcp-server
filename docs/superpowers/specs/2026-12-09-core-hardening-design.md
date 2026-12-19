# Core Hardening Design (Phase 1)

**Date:** 2026-12-09  
**Target:** `local-mcp-server`  
**Scope:** Integrate Secret Denylist, RE2 regex engine, and Atomic Write from `j0hanz/filesystem-mcp`, plus Output Shaping, Secret Redaction, and optional Shell Whitelist mode from `lacvietanh/aki-mcp-sv`. Phase 2 (OAuth 2.1 DCR) is deferred to a separate spec and implementation cycle.

---

## 1. Architecture Overview

All Phase 1 capabilities live in focused modules under `src/` and wire into `ServerConfig`, `ToolContext`, `Sandbox`, and the existing tool groups without breaking the unified 32-tool MCP surface (`tools/list` names, descriptions, and input schemas remain identical across all platforms).

| Module | Responsibility |
|---|---|
| `src/sensitive.ts` | Built-in sensitive-file denylist matcher (dot-aware glob compiler, NTFS ADS/trailing-dot stripping, `--allow` overrides) |
| `src/regex.ts` | `@adguard/re2-wasm` compiler, safe UTF-16 offset replacement/matching, and deterministic `wrapper.delete()` cleanup |
| `src/fs-atomic.ts` | `writeFileAtomic` (`wx` for new files; temp file + permission preservation + atomic `rename` for existing files) |
| `src/output-shaping.ts` | ANSI stripping, repeated-line collapsing, head+tail truncation with spill file, and `redactSecrets` |
| `src/shell-whitelist.ts` | Shell-free command tokenizer, per-platform inspection-first allowlist, git read-form guards, and `execFile` runner |

---

## 2. Configuration & CLI Surface

New fields on `ServerConfig` (`src/config.ts`):

- `secretDenylistEnabled: boolean` (default `true`; `--no-secret-denylist` / `MCP_SECRET_DENYLIST=false`)
- `allowedSensitivePatterns: string[]` (`--allow <pattern>` repeatable / `MCP_ALLOW_SENSITIVE`)
- `shellMode: 'full' | 'whitelist'` (default `'full'`; `--shell-mode <full|whitelist>` / `MCP_SHELL_MODE`)
- `shellAllowEntries: string[]` (`--shell-allow <entry>` repeatable / `MCP_SHELL_ALLOW`)
- `shellAllowFile?: string` (`--shell-allow-file <path>` / `MCP_SHELL_ALLOW_FILE`)
- `shapeOutput: boolean` (default `true`; `--no-shape-output` / `MCP_SHAPE_OUTPUT=false`)
- `redactSecrets: boolean` (default `true`; `--no-redact-secrets` / `MCP_REDACT_SECRETS=false`)
- `spillDir?: string` (`--spill-dir <dir>` / `MCP_SPILL_DIR`; defaults to `<os.tmpdir()>/local-mcp-out`)

---

## 3. Component Details

### 3.1 Secret Denylist (`src/sensitive.ts` & `src/safety.ts`)
- **Patterns:** Blocks `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*id_rsa*`, `*id_ed25519*`, `*id_ecdsa*`, `.npmrc`, `.pypirc`, `.netrc`, `.dockercfg`, `.docker/config.json`, `.kube/config`, `credentials.json`, `*service-account*.json`, `.aws/**`, `.ssh/**`, `.gnupg/**`.
- **Glob engine:** Custom brace/glob compiler where `*` and `**` match dot-leading segments (unlike `node:path.posix.matchesGlob`). Matches both raw and NFC/space-folded forms, and strips Windows NTFS `:stream` suffixes and trailing dots/spaces before checking.
- **Enforcement:**
  - `Sandbox.resolvePath`, `resolveExistingPath`, `resolveWritePath`, `resolveLinkPath`, and `assertTreeWithinRoots` throw `ACCESS_DENIED` on matched paths (unless unblocked via `--allow` and not in explicit `--deny`).
  - `list_directory`, `directory_tree`, `find_files`, and `grep` filter out sensitive entries (when `isSensitive(path)` is true) so secrets are not leaked via directory listings or searches.

### 3.2 RE2 Regex Engine (`src/regex.ts`)
- Uses `@adguard/re2-wasm` (`RE2`) with `u` flag and `g`/`i` as needed.
- Always frees the WASM embind wrapper (`regex.wrapper?.delete?.()`) inside `try/finally` blocks to prevent leaking the fixed 16 MiB WASM heap.
- Translates RE2's code-point indices to JS UTF-16 offsets when performing `patch_file` regex replacements so astral/emoji characters are never split.
- Syntax errors or unsupported backtracking constructs (lookaround, backreferences) throw `ToolError('INVALID_ARGUMENT', ...)` rather than falling back to V8 `RegExp`.

### 3.3 Atomic Write (`src/fs-atomic.ts`)
- Used by `write_file`, `patch_file`, `insert_lines`, and `replace_lines`.
- For non-existent files: `writeFile(target, content, { encoding: 'utf-8', flag: 'wx' })` fails closed if a symlink appears between check and write.
- For existing files: writes to `${target}.${randomHex}.tmp`, copies existing file mode (`stat.mode & 0o7777` via `chmod` on POSIX / best-effort on Windows), and atomically swaps via `rename(tmp, target)`. Cleans up `tmp` on error.

### 3.4 Output Shaping & Secret Redaction (`src/output-shaping.ts`)
- **Shaping (`run_command`):** Strips ANSI escape sequences, normalizes `\r\n`, collapses 3+ identical consecutive lines, and if output exceeds `20,000` chars (configurable), emits head (`14,000`) + tail (`6,000`) and saves raw output (up to 8 MiB, keeping latest 20 files, mode `0600`) to `spillDir`.
- **Spill read-only access:** `Sandbox` admits read-only operations (`read_file`, `head_file`, `tail_file`, `grep`, `file_info`) on files inside the configured `spillDir` (subject to sensitive checks) without allowing writes there.
- **Redaction:** Replaces server secrets (`config.apiKey`, `config.urlApiKey`) and high-confidence secret formats (Bearer headers, PEM private key blocks, `AKIA...`, `ghp_`/`github_pat_`, `sk-...`) with `[REDACTED]` in `run_command` output, tool error messages (`errorResponse`), and `get_env_var` values for sensitive variable names (`SECRET`, `TOKEN`, `PASSWORD`, `API_KEY`, `PRIVATE_KEY`, `CREDENTIAL`).

### 3.5 Shell Whitelist Mode (`src/shell-whitelist.ts`)
- Enabled when `config.shellMode === 'whitelist'`.
- Parses command string into `[bin, ...args]` without invoking any shell; rejects unquoted `; & | $ < > \n`.
- Checks `bin` (and optional subcommand allowlist) against platform-aware inspection defaults + user additions (`--shell-allow` / `--shell-allow-file`).
- Enforces read-only `git` forms when `git` is listed with subcommands, blocks `git ls-remote` extra repository arguments (`ext::` risk), and blocks command arguments resolving to sensitive or denied paths via `Sandbox` + `SensitiveMatcher`.
- Executes directly via `execFile` (through `PlatformAdapter.run` / `CommandSpec`) respecting timeout, process-tree cleanup, and `maxOutput`.
