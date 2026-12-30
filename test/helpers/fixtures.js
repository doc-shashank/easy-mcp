'use strict';

const fs = require('node:fs');
const path = require('node:path');

function writeCliFixtures(dir) {
  const oneshotScript = path.join(dir, 'oneshot-cli.js');
  fs.writeFileSync(oneshotScript, [
    "'use strict';",
    "const args = process.argv.slice(2);",
    "if (args[0] === 'fail') { console.error('INTENTIONAL_FAILURE'); process.exit(2); }",
    "if (args[0] === 'cwd') { console.log(process.cwd()); process.exit(0); }",
    "if (args[0] === 'envcheck') { console.log('SECRET=' + (process.env.EASY_MCP_TOKEN || 'SCRUBBED')); process.exit(0); }",
    "if (args[0] === 'stdin') {",
    "  let buf = '';",
    "  process.stdin.setEncoding('utf8');",
    "  process.stdin.on('data', d => { buf += d; });",
    "  process.stdin.on('end', () => { console.log('STDIN:' + buf.trim()); process.exit(0); });",
    "  return;",
    "}",
    "console.log('ARGS:' + JSON.stringify(args));"
  ].join('\n'), 'utf8');

  const replScript = path.join(dir, 'repl-cli.js');
  fs.writeFileSync(replScript, [
    "'use strict';",
    "const readline = require('readline');",
    "const usePrompt = !process.argv.includes('--no-prompt');",
    "const store = new Map();",
    "process.stdout.write('MOCK_REPL_READY\\n');",
    "if (usePrompt) process.stdout.write('mock> ');",
    "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "rl.on('line', (line) => {",
    "  const trimmed = line.trim();",
    "  if (trimmed === 'exit' || trimmed === 'quit') {",
    "    process.stdout.write('BYE\\n');",
    "    process.exit(0);",
    "  }",
    "  if (trimmed === 'crash') {",
    "    process.stderr.write('BOOM_CRASH\\n');",
    "    process.exit(9);",
    "  }",
    "  if (trimmed.startsWith('secret ')) {",
    "    process.stdout.write('TOKEN=' + trimmed.slice(7) + '\\n');",
    "  } else if (trimmed.startsWith('silent ')) {",
    "    const [, k, v] = trimmed.split(' ');",
    "    store.set(k, v);",
    "    return;",
    "  } else if (trimmed.startsWith('set ')) {",
    "    const [, k, v] = trimmed.split(' ');",
    "    store.set(k, v);",
    "    process.stdout.write('OK ' + k + '=' + v + '\\n');",
    "  } else if (trimmed.startsWith('get ')) {",
    "    const k = trimmed.slice(4).trim();",
    "    process.stdout.write('VAL:' + (store.has(k) ? store.get(k) : 'UNDEF') + '\\n');",
    "  } else if (trimmed === 'pid') {",
    "    process.stdout.write('PID:' + process.pid + '\\n');",
    "  } else if (trimmed) {",
    "    process.stdout.write('ECHO:' + trimmed + '\\n');",
    "  }",
    "  if (usePrompt) process.stdout.write('mock> ');",
    "});"
  ].join('\n'), 'utf8');

  const streamingOneshotScript = path.join(dir, 'stream-oneshot.js');
  fs.writeFileSync(streamingOneshotScript, [
    "'use strict';",
    "let step = 0;",
    "const iv = setInterval(() => {",
    "  step++;",
    "  console.log('PROGRESS_LINE_' + step);",
    "  if (step >= 4) {",
    "    clearInterval(iv);",
    "    console.log('STREAM_DONE');",
    "    process.exit(0);",
    "  }",
    "}, 100);"
  ].join('\n'), 'utf8');

  const slowStdinScript = path.join(dir, 'slow-stdin.js');
  fs.writeFileSync(slowStdinScript, [
    "'use strict';",
    "let buf = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', d => { buf += d; });",
    "process.stdin.on('end', () => {",
    "  console.log('GOT:' + buf.trim());",
    "  setTimeout(() => { console.log('DONE'); process.exit(0); }, 2500);",
    "});"
  ].join('\n'), 'utf8');

  const slowStreamScript = path.join(dir, 'slow-stream.js');
  fs.writeFileSync(slowStreamScript, [
    "'use strict';",
    "let n = 0;",
    "const iv = setInterval(() => {",
    "  n++;",
    "  console.log('TICK_' + n);",
    "  if (n >= 40) { clearInterval(iv); process.exit(0); }",
    "}, 80);"
  ].join('\n'), 'utf8');

  const hangReplScript = path.join(dir, 'hang-repl.js');
  fs.writeFileSync(hangReplScript, [
    "'use strict';",
    "const readline = require('readline');",
    "process.stdout.write('READY\\nmock> ');",
    "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "rl.on('line', (line) => {",
    "  if (line.trim() === 'hang') {",
    "    process.stdout.write('HANGING_NOW\\n');",
    "    setInterval(() => {}, 1000);",
    "  }",
    "});"
  ].join('\n'), 'utf8');

  return {
    oneshotScript,
    replScript,
    streamingOneshotScript,
    slowStdinScript,
    slowStreamScript,
    hangReplScript
  };
}

/**
 * Creates a cross-platform mock CLI binary (.cmd on Windows, #!/bin/sh on POSIX)
 * that prints `<tag>:<JSON argv>` and exits 0.
 */
function writeMockToolBinary(dir, baseName, tag = 'MOCK_ARGS', { noPosixExt = false } = {}) {
  const filePath = path.join(dir, process.platform === 'win32' ? `${baseName}.cmd` : (noPosixExt ? baseName : `${baseName}.sh`));
  if (process.platform === 'win32') {
    fs.writeFileSync(
      filePath,
      `@echo off\r\n"${process.execPath}" -e "console.log('${tag}:' + JSON.stringify(process.argv.slice(1)))" -- %*\r\n`,
      'utf8'
    );
  } else {
    fs.writeFileSync(
      filePath,
      `#!/bin/sh\nexec "${process.execPath}" -e "console.log('${tag}:' + JSON.stringify(process.argv.slice(1)))" -- "$@"\n`,
      'utf8'
    );
    fs.chmodSync(filePath, 0o755);
  }
  return filePath;
}

module.exports = {
  writeCliFixtures,
  writeMockToolBinary
};
