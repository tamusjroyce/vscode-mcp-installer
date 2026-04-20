const {
  run,
  fail,
  getPackageJson,
  commandExists,
  printHeader
} = require('./lib');

function main() {
  printHeader('Configure');

  if (!commandExists('npm')) {
    fail('npm is required but was not found on PATH.');
  }

  const { data } = getPackageJson();
  if (!data.publisher || String(data.publisher).trim() === '') {
    console.warn('Warning: package.json does not have a real publisher value yet. Build can still run with placeholder publisher.');
  }

  let code = run('npm', ['install']);
  if (code !== 0) {
    fail('npm install failed.', code);
  }

  code = run('npm', ['run', 'compile']);
  if (code !== 0) {
    fail('npm run compile failed.', code);
  }

  console.log('Configure completed successfully.');
}

main();
