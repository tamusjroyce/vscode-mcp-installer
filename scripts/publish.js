const fs = require('fs');
const path = require('path');
const readline = require('readline');
const {
  rootDir,
  run,
  fail,
  getPackageJson,
  writeJson,
  ensureVsixExists,
  printHeader
} = require('./lib');

const configPath = path.join(rootDir, '.vscode', 'publish.config.json');

function ensureConfigDir() {
  const configDir = path.dirname(configPath);
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
}

function readConfig() {
  if (!fs.existsSync(configPath)) {
    return {};
  }
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    fail(`Failed to parse ${configPath}: ${error.message}`);
  }
}

async function askQuestion(rl, label, defaultValue) {
  const suffix = defaultValue ? ` [${defaultValue}]` : '';
  const answer = await new Promise((resolve) => {
    rl.question(`${label}${suffix}: `, resolve);
  });
  const trimmed = answer.trim();
  return trimmed || defaultValue || '';
}

function normalizeTarget(target) {
  const v = target.toLowerCase();
  if (v === 'microsoft' || v === 'ms' || v === 'marketplace') {
    return 'microsoft';
  }
  if (v === 'openvsx' || v === 'open-vsx' || v === 'ovsx') {
    return 'openvsx';
  }
  if (v === 'both') {
    return 'both';
  }
  return '';
}

function parseCliTarget(args) {
  const index = args.findIndex((arg) => arg === '--target');
  if (index < 0) {
    return '';
  }

  const rawTarget = args[index + 1];
  if (!rawTarget) {
    fail('Missing value for --target. Use microsoft, openvsx, or both.');
  }

  const normalized = normalizeTarget(rawTarget);
  if (!normalized) {
    fail(`Invalid --target value: ${rawTarget}. Use microsoft, openvsx, or both.`);
  }

  return normalized;
}

function hasFlag(args, flag) {
  return args.includes(flag);
}

function normalizeCachedSettings(existing, packagePublisher) {
  if (!existing || typeof existing !== 'object') {
    return null;
  }

  const publisher = String(existing.publisher || packagePublisher || '').trim();
  const target = normalizeTarget(String(existing.target || ''));
  const autoBuild = Boolean(existing.autoBuild);

  if (!publisher || !target) {
    return null;
  }

  return { publisher, target, autoBuild };
}

async function gatherSettings(existing) {
  const { data } = getPackageJson();
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  try {
    const publisher = await askQuestion(rl, 'Publisher', existing.publisher || data.publisher || '');
    const targetInput = await askQuestion(rl, 'Publish target (microsoft/openvsx/both)', existing.target || 'both');
    const target = normalizeTarget(targetInput);
    if (!target) {
      fail('Invalid publish target. Use microsoft, openvsx, or both.');
    }

    const autoBuildInput = await askQuestion(rl, 'Auto build VSIX before publish? (y/n)', existing.autoBuild ? 'y' : 'n');
    const autoBuild = /^y(es)?$/i.test(autoBuildInput);

    return {
      publisher,
      target,
      autoBuild
    };
  } finally {
    rl.close();
  }
}

function requireToken(envName, targetName) {
  if (!process.env[envName] || process.env[envName].trim() === '') {
    fail(`Missing ${envName}. Set it in your environment before publishing to ${targetName}.`);
  }
}

function publishMicrosoft(vsixPath) {
  requireToken('VSCE_PAT', 'Visual Studio Marketplace');
  const code = run('npx', ['@vscode/vsce', 'publish', '--allow-missing-repository', '--skip-license', '--packagePath', vsixPath, '-p', process.env.VSCE_PAT]);
  if (code !== 0) {
    fail('Publishing to Visual Studio Marketplace failed.', code);
  }
}

function publishOpenVsx(vsixPath) {
  requireToken('OVSX_PAT', 'Open VSX');
  const code = run('npx', ['ovsx', 'publish', vsixPath, '-p', process.env.OVSX_PAT]);
  if (code !== 0) {
    fail('Publishing to Open VSX failed.', code);
  }
}

function shouldPublish(target, candidate) {
  return target === 'both' || target === candidate;
}

async function main() {
  printHeader('Publish Extension');

  const args = process.argv.slice(2);
  const existing = readConfig();
  const cliTarget = parseCliTarget(args);
  const forceReconfigure = hasFlag(args, '--reconfigure');
  const { data: packageJson } = getPackageJson();
  const cached = normalizeCachedSettings(existing, packageJson.publisher);

  let settings;
  if (cached && !forceReconfigure) {
    settings = cached;
    console.log(`Using cached publish config from: ${configPath}`);
    console.log('Use --reconfigure to update cached publish settings.');
  } else {
    if (!process.stdin.isTTY && !cached) {
      fail(`No publish config found and stdin is non-interactive. Run publish once interactively to create ${configPath}.`);
    }
    settings = await gatherSettings(cached || {});
  }

  if (!settings.publisher) {
    fail('Publisher is required.');
  }

  const effectiveTarget = cliTarget || settings.target;

  const { packageJsonPath, data } = getPackageJson();
  if (data.publisher !== settings.publisher) {
    data.publisher = settings.publisher;
    writeJson(packageJsonPath, data);
    console.log(`Updated package.json publisher to: ${settings.publisher}`);
  }

  ensureConfigDir();
  writeJson(configPath, {
    publisher: settings.publisher,
    target: settings.target,
    autoBuild: settings.autoBuild
  });
  console.log(`Saved publish config: ${configPath}`);

  if (settings.autoBuild) {
    const buildCode = run('node', ['scripts/build.js']);
    if (buildCode !== 0) {
      fail('Build failed before publish.', buildCode);
    }
  }

  const vsixPath = ensureVsixExists();
  console.log(`Using VSIX: ${vsixPath}`);

  if (shouldPublish(effectiveTarget, 'microsoft')) {
    publishMicrosoft(vsixPath);
    console.log('Published to Visual Studio Marketplace.');
  }

  if (shouldPublish(effectiveTarget, 'openvsx')) {
    publishOpenVsx(vsixPath);
    console.log('Published to Open VSX.');
  }

  console.log('Publish complete.');
}

main().catch((error) => {
  fail(error && error.message ? error.message : 'Publish failed unexpectedly.');
});
