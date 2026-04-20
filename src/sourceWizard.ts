import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import * as http from 'http';
import * as https from 'https';
import * as childProcess from 'child_process';
import AdmZip = require('adm-zip');

type InstallTarget = 'global' | 'workspace' | 'both' | 'skip';

interface ArtifactScanResult {
  mcpFiles: string[];
  skillsDirs: string[];
  rulesDirs: string[];
}

interface ProcessSummary {
  vsixInstalled: boolean;
  installedMcp: number;
  installedSkills: number;
  installedRules: number;
}

interface PreInstallPlan {
  lines: string[];
}

export async function runSourceWizard(rawInput: string): Promise<void> {
  const input = rawInput.trim();
  const tempDirs: string[] = [];
  const summary: ProcessSummary = {
    vsixInstalled: false,
    installedMcp: 0,
    installedSkills: 0,
    installedRules: 0
  };

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'MCP Installer',
        cancellable: false
      },
      async (progress) => {
        progress.report({ message: 'Resolving source...' });
        const sourcePath = await resolveSourceToPath(input, tempDirs, progress);

        progress.report({ message: 'Pre-install configuration...' });
        await runPreInstallConfiguration();

        if (sourcePath.toLowerCase().endsWith('.vsix')) {
          progress.report({ message: 'Installing VSIX...' });
          await installVsix(sourcePath);
          summary.vsixInstalled = true;
          return;
        }

        let scanRoot = sourcePath;
        const stat = await fs.stat(sourcePath);
        if (stat.isFile() && sourcePath.toLowerCase().endsWith('.zip')) {
          progress.report({ message: 'Extracting ZIP...' });
          scanRoot = await extractZipToTemp(sourcePath, tempDirs);
        }

        progress.report({ message: 'Scanning artifacts...' });
        const scan = await scanForArtifacts(scanRoot);
        await installDetectedArtifacts(scan, summary);
      }
    );

    await showSummary(summary);
  } finally {
    await cleanupTempDirs(tempDirs);
  }
}

async function runPreInstallConfiguration(): Promise<void> {
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: 'Yes, configure security checks/commands',
        value: 'configure'
      },
      {
        label: 'No, continue without pre-install checks',
        value: 'skip'
      },
      {
        label: 'Cancel install',
        value: 'cancel'
      }
    ],
    {
      title: 'Pre-install checks',
      placeHolder: 'Set up any commands or skill prompts to run before installation',
      ignoreFocusOut: true,
      canPickMany: false
    }
  );

  if (!picked || picked.value === 'cancel') {
    throw new Error('Installation cancelled before running pre-install checks.');
  }

  if (picked.value === 'skip') {
    return;
  }

  const plan = await collectPreInstallPlan();
  if (plan.lines.length === 0) {
    return;
  }

  await runPreInstallPlan(plan);
}

async function collectPreInstallPlan(): Promise<PreInstallPlan> {
  const template = [
    '# Enter one pre-install step per line.',
    '# Plain lines are sent to the terminal as commands.',
    '# #skill [command] or /skill [command] opens Copilot Chat with that skill command and current model.',
    '# Example:',
    '# /skill security-audit',
    '# npm audit --production',
    ''
  ].join('\n');

  const doc = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content: template
  });

  await vscode.window.showTextDocument(doc, {
    preview: false,
    preserveFocus: false
  });

  const action = await vscode.window.showInformationMessage(
    'Add pre-install steps in the editor. Use #skill [command] or /skill [command] for skill invocations.',
    'Continue',
    'Skip',
    'Cancel Install'
  );

  if (action === 'Cancel Install') {
    throw new Error('Installation cancelled while entering pre-install checks.');
  }

  if (action !== 'Continue') {
    return { lines: [] };
  }

  const lines = parsePreInstallLines(doc.getText());
  return { lines };
}

function parsePreInstallLines(content: string): string[] {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => {
      if (line.startsWith('#skill ') || line.startsWith('/skill ')) {
        return true;
      }
      return !line.startsWith('#');
    });

  return lines;
}

