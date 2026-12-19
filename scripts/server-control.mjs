#!/usr/bin/env node
/**
 * Cross-platform background server control (replaces the old bash/nohup/kill
 * npm scripts). Works on macOS, Linux, WSL and native Windows.
 *
 *   node scripts/server-control.mjs start [-- extra server args]
 *   node scripts/server-control.mjs stop | restart | status | logs
 */
import { spawn } from 'node:child_process';
import { existsSync, openSync, readFileSync, rmSync, writeFileSync, statSync, createReadStream, watchFile } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pidFile = join(root, '.server.pid');
const logFile = join(root, 'server.log');
const entry = join(root, 'dist', 'index.js');

function readPid() {
  if (!existsSync(pidFile)) return undefined;
  const pid = Number(readFileSync(pidFile, 'utf-8').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function start(extraArgs) {
  const pid = readPid();
  if (pid && isRunning(pid)) {
    console.log(`⚠️ Server already running (PID: ${pid})`);
    return;
  }
  if (!existsSync(entry)) {
    console.error('❌ dist/index.js not found. Run `npm run build` first.');
    process.exitCode = 1;
    return;
  }
  const out = openSync(logFile, 'a');
  const child = spawn(process.execPath, [entry, '--transport', 'http', ...extraArgs], {
    cwd: root,
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  child.unref();
  writeFileSync(pidFile, String(child.pid));
  console.log(`🚀 Server started in background (PID: ${child.pid}). Logs: ${logFile}`);
}

async function stop() {
  const pid = readPid();
  if (!pid || !isRunning(pid)) {
    rmSync(pidFile, { force: true });
    console.log('⚠️ No running server found');
    return;
  }
  process.kill(pid); // SIGTERM on POSIX, TerminateProcess on Windows
  for (let i = 0; i < 50 && isRunning(pid); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  rmSync(pidFile, { force: true });
  console.log('🛑 Server stopped');
}

function status() {
  const pid = readPid();
  if (pid && isRunning(pid)) {
    console.log(`✅ Server is running (PID: ${pid})`);
  } else {
    console.log('⭕ Server is stopped');
  }
}

function logs() {
  if (!existsSync(logFile)) writeFileSync(logFile, '');
  let position = 0;
  const pump = () => {
    const size = statSync(logFile).size;
    if (size < position) position = 0; // truncated
    if (size > position) {
      createReadStream(logFile, { start: position, end: size - 1 }).pipe(process.stdout, { end: false });
      position = size;
    }
  };
  pump();
  watchFile(logFile, { interval: 500 }, pump);
}

const [command, ...rest] = process.argv.slice(2);
const extra = rest[0] === '--' ? rest.slice(1) : rest;

switch (command) {
  case 'start':
    start(extra);
    break;
  case 'stop':
    await stop();
    break;
  case 'restart':
    await stop();
    start(extra);
    break;
  case 'status':
    status();
    break;
  case 'logs':
    logs();
    break;
  default:
    console.error('Usage: server-control.mjs <start|stop|restart|status|logs> [-- server args]');
    process.exitCode = 1;
}
