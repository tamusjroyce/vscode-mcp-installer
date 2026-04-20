const {
  run,
  fail,
  ensureVsixExists,
  commandExists,
  printHeader
} = require('./lib');

function main() {
  printHeader('Install VSIX');

  if (!commandExists('code')) {
    fail('VS Code CLI `code` was not found on PATH. In VS Code run: "Shell Command: Install \'code\' command in PATH" and try again.');
  }

  const vsix = ensureVsixExists();
  const code = run('code', ['--install-extension', vsix, '--force']);
  if (code !== 0) {
    fail('Failed to install VSIX using VS Code CLI.', code);
  }

  console.log(`Installed extension from: ${vsix}`);
}

main();
