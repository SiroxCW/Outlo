import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  ipcMain,
  MessageChannelMain,
  utilityProcess,
  type UtilityProcess,
} from 'electron';
import { CORE_PORT, CORE_PORT_REQUEST, type HostRequests, type HostServices } from '@shared/api';
import { createClient, createServer, type Endpoint, type Handlers } from '@shared/rpc';
import { createLog } from '@shared/log';
import corePath from '../core/index?modulePath';
import { logCoreOutput } from './logging';
import { isTrustedSender } from './renderer-site';

const log = createLog('core-process');

let core: UtilityProcess | undefined;
let host: ReturnType<typeof createClient<HostRequests>> | undefined;
let services: Handlers<HostServices> | undefined;
let demo = false;
let quitting = false;

// The demo and the real mail live in two databases, so they can never mix.
const databaseOf = (inDemo: boolean) =>
  join(app.getPath('userData'), inDemo ? 'demo.db' : 'mail.db');

function fork(): void {
  mkdirSync(app.getPath('userData'), { recursive: true });
  const child = utilityProcess.fork(corePath, [], {
    serviceName: 'Outlo Mail Core',
    // Its output carries its log lines, which the main process writes to the log file.
    stdio: 'pipe',
    env: {
      ...process.env,
      OUTLO_DATABASE: databaseOf(demo),
      OUTLO_DEMO: demo ? '1' : '0',
    },
  });
  logCoreOutput(child);
  log.info('Started the core', { demo });
  child.on('exit', (code) => {
    if (core !== child) return;
    core = undefined;
    host = undefined;
    if (!quitting) log.error('The core ended unexpectedly', { code });
  });

  // A line of its own for the main process, for the requests the UI is not allowed to send.
  const hostChannel = new MessageChannelMain();
  child.postMessage('host', [hostChannel.port1]);
  host = createClient<HostRequests>(toEndpoint(hostChannel.port2));

  // And one in the other direction, on which the core asks for access tokens. The demo has
  // no real accounts and gets none.
  if (services && !demo) {
    const serviceChannel = new MessageChannelMain();
    createServer<HostServices, Record<string, never>>(services).connect(
      toEndpoint(serviceChannel.port2),
    );
    child.postMessage('services', [serviceChannel.port1]);
  }
  core = child;
}

function toEndpoint(port: Electron.MessagePortMain): Endpoint {
  port.start();
  return {
    post: (message) => port.postMessage(message),
    listen: (handler) => port.on('message', (event) => handler(event.data)),
    onClose: (handler) => port.on('close', handler),
  };
}

export function startCore(options: { demo: boolean; services: Handlers<HostServices> }): void {
  demo = options.demo;
  services = options.services;
  app.once('before-quit', () => (quitting = true));
  fork();

  // The UI asks for a line to the core on every page load. Both ends get one port of a new channel.
  ipcMain.on(CORE_PORT_REQUEST, (event) => {
    if (!core || !isTrustedSender(event)) return;
    const { port1, port2 } = new MessageChannelMain();
    core.postMessage('ui', [port1]);
    event.sender.postMessage(CORE_PORT, null, [port2]);
  });
}

export function isDemoSession(): boolean {
  return demo;
}

async function stop(): Promise<void> {
  const old = core;
  core = undefined;
  host = undefined;
  if (!old) return;
  await new Promise<void>((resolve) => {
    old.once('exit', () => resolve());
    old.kill();
  });
}

// Starts the core again on the given database. The windows reload to reconnect.
function restart(nextDemo: boolean): void {
  demo = nextDemo;
  fork();
  for (const window of BrowserWindow.getAllWindows()) window.webContents.reload();
}

// Stops the core and starts it again on the other database.
export async function setDemoSession(next: boolean): Promise<void> {
  if (next === demo) return;
  await stop();
  restart(next);
}

// Stops the core, deletes both databases and runs clear meanwhile, then starts afresh on an
// empty database of real mail.
export async function resetCore(clear: () => Promise<void>): Promise<void> {
  await stop();
  try {
    for (const database of [databaseOf(false), databaseOf(true)]) {
      for (const suffix of ['', '-wal', '-shm', '-journal'])
        rmSync(database + suffix, { force: true });
    }
    await clear();
  } finally {
    restart(false);
  }
}

export function requestCore<Method extends keyof HostRequests & string>(
  method: Method,
  params: HostRequests[Method]['params'],
): Promise<HostRequests[Method]['result']> {
  if (!host) return Promise.reject(new Error('The core process is not running'));
  return host.request(method, params);
}