async function runPreInstallPlan(plan: PreInstallPlan): Promise<void> {
  const terminal = vscode.window.createTerminal({
    name: 'MCP Pre-Install Checks'
  });
  terminal.show(true);

  for (const line of plan.lines) {
    if (isSkillCommand(line)) {
      await dispatchSkillCommand(line);
      continue;
    }
    terminal.sendText(line, true);
  }

  const action = await vscode.window.showInformationMessage(
    'Pre-install steps were dispatched. Continue installation after you verify results.',
    'Continue Install',
    'Cancel Install'
  );

  if (action !== 'Continue Install') {
    throw new Error('Installation cancelled after pre-install checks.');
  }
}

function isSkillCommand(line: string): boolean {
  return line.startsWith('#skill ') || line.startsWith('/skill ');
}

async function dispatchSkillCommand(line: string): Promise<void> {
  const prompt = line.replace(/^([#/]skill\s+)/i, '').trim();
  const commandText = prompt ? `/skill ${prompt}` : '/skill';

  try {
    await vscode.commands.executeCommand('workbench.action.chat.open', commandText);
  } catch {
    await vscode.env.clipboard.writeText(commandText);
    await vscode.window.showWarningMessage(
      'Could not auto-open Copilot Chat for a skill command. The skill command was copied to clipboard.',
      'OK'
    );
  }
}

async function resolveSourceToPath(
  input: string,
  tempDirs: string[],
  progress: vscode.Progress<{ message?: string; increment?: number }>
): Promise<string> {
  if (isHttpUrl(input)) {
    if (isLikelyGitUrl(input)) {
      progress.report({ message: 'Cloning git repository...' });
      return cloneGitRepoToTemp(input, tempDirs);
    }

    progress.report({ message: 'Downloading URL to temp...' });
    const downloaded = await downloadUrlToTempFile(input, tempDirs);

    if (downloaded.toLowerCase().endsWith('.zip')) {
      return downloaded;
    }

    return downloaded;
  }

  const candidate = await resolveLocalPath(input);
  const stat = await fs.stat(candidate);

  if (stat.isDirectory()) {
    return candidate;
  }

  if (stat.isFile()) {
    if (candidate.toLowerCase().endsWith('.zip')) {
      return candidate;
    }
    if (candidate.toLowerCase().endsWith('.vsix')) {
      return candidate;
    }
    return candidate;
  }

  throw new Error('Unsupported source path type.');
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isLikelyGitUrl(value: string): boolean {
  const lower = value.toLowerCase();
  if (lower.endsWith('.git')) {
    return true;
  }

  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    if (!host.includes('github.com') && !host.includes('gitlab.com') && !host.includes('bitbucket.org')) {
      return false;
    }

    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length < 2) {
      return false;
    }

    const last = segments[segments.length - 1].toLowerCase();
    const ext = path.extname(last);
    return ext === '' || ext === '.git';
  } catch {
    return false;
  }
}

async function resolveLocalPath(input: string): Promise<string> {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const absolute = path.isAbsolute(input)
    ? input
    : workspaceRoot
      ? path.resolve(workspaceRoot, input)
      : path.resolve(input);

  try {
    await fs.access(absolute);
    return absolute;
  } catch {
    throw new Error(`Path does not exist: ${absolute}`);
  }
}

async function createTempDir(tempDirs: string[]): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-installer-'));
  tempDirs.push(dir);
  return dir;
}

async function downloadUrlToTempFile(url: string, tempDirs: string[]): Promise<string> {
  const tmpDir = await createTempDir(tempDirs);
  const ext = inferFileExtensionFromUrl(url);
  const target = path.join(tmpDir, `download${ext}`);
  await downloadFile(url, target, 0);
  return target;
}

function inferFileExtensionFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const ext = path.extname(parsed.pathname);
    return ext || '.tmp';
  } catch {
    return '.tmp';
  }
}

function downloadFile(url: string, targetPath: string, redirectCount: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) {
      reject(new Error('Too many redirects while downloading URL.'));
      return;
    }

    const parsed = new URL(url);
    const client = parsed.protocol === 'https:' ? https : http;

    const request = client.get(parsed, (response) => {
      const status = response.statusCode || 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        const nextUrl = new URL(response.headers.location, parsed).toString();
        response.resume();
        downloadFile(nextUrl, targetPath, redirectCount + 1).then(resolve, reject);
        return;
      }

      if (status < 200 || status >= 300) {
        response.resume();
        reject(new Error(`Download failed with status ${status}.`));
        return;
      }

      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', async () => {
        try {
          await fs.writeFile(targetPath, Buffer.concat(chunks));
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });

    request.on('error', (error) => reject(error));
  });
}

