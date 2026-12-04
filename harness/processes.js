import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { poll } from './fixtures.js';
export async function startReplica({script='src/server.js',env={}}={}) {
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, PORT: '0', ...env }, stdio: ['ignore','pipe','pipe']
  });
  let output = '', failure;
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  child.on('error', error => { failure = error; });
  try {
    const port = await poll(() => {
      if (failure) throw failure;
      if (child.exitCode !== null) throw new Error('Replica exited: ' + output);
      return /API listening (\d+)/.exec(output)?.[1];
    });
    const url = 'http://127.0.0.1:' + port;
    await poll(async () => {
      try { return (await fetch(url + '/ready', { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; }
    });
    return { child, url, output: () => output };
  } catch (error) { child.kill('SIGKILL'); throw error; }
}
export async function stopReplica(replica, signal = 'SIGTERM') {
  if (replica.child.exitCode !== null || replica.child.signalCode !== null) return;
  const exited = once(replica.child, 'exit');
  replica.child.kill(signal);
  let timer;
  try {
    await Promise.race([exited, new Promise((_,reject) => {
      timer = setTimeout(() => { replica.child.kill('SIGKILL'); reject(new Error('Replica shutdown timed out')); }, 10000);
    })]);
  } finally { clearTimeout(timer); }
}
export async function runNode(args, env = process.env) {
  const child = spawn(process.execPath, args, { env, stdio: 'inherit' });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error('Command failed: node ' + args.join(' ') + ' (exit ' + code + ')');
}
