import {spawn} from 'node:child_process';

/**
 * Run a command, streaming lines to `onLine`.
 * Resolves with {code, output, stdout}: `output` is the last 200 KB of combined output.
 */
export function run(cmd, args, {cwd, env, timeout = 30 * 60 * 1000, onLine = () => {}} = {}) {
  return new Promise(resolve => {
    let output = '', stdout = '', buffer = '', done = false;
    const child = spawn(cmd, args, {cwd, env, shell: false, windowsHide: true});
    const finish = code => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (buffer) onLine(buffer);
      resolve({code, output, stdout});
    };
    const timer = setTimeout(() => { child.kill(); finish(-1); }, timeout);
    const take = (chunk, isStdout) => {
      const text = chunk.toString();
      if (isStdout) stdout += text;
      output = (output + text).slice(-200_000);
      buffer += text;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      lines.forEach(onLine);
    };
    child.stdout.on('data', c => take(c, true));
    child.stderr.on('data', c => take(c, false));
    child.on('error', e => { output += String(e); finish(-1); });
    child.on('close', finish);
  });
}

/** Run git and return trimmed stdout, throwing on failure. */
export async function git(args, cwd) {
  const r = await run('git', args, {cwd});
  if (r.code !== 0) throw Error(`git ${args.join(' ')} failed: ${r.output.slice(-500)}`);
  return r.stdout.trim();
}
