const { getPackageJson, writeJson, fail, printHeader } = require('./lib');

function parseNumber(input, flagName) {
  if (!/^\d+$/.test(input)) {
    fail(`Invalid value for ${flagName}: ${input}. Expected a non-negative integer.`);
  }
  return Number.parseInt(input, 10);
}

function parseSemver(version) {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) {
    fail(`package.json version must be strict semver (x.y.z). Current value: ${version}`);
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10)
  };
}

function normalizeFlag(rawFlag) {
  if (!rawFlag) {
    return '';
  }
  return rawFlag.endsWith(':') ? rawFlag.slice(0, -1) : rawFlag;
}

function main() {
  printHeader('Bump Version');

  const { packageJsonPath, data } = getPackageJson();
  const current = parseSemver(data.version);

  const args = process.argv.slice(2);
  const flag = normalizeFlag(args[0] || '');
  const valueArg = args[1];

  const validFlags = new Set(['', '-major', '-minor', '-patch']);
  if (!validFlags.has(flag)) {
    fail('Usage: bump-version [-major|-minor|-patch] [value]');
  }

  let next = { ...current };

  if (flag === '') {
    next.patch += 1;
  } else if (flag === '-major') {
    if (typeof valueArg === 'undefined') {
      next.major += 1;
    } else {
      next.major = parseNumber(valueArg, '-major');
    }
    next.minor = 0;
    next.patch = 0;
  } else if (flag === '-minor') {
    if (typeof valueArg === 'undefined') {
      next.minor += 1;
    } else {
      next.minor = parseNumber(valueArg, '-minor');
    }
    next.patch = 0;
  } else if (flag === '-patch') {
    if (typeof valueArg === 'undefined') {
      next.patch += 1;
    } else {
      next.patch = parseNumber(valueArg, '-patch');
    }
  }

  if (args.length > 2) {
    fail('Too many arguments. Usage: bump-version [-major|-minor|-patch] [value]');
  }

  const newVersion = `${next.major}.${next.minor}.${next.patch}`;
  data.version = newVersion;
  writeJson(packageJsonPath, data);

  console.log(`Version updated: ${current.major}.${current.minor}.${current.patch} -> ${newVersion}`);
}

main();
