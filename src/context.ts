import { loadConfig, type ServerConfig } from './config.js';
import { createAuditLogger, type AuditLogger } from './audit-log.js';
import { createOAuthServer, type OAuthServer } from './oauth.js';
import { createSecretRedactor, type SecretRedactor } from './output-shaping.js';
import { createPlatformAdapter } from './platform/index.js';
import type { PlatformAdapter, RunOptions } from './platform/types.js';
import { createProcessManager, type ProcessManager } from './process-manager.js';
import { createRootsWatcher, loadRootsFile, type RootsWatcher } from './roots-watcher.js';
import { createSandbox, type Sandbox } from './safety.js';
import { createSensitiveMatcher } from './sensitive.js';
import { buildShellWhitelist, type WhitelistMap } from './shell-whitelist.js';
import { createTempTokenStore, type TempTokenStore } from './temp-tokens.js';
import { existsSync } from 'node:fs';
import { log } from './logger.js';

/** Everything a tool needs: the platform adapter, the path sandbox, redactor, OAuth, and config. */
export interface ToolContext {
  adapter: PlatformAdapter;
  sandbox: Sandbox;
  config: ServerConfig;
  redactor?: SecretRedactor;
  shellWhitelist?: WhitelistMap;
  oauth?: OAuthServer;
  tempTokens?: TempTokenStore;
  auditLogger?: AuditLogger;
  processManager?: ProcessManager;
  rootsWatcher?: RootsWatcher;
  /** Actual bound HTTP listening port (set by startHttpServer once listening). */
  activeHttpPort?: number;
  /** Release resources (stop roots file watcher, terminate background processes). */
  dispose?: () => void;
}

export interface ToolContextOptions {
  adapter?: PlatformAdapter;
  config?: Partial<ServerConfig>;
}

export function createToolContext(options: ToolContextOptions = {}): ToolContext {
  const adapter = options.adapter ?? createPlatformAdapter();
  const config: ServerConfig = {
    ...loadConfig({ values: {}, positionals: [] }, process.env, adapter),
    ...options.config,
  };
  if (config.readOnly) {
    config.shellEnabled = false;
  }

  const oauth =
    config.oauthEnabled && !config.noAuth && config.transport === 'http'
      ? createOAuthServer({
          dataDir: config.oauthDataDir ?? adapter.path.join(adapter.info.homeDir, '.local-mcp-server', 'oauth'),
          publicOrigin: config.publicOrigin,
          passphrase: config.oauthPassphrase,
          customCallbacks: config.oauthCallbacks,
          rotateTokenOnStart: config.oauthRotateToken,
          rotatePassphraseOnStart: config.oauthRotatePassphrase,
        })
      : undefined;

  const defaultTempTokensPath = adapter.path.join(adapter.info.homeDir, '.local-mcp-server', 'temp-tokens.json');
  const tempTokensPath = config.tempTokensFile ?? (config.transport === 'http' && !config.noAuth ? defaultTempTokensPath : undefined);
  const tempTokens =
    tempTokensPath && config.transport === 'http' && !config.noAuth
      ? createTempTokenStore({ filePath: tempTokensPath })
      : undefined;

  const auditLogger = config.auditLogFile
    ? createAuditLogger({
        filePath: config.auditLogFile,
        maxBytes: (config.auditLogMaxMb ?? 16) * 1024 * 1024,
      })
    : undefined;

  const protectedInternalPaths = [
    ...(oauth ? [oauth.dataDir] : []),
    ...(tempTokens ? [tempTokens.filePath] : []),
    ...(auditLogger ? [auditLogger.filePath, `${auditLogger.filePath}.1`] : []),
  ];
  const baseDeniedPaths = [...new Set([...config.deniedPaths, ...protectedInternalPaths])];

  let initialRoots = [...config.allowedRoots];
  let initialDenied = [...baseDeniedPaths];

  if (config.rootsFile) {
    // Always block AI from editing the roots config file itself
    initialDenied = [...new Set([...initialDenied, config.rootsFile])];
    if (existsSync(config.rootsFile)) {
      try {
        const fileData = loadRootsFile(config.rootsFile, adapter);
        const explicitRoots = config.explicitAllowedRoots ?? [];
        const mergedRoots = [...new Set([...explicitRoots, ...fileData.allowedRoots])];
        if (mergedRoots.length) initialRoots = mergedRoots;
        initialDenied = [...new Set([...initialDenied, ...fileData.deniedPaths])];
      } catch (err) {
        log(
          `⚠️  Failed to load roots file (${config.rootsFile}): ${err instanceof Error ? err.message : String(err)}. Using startup roots.`
        );
      }
    } else {
      log(`⚠️  Roots file does not exist yet (${config.rootsFile}); watching for creation.`);
    }
    config.allowedRoots = initialRoots;
    config.deniedPaths = initialDenied;
  }

  const sensitiveMatcher = createSensitiveMatcher({
    enabled: config.secretDenylistEnabled ?? true,
    allowPatterns: config.allowedSensitivePatterns,
  });
  const sandbox = createSandbox(adapter, initialRoots, initialDenied, {
    sensitiveMatcher,
    readOnlyExtraDirs: config.spillDir ? [config.spillDir] : [],
    readOnly: Boolean(config.readOnly),
  });

  const rootsWatcher = config.rootsFile
    ? createRootsWatcher({
        filePath: config.rootsFile,
        adapter,
        baseRoots: config.explicitAllowedRoots ?? [],
        baseDeniedPaths,
        fallbackRoot: adapter.path.resolve(adapter.normalizeInputPath(adapter.info.homeDir)),
        onUpdate(newRoots, newDenied) {
          sandbox.updateRules(newRoots, newDenied);
          config.allowedRoots = newRoots;
          config.deniedPaths = newDenied;
        },
      })
    : undefined;

  const processManager = createProcessManager();
  const redactor = createSecretRedactor({
    enabled: config.redactSecrets ?? true,
    explicitSecrets: () => [config.apiKey, config.urlApiKey, ...(oauth ? oauth.activeSecrets() : [])],
  });
  const shellWhitelist =
    config.shellMode === 'whitelist'
      ? buildShellWhitelist(adapter.kind, config.shellAllowEntries, config.shellAllowFile)
      : undefined;

  const dispose = () => {
    rootsWatcher?.close();
    processManager.dispose();
  };

  return {
    adapter,
    config,
    sandbox,
    redactor,
    shellWhitelist,
    oauth,
    tempTokens,
    auditLogger,
    processManager,
    rootsWatcher,
    dispose,
  };
}

/** Default process limits for commands spawned by tools. */
export function runOptions(ctx: ToolContext, timeout?: number): RunOptions {
  return {
    timeout: Math.min(timeout ?? ctx.config.commandTimeout, 120_000),
    maxBuffer: ctx.config.maxOutput,
  };
}