async function cloneGitRepoToTemp(url: string, tempDirs: string[]): Promise<string> {
  const cloneRoot = await createTempDir(tempDirs);
  const destination = path.join(cloneRoot, 'repo');
  await runProcess('git', ['clone', '--depth', '1', url, destination]);
  return destination;
}

async function runProcess(command: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = childProcess.spawn(command, args, { shell: process.platform === 'win32' });
    child.on('error', (error) => reject(new Error(`Failed to run ${command}: ${error.message}`)));
    child.on('exit', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${command} exited with code ${code ?? 'unknown'}.`));
    });
  });
}

async function extractZipToTemp(zipPath: string, tempDirs: string[]): Promise<string> {
  const extractRoot = await createTempDir(tempDirs);
  const destination = path.join(extractRoot, 'unzipped');
  await fs.mkdir(destination, { recursive: true });

  const zip = new AdmZip(zipPath);
  zip.extractAllTo(destination, true);
  return destination;
}

async function scanForArtifacts(scanPath: string): Promise<ArtifactScanResult> {
  const result: ArtifactScanResult = {
    mcpFiles: [],
    skillsDirs: [],
    rulesDirs: []
  };

  const stat = await fs.stat(scanPath);
  if (stat.isFile()) {
    if (scanPath.toLowerCase().endsWith('.mcp')) {
      result.mcpFiles.push(scanPath);
    }
    return result;
  }

  await walkDirectory(scanPath, result);
  return result;
}

async function walkDirectory(currentDir: string, result: ArtifactScanResult): Promise<void> {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    const lowerName = entry.name.toLowerCase();

    if (entry.isDirectory()) {
      if (lowerName === '.git' || lowerName === 'node_modules') {
        continue;
      }

      if (entry.name === 'skills') {
        result.skillsDirs.push(fullPath);
      }

      if (entry.name === '.rules') {
        result.rulesDirs.push(fullPath);
      }

      await walkDirectory(fullPath, result);
      continue;
    }

    if (entry.isFile() && lowerName.endsWith('.mcp')) {
      result.mcpFiles.push(fullPath);
    }
  }
}

async function installDetectedArtifacts(scan: ArtifactScanResult, summary: ProcessSummary): Promise<void> {
  if (scan.mcpFiles.length === 0 && scan.skillsDirs.length === 0 && scan.rulesDirs.length === 0) {
    void vscode.window.showInformationMessage('No .mcp files, skills folder, or .rules folder were found.');
    return;
  }

  if (scan.mcpFiles.length > 0) {
    const target = await askInstallTarget(`Found ${scan.mcpFiles.length} .mcp file(s). Install where?`);
    if (target === undefined) {
      return;
    }
    summary.installedMcp = await installMcpFiles(scan.mcpFiles, target);
  }

  if (scan.skillsDirs.length > 0) {
    const target = await askInstallTarget(`Found ${scan.skillsDirs.length} skills folder(s). Install where?`);
    if (target === undefined) {
      return;
    }
    summary.installedSkills = await installSkillsDirs(scan.skillsDirs, target);
  }

  if (scan.rulesDirs.length > 0) {
    const target = await askInstallTarget(`Found ${scan.rulesDirs.length} .rules folder(s). Install where?`);
    if (target === undefined) {
      return;
    }
    summary.installedRules = await installRulesDirs(scan.rulesDirs, target);
  }
}

async function askInstallTarget(title: string): Promise<InstallTarget | undefined> {
  const picked = await vscode.window.showQuickPick(
    [
      { label: 'Workspace', value: 'workspace' as InstallTarget },
      { label: 'Global', value: 'global' as InstallTarget },
      { label: 'Both', value: 'both' as InstallTarget },
      { label: 'Skip', value: 'skip' as InstallTarget }
    ],
    {
      title,
      ignoreFocusOut: true,
      canPickMany: false,
      placeHolder: 'Choose install destination'
    }
  );

  return picked?.value;
}

function selectedScopes(target: InstallTarget): Array<'workspace' | 'global'> {
  if (target === 'workspace') {
    return ['workspace'];
  }
  if (target === 'global') {
    return ['global'];
  }
  if (target === 'both') {
    return ['workspace', 'global'];
  }
  return [];
}

async function installMcpFiles(mcpFiles: string[], target: InstallTarget): Promise<number> {
  let copied = 0;
  const scopes = selectedScopes(target);

  for (const scope of scopes) {
    const destinationRoot = await getInstallDestination(scope, 'mcp');
    if (!destinationRoot) {
      continue;
    }
    await fs.mkdir(destinationRoot, { recursive: true });

    for (const source of mcpFiles) {
      const destination = path.join(destinationRoot, path.basename(source));
      await fs.copyFile(source, destination);
      copied += 1;
    }
  }

  return copied;
}

async function installSkillsDirs(skillsDirs: string[], target: InstallTarget): Promise<number> {
  let copied = 0;
  const scopes = selectedScopes(target);

  for (const scope of scopes) {
    const destinationRoot = await getInstallDestination(scope, 'skills');
    if (!destinationRoot) {
      continue;
    }
    await fs.mkdir(destinationRoot, { recursive: true });

    for (const sourceDir of skillsDirs) {
      await copyDirectoryContents(sourceDir, destinationRoot);
      copied += 1;
    }
  }

  return copied;
}

async function installRulesDirs(rulesDirs: string[], target: InstallTarget): Promise<number> {
  let copied = 0;
  const scopes = selectedScopes(target);

  for (const scope of scopes) {
    const destinationRoot = await getInstallDestination(scope, '.rules');
    if (!destinationRoot) {
      continue;
    }
    await fs.mkdir(destinationRoot, { recursive: true });

    for (const sourceDir of rulesDirs) {
      await copyDirectoryContents(sourceDir, destinationRoot);
      copied += 1;
    }
  }

  return copied;
}

async function getInstallDestination(
  scope: 'workspace' | 'global',
  artifactFolderName: 'mcp' | 'skills' | '.rules'
): Promise<string | undefined> {
  if (scope === 'workspace') {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) {
      void vscode.window.showWarningMessage('Workspace install skipped: no workspace folder is open.');
      return undefined;
    }
    return path.join(workspaceRoot, '.vscode', artifactFolderName);
  }

  const globalBase = getGlobalUserDataBase();
  return path.join(globalBase, artifactFolderName);
}

function getGlobalUserDataBase(): string {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Code', 'User');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Code', 'User');
  }
  return path.join(home, '.config', 'Code', 'User');
}

async function copyDirectoryContents(sourceDir: string, destinationDir: string): Promise<void> {
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const source = path.join(sourceDir, entry.name);
    const destination = path.join(destinationDir, entry.name);
    if (entry.isDirectory()) {
      await fs.mkdir(destination, { recursive: true });
      await copyDirectoryContents(source, destination);
    } else if (entry.isFile()) {
      await fs.copyFile(source, destination);
    }
  }
}

async function installVsix(vsixPath: string): Promise<void> {
  await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(vsixPath));
}

async function showSummary(summary: ProcessSummary): Promise<void> {
  const parts: string[] = [];
  if (summary.vsixInstalled) {
    parts.push('VSIX installed');
  }
  if (summary.installedMcp > 0) {
    parts.push(`${summary.installedMcp} .mcp file copy operation(s)`);
  }
  if (summary.installedSkills > 0) {
    parts.push(`${summary.installedSkills} skills folder copy operation(s)`);
  }
  if (summary.installedRules > 0) {
    parts.push(`${summary.installedRules} .rules folder copy operation(s)`);
  }

  if (parts.length === 0) {
    await vscode.window.showInformationMessage('MCP installer finished with no changes.');
    return;
  }

  await vscode.window.showInformationMessage(`MCP installer completed: ${parts.join(', ')}.`);
}

async function cleanupTempDirs(tempDirs: string[]): Promise<void> {
  for (const tempDir of tempDirs) {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}