const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const rootDir = path.resolve(__dirname, '..');

function run(command, args, options = {}) {
  const stdio = options.quiet ? 'pipe' : 'inherit';
  const env = { ...process.env, ...(options.env || {}) };
  const result = process.platform === 'win32'
    ? runWindows(command, args, stdio, env)
    : cp.spawnSync(command, args, {
      cwd: rootDir,
      stdio,
      shell: false,
      env
    });

  if (result.error) {
    if (!options.quiet) {
      console.error(result.error.message);
    }
    return 1;
  }

  if (typeof result.status === 'number') {
    return result.status;
  }

  return 1;
}

function runWindows(command, args, stdio, env) {
  const resolvedCommand = resolveWindowsCommand(command);
  return cp.spawnSync('cmd.exe', ['/d', '/s', '/c', resolvedCommand, ...args], {
    cwd: rootDir,
    stdio,
    shell: false,
    env
  });
}

function resolveWindowsCommand(command) {
  const map = {
    npm: 'npm.cmd',
    npx: 'npx.cmd',
    code: 'code.cmd'
  };

  return map[command] || command;
}

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function getPackageJson() {
  const packageJsonPath = path.join(rootDir, 'package.json');
  const data = readJson(packageJsonPath);
  return { packageJsonPath, data };
}

function findVsixFiles() {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.vsix'))
    .map((entry) => {
      const fullPath = path.join(rootDir, entry.name);
      const stat = fs.statSync(fullPath);
      return {
        fullPath,
        mtimeMs: stat.mtimeMs
      };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  return files;
}

function getLatestVsix() {
  const files = findVsixFiles();
  return files.length > 0 ? files[0].fullPath : null;
}

function ensureVsixExists() {
  const latest = getLatestVsix();
  if (!latest) {
    fail('No .vsix file found in repository root. Run build.cmd or build.sh first.');
  }
  return latest;
}

function commandExists(command) {
  const checker = process.platform === 'win32' ? 'where' : 'which';
  const status = run(checker, [command], { quiet: true });
  return status === 0;
}

function printHeader(title) {
  console.log(`\n=== ${title} ===`);
}

module.exports = {
  rootDir,
  run,
  fail,
  readJson,
  writeJson,
  getPackageJson,
  findVsixFiles,
  getLatestVsix,
  ensureVsixExists,
  commandExists,
  printHeader
};
