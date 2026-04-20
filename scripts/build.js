const path = require('path');
const {
  run,
  fail,
  getPackageJson,
  getLatestVsix,
  printHeader
} = require('./lib');

function main() {
  printHeader('Build VSIX');

  const { data } = getPackageJson();
  if (!data.publisher || String(data.publisher).trim() === '') {
    fail('package.json is missing publisher. Set a publisher value before building VSIX.');
  }

  let code = run('npm', ['run', 'compile']);
  if (code !== 0) {
    fail('Compilation failed.', code);
  }

  code = run('npx', ['@vscode/vsce', 'package', '--allow-missing-repository', '--skip-license']);
  if (code !== 0) {
    fail('VSIX packaging failed.', code);
  }

  const latest = getLatestVsix();
  if (!latest) {
    fail('Build succeeded but no VSIX artifact was found in the repository root.');
  }

  console.log(`VSIX created: ${path.basename(latest)}`);
}

main();
