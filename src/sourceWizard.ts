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
  agentConfigFiles: string[];
  skillsDirs: string[];
  rulesDirs: string[];
}

interface ProcessSummary {
  vsixInstalled: boolean;
  installedMcp: number;
  installedAgentTargets: number;
  installedSkills: number;
  installedRules: number;
}

interface PreRunPlan {
  lines: string[];
  planFilePath?: string;
}

interface ExplanationPreview {
  folderPath: string;
  sourceFile: string;
  excerpt: string;
}

interface InstallContext {
  scanRoot: string;
  preRunPlan: PreRunPlan;
  tempDirs: string[];
}

export async function runSourceWizard(rawInput: string): Promise<void> {
  const input = rawInput.trim();
  const tempDirs: string[] = [];
  let completedSuccessfully = false;
  const summary: ProcessSummary = {
    vsixInstalled: false,
    installedMcp: 0,
    installedAgentTargets: 0,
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

        if (sourcePath.toLowerCase().endsWith('.vsix')) {
          progress.report({ message: 'Installing VSIX...' });
          await installVsix(sourcePath);
          summary.vsixInstalled = true;
          return;
        }

        progress.report({ message: 'Preparing temp workspace...' });
        const scanRoot = await materializeScanRootInTemp(sourcePath, tempDirs);

        progress.report({ message: 'Configuring pre-run commands...' });
        const preRunPlan = await runPreRunConfiguration(scanRoot);

        progress.report({ message: 'Scanning artifacts...' });
        const scan = await scanForArtifacts(scanRoot);
        await installDetectedArtifacts(scan, summary, {
          scanRoot,
          preRunPlan,
          tempDirs
        });
      }
    );

    await showSummary(summary);
    completedSuccessfully = true;
  } finally {
    if (completedSuccessfully) {
      await cleanupTempDirs(tempDirs);
    } else if (tempDirs.length > 0) {
      void vscode.window.showWarningMessage('MCP installer did not complete successfully. Temporary files were kept for inspection.');
    }
  }
}

async function runPreRunConfiguration(scanRoot: string): Promise<PreRunPlan> {
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: 'Yes, configure pre-run commands',
        value: 'configure'
      },
      {
        label: 'No, continue without pre-run commands',
        value: 'skip'
      },
      {
        label: 'Cancel install',
        value: 'cancel'
      }
    ],
    {
      title: 'Pre-run commands',
      placeHolder: 'Set up any commands or skill prompts to run before installation',
      ignoreFocusOut: true,
      canPickMany: false
    }
  );

  if (!picked || picked.value === 'cancel') {
    throw new Error('Installation cancelled before running pre-run commands.');
  }

  if (picked.value === 'skip') {
    return { lines: [] };
  }

  const plan = await collectPreRunPlan(scanRoot);
  return plan;
}

async function collectPreRunPlan(scanRoot: string): Promise<PreRunPlan> {
  const planFilePath = await getPreRunCommandsFilePath(scanRoot);

  await fs.mkdir(path.dirname(planFilePath), { recursive: true });
  const existingText = await readFileIfExists(planFilePath);

  const template = [
    '# Enter one pre-run command per line.',
    '# Plain lines are sent to the terminal as commands.',
    '# #skill [command], /skill [command], #skills [command], or /skills [command] opens Copilot Chat with that skill command and current model.',
    '# Example:',
    '# /skill security-audit',
    '# npm audit --production',
    ''
  ].join('\n');

  if (!existingText || existingText.trim().length === 0) {
    await fs.writeFile(planFilePath, template, 'utf8');
  }

  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(planFilePath));

  await vscode.window.showTextDocument(doc, {
    preview: false,
    preserveFocus: false
  });

  const action = await waitForPreRunEditorCompletion(doc);

  if (action === 'Cancel Install') {
    throw new Error('Installation cancelled while entering pre-run commands.');
  }

  if (action !== 'Continue and Save') {
    return { lines: [] };
  }

  if (doc.isDirty) {
    await doc.save();
  }

  const lines = parsePreRunLines(doc.getText());
  return { lines, planFilePath };
}

async function getPreRunCommandsFilePath(scanRoot: string): Promise<string> {
  const stat = await fs.stat(scanRoot);
  const rootDir = stat.isDirectory() ? scanRoot : path.dirname(scanRoot);
  return path.join(rootDir, '.vscode', 'mcp', 'pre-run-commands.md');
}

async function materializeScanRootInTemp(sourcePath: string, tempDirs: string[]): Promise<string> {
  const stat = await fs.stat(sourcePath);

  if (stat.isDirectory()) {
    if (isInsideAnyTempDir(sourcePath, tempDirs)) {
      return sourcePath;
    }

    const stageRoot = await createTempDir(tempDirs);
    const stagedDir = path.join(stageRoot, 'source');
    await fs.mkdir(stagedDir, { recursive: true });
    await copyDirectoryContents(sourcePath, stagedDir);
    return stagedDir;
  }

  if (stat.isFile()) {
    const lower = sourcePath.toLowerCase();
    if (lower.endsWith('.zip')) {
      return extractZipToTemp(sourcePath, tempDirs);
    }

    if (isInsideAnyTempDir(sourcePath, tempDirs)) {
      return sourcePath;
    }

    const stageRoot = await createTempDir(tempDirs);
    const stagedFile = path.join(stageRoot, path.basename(sourcePath));
    await fs.copyFile(sourcePath, stagedFile);
    return stagedFile;
  }

  throw new Error('Unsupported source path type.');
}

function isInsideAnyTempDir(targetPath: string, tempDirs: string[]): boolean {
  const normalizedTarget = path.resolve(targetPath);
  return tempDirs.some((tempDir) => {
    const normalizedTemp = path.resolve(tempDir);
    if (normalizedTarget === normalizedTemp) {
      return true;
    }
    return normalizedTarget.startsWith(`${normalizedTemp}${path.sep}`);
  });
}

function parsePreRunLines(content: string): string[] {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => {
      if (line.startsWith('#skill ') || line.startsWith('/skill ') || line.startsWith('#skills ') || line.startsWith('/skills ')) {
        return true;
      }
      return !line.startsWith('#');
    });

  return lines;
}

async function waitForPreRunEditorCompletion(doc: vscode.TextDocument): Promise<'Continue and Save' | 'Skip' | 'Cancel Install'> {
  return new Promise<'Continue and Save' | 'Skip' | 'Cancel Install'>((resolve) => {
    const disposables: vscode.Disposable[] = [];
    const commandSuffix = `${Date.now()}.${Math.floor(Math.random() * 100000)}`;
    const continueCommandId = `mcp-installer.preRunContinue.${commandSuffix}`;
    const skipCommandId = `mcp-installer.preRunSkip.${commandSuffix}`;
    const cancelCommandId = `mcp-installer.preRunCancel.${commandSuffix}`;
    let done = false;
    let seenVisible = vscode.window.visibleTextEditors.some((editor) => editor.document.uri.toString() === doc.uri.toString());

    const finish = (result: 'Continue and Save' | 'Skip' | 'Cancel Install') => {
      if (done) {
        return;
      }
      done = true;
      while (disposables.length > 0) {
        const disposable = disposables.pop();
        disposable?.dispose();
      }
      resolve(result);
    };

    const continueItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1002);
    continueItem.text = '$(check) MCP Continue and Save';
    continueItem.tooltip = 'Continue the MCP installer and save pre-run commands';
    continueItem.command = continueCommandId;
    continueItem.show();
    disposables.push(continueItem);

    const skipItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1001);
    skipItem.text = '$(debug-step-over) MCP Skip';
    skipItem.tooltip = 'Skip pre-run commands for this run';
    skipItem.command = skipCommandId;
    skipItem.show();
    disposables.push(skipItem);

    const cancelItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
    cancelItem.text = '$(circle-slash) MCP Cancel Install';
    cancelItem.tooltip = 'Cancel the current MCP installation';
    cancelItem.command = cancelCommandId;
    cancelItem.show();
    disposables.push(cancelItem);

    const hint = vscode.window.setStatusBarMessage('MCP Installer: edit pre-run commands file, then use status bar controls. Closing the tab (X) continues.');
    disposables.push(hint);

    const notificationPromise = vscode.window.showInformationMessage(
      'MCP Installer: pre-run commands configuration in progress. You can keep editing and use these actions anytime.',
      'Continue and Save',
      'Skip',
      'Cancel Install'
    ).then((choice) => {
      if (choice === 'Continue and Save' || choice === 'Skip' || choice === 'Cancel Install') {
        finish(choice);
      }
    });
    void notificationPromise;

    disposables.push(vscode.commands.registerCommand(continueCommandId, () => finish('Continue and Save')));
    disposables.push(vscode.commands.registerCommand(skipCommandId, () => finish('Skip')));
    disposables.push(vscode.commands.registerCommand(cancelCommandId, () => finish('Cancel Install')));

    disposables.push(vscode.workspace.onDidCloseTextDocument((closedDoc) => {
      if (seenVisible && closedDoc.uri.toString() === doc.uri.toString()) {
        finish('Continue and Save');
      }
    }));

    disposables.push(vscode.window.onDidChangeVisibleTextEditors((editors) => {
      const stillVisible = editors.some((editor) => editor.document.uri.toString() === doc.uri.toString());
      if (stillVisible) {
        seenVisible = true;
        return;
      }
      if (seenVisible && !stillVisible) {
        finish('Continue and Save');
      }
    }));
  });
}

function isSkillCommand(line: string): boolean {
  return line.startsWith('#skill ') || line.startsWith('/skill ') || line.startsWith('#skills ') || line.startsWith('/skills ');
}

async function dispatchSkillCommand(line: string): Promise<void> {
  const prompt = line.replace(/^([#/]skills?\s+)/i, '').trim();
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
    agentConfigFiles: [],
    skillsDirs: [],
    rulesDirs: []
  };

  const stat = await fs.stat(scanPath);
  if (stat.isFile()) {
    if (scanPath.toLowerCase().endsWith('.mcp')) {
      result.mcpFiles.push(scanPath);
    }
    if (isAgentConfigFile(scanPath)) {
      result.agentConfigFiles.push(scanPath);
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

      if (lowerName === '.rules' || lowerName === 'rules') {
        result.rulesDirs.push(fullPath);
      }

      await walkDirectory(fullPath, result);
      continue;
    }

    if (entry.isFile() && lowerName.endsWith('.mcp')) {
      result.mcpFiles.push(fullPath);
    }

    if (entry.isFile() && isAgentConfigFile(entry.name)) {
      result.agentConfigFiles.push(fullPath);
    }
  }
}

function isAgentConfigFile(filePathOrName: string): boolean {
  const base = path.basename(filePathOrName).toLowerCase();
  // User preference: interpret agent.json as mcp.json.
  return base === 'mcp.json' || base === 'agent.json';
}

async function installDetectedArtifacts(scan: ArtifactScanResult, summary: ProcessSummary, context: InstallContext): Promise<void> {
  if (scan.mcpFiles.length === 0 && scan.agentConfigFiles.length === 0 && scan.skillsDirs.length === 0 && scan.rulesDirs.length === 0) {
    void vscode.window.showInformationMessage('No .mcp files, mcp.json/agent.json files, skills folder, or .rules folder were found.');
    return;
  }

  let reviewedSourceInIsolatedWindow = false;
  if (context.preRunPlan.lines.length > 0) {
    await openDirectoryForManualAdjustments(context.scanRoot, context.preRunPlan);
    reviewedSourceInIsolatedWindow = true;
  }

  if (scan.agentConfigFiles.length > 0) {
    const target = await askInstallTarget(`Found ${scan.agentConfigFiles.length} mcp.json/agent.json file(s). Merge into agent.md where?`);
    if (target === undefined) {
      return;
    }

    if (target !== 'skip') {
      const payload = await buildAgentMergePayload(scan.agentConfigFiles);
      const mergeDecision = await previewAndConfirmAgentMerge(target, payload);
      if (mergeDecision === 'cancel') {
        return;
      }
      if (mergeDecision === 'continue') {
        summary.installedAgentTargets = await installAgentConfigPayload(payload, target);
      }
    }
  }

  if (scan.mcpFiles.length > 0) {
    const target = await askInstallTarget(`Found ${scan.mcpFiles.length} .mcp file(s). Install where?`);
    if (target === undefined) {
      return;
    }
    summary.installedMcp = await installMcpFiles(scan.mcpFiles, target);
  }

  if (scan.skillsDirs.length > 0) {
    const skillsPreviewChoice = await previewAndConfirmArtifactInstall('skills', scan.skillsDirs, context.tempDirs);
    if (skillsPreviewChoice === 'cancel') {
      return;
    }

    if (skillsPreviewChoice === 'continue') {
      if (!reviewedSourceInIsolatedWindow) {
        await openDirectoryForManualAdjustments(context.scanRoot, context.preRunPlan);
        reviewedSourceInIsolatedWindow = true;
      }
      const target = await askInstallTarget(`Found ${scan.skillsDirs.length} skills folder(s). Install where?`);
      if (target === undefined) {
        return;
      }
      summary.installedSkills = await installSkillsDirs(scan.skillsDirs, target);
    }
  }

  if (scan.rulesDirs.length > 0) {
    const rulesPreviewChoice = await previewAndConfirmArtifactInstall('rules', scan.rulesDirs, context.tempDirs);
    if (rulesPreviewChoice === 'cancel') {
      return;
    }

    if (rulesPreviewChoice === 'continue') {
      const target = await askInstallTarget(`Found ${scan.rulesDirs.length} rules/.rules folder(s). Install where?`);
      if (target === undefined) {
        return;
      }
      summary.installedRules = await installRulesDirs(scan.rulesDirs, target);
    }
  }
}

async function previewAndConfirmArtifactInstall(
  artifactType: 'skills' | 'rules',
  folders: string[],
  tempDirs: string[]
): Promise<'continue' | 'skip' | 'cancel'> {
  const doc = await showArtifactPreview(artifactType, folders, tempDirs);
  return waitForArtifactPreviewDecision(doc, artifactType);
}

async function showArtifactPreview(artifactType: 'skills' | 'rules', folders: string[], tempDirs: string[]): Promise<vscode.TextDocument> {
  const previews = await collectExplanationPreviews(folders, artifactType);
  const title = artifactType === 'skills' ? 'Skills Preview' : 'Rules Preview';

  const headerLines = [
    `# ${title}`,
    '',
    'Generated from SKILL.md, README.md, or AGENT.md files discovered in the detected folders.',
    ''
  ];

  const bodyLines = previews.length > 0
    ? previews.flatMap((preview) => [
      `## ${path.basename(preview.folderPath) || preview.folderPath}`,
      `Folder: ${preview.folderPath}`,
      `Source: ${preview.sourceFile}`,
      '',
      preview.excerpt,
      '',
      '---',
      ''
    ])
    : [
      'No SKILL.md, README.md, or AGENT.md explanations were found in the detected folders.',
      ''
    ];

  const previewDir = await createTempDir(tempDirs);
  const previewFilePath = path.join(previewDir, `${artifactType}-preview.md`);
  await fs.writeFile(previewFilePath, [...headerLines, ...bodyLines].join('\n'), 'utf8');

  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(previewFilePath));

  await vscode.window.showTextDocument(doc, {
    preview: false,
    preserveFocus: false
  });

  return doc;
}

async function waitForArtifactPreviewDecision(doc: vscode.TextDocument, artifactType: 'skills' | 'rules'): Promise<'continue' | 'skip' | 'cancel'> {
  return new Promise<'continue' | 'skip' | 'cancel'>((resolve) => {
    const disposables: vscode.Disposable[] = [];
    const suffix = `${artifactType}.${Date.now()}.${Math.floor(Math.random() * 100000)}`;
    const continueCommandId = `mcp-installer.previewContinue.${suffix}`;
    const skipCommandId = `mcp-installer.previewSkip.${suffix}`;
    const cancelCommandId = `mcp-installer.previewCancel.${suffix}`;
    let done = false;

    const finish = (result: 'continue' | 'skip' | 'cancel') => {
      if (done) {
        return;
      }
      done = true;
      while (disposables.length > 0) {
        const disposable = disposables.pop();
        disposable?.dispose();
      }
      resolve(result);
    };

    const continueItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 995);
    continueItem.text = '$(check) MCP Preview Continue';
    continueItem.command = continueCommandId;
    continueItem.tooltip = `Continue with ${artifactType} installation`;
    continueItem.show();
    disposables.push(continueItem);

    const skipItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 994);
    skipItem.text = '$(debug-step-over) MCP Preview Skip';
    skipItem.command = skipCommandId;
    skipItem.tooltip = `Skip ${artifactType} installation`;
    skipItem.show();
    disposables.push(skipItem);

    const cancelItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 993);
    cancelItem.text = '$(circle-slash) MCP Preview Cancel';
    cancelItem.command = cancelCommandId;
    cancelItem.tooltip = 'Cancel the current install';
    cancelItem.show();
    disposables.push(cancelItem);

    const hint = vscode.window.setStatusBarMessage(`MCP ${artifactType} preview open: use notification or status bar actions, or close the preview tab (X) to continue.`);
    disposables.push(hint);

    const actionNotification = vscode.window.showInformationMessage(
      `${artifactType === 'skills' ? 'Skills' : 'Rules'} preview is open. Continue installation?`,
      'Continue',
      `Skip ${artifactType}`,
      'Cancel Install'
    ).then((choice) => {
      if (choice === 'Continue') {
        finish('continue');
      } else if (choice === `Skip ${artifactType}`) {
        finish('skip');
      } else if (choice === 'Cancel Install') {
        finish('cancel');
      }
    });
    void actionNotification;

    disposables.push(vscode.commands.registerCommand(continueCommandId, () => finish('continue')));
    disposables.push(vscode.commands.registerCommand(skipCommandId, () => finish('skip')));
    disposables.push(vscode.commands.registerCommand(cancelCommandId, () => finish('cancel')));

    disposables.push(vscode.workspace.onDidCloseTextDocument((closedDoc) => {
      if (closedDoc.uri.toString() === doc.uri.toString()) {
        finish('continue');
      }
    }));

    disposables.push(vscode.window.onDidChangeVisibleTextEditors((editors) => {
      const stillVisible = editors.some((editor) => editor.document.uri.toString() === doc.uri.toString());
      if (!stillVisible) {
        finish('continue');
      }
    }));
  });
}

async function collectExplanationPreviews(folders: string[], artifactType: 'skills' | 'rules'): Promise<ExplanationPreview[]> {
  const previews: ExplanationPreview[] = [];
  const seenFiles = new Set<string>();

  for (const rootFolder of folders) {
    const files = await findExplanationFiles(rootFolder, artifactType);
    for (const explanationFile of files) {
      if (seenFiles.has(explanationFile)) {
        continue;
      }

      seenFiles.add(explanationFile);

      const excerpt = await readExcerpt(explanationFile);
      previews.push({
        folderPath: path.dirname(explanationFile),
        sourceFile: path.basename(explanationFile),
        excerpt
      });
    }
  }

  return previews;
}

async function findExplanationFiles(rootFolder: string, artifactType: 'skills' | 'rules'): Promise<string[]> {
  const files: string[] = [];
  const queue: string[] = [rootFolder];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      continue;
    }

    try {
      const entries = await fs.readdir(current, { withFileTypes: true });
      const chosen = chooseExplanationFile(entries, artifactType);
      if (chosen) {
        files.push(path.join(current, chosen));
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const lower = entry.name.toLowerCase();
        if (lower === '.git' || lower === 'node_modules') {
          continue;
        }
        queue.push(path.join(current, entry.name));
      }
    } catch {
      // Ignore unreadable folders and continue.
    }
  }

  return files;
}

function chooseExplanationFile(entries: Array<{ isFile: () => boolean; name: string }>, artifactType: 'skills' | 'rules'): string | undefined {
  const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);

  const priorities = artifactType === 'skills'
    ? ['skill.md', 'readme.md', 'agent.md']
    : ['readme.md', 'agent.md', 'skill.md'];

  for (const preferredName of priorities) {
    const match = files.find((name) => name.toLowerCase() === preferredName);
    if (match) {
      return match;
    }
  }

  return undefined;
}

async function collectCandidateExplanationFolders(rootFolder: string): Promise<string[]> {
  const candidates = [rootFolder];

  try {
    const entries = await fs.readdir(rootFolder, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name === '.git' || entry.name === 'node_modules') {
        continue;
      }
      candidates.push(path.join(rootFolder, entry.name));
    }
  } catch {
    // Ignore read errors and continue with root folder only.
  }

  return candidates;
}

async function readExcerpt(filePath: string): Promise<string> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const normalized = raw.replace(/\r/g, '');
    const lines = normalized
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0)
      .slice(0, 20);

    if (lines.length === 0) {
      return '(Explanation file is empty.)';
    }

    return lines.join('\n');
  } catch {
    return '(Could not read explanation file.)';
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

interface AgentMergePayload {
  mergedFrom: string[];
  generatedAt: string;
  configs: Array<{
    source: string;
    config: unknown;
  }>;
}

async function buildAgentMergePayload(files: string[]): Promise<AgentMergePayload> {
  const configs: Array<{ source: string; config: unknown }> = [];

  for (const filePath of files) {
    const raw = await fs.readFile(filePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Invalid JSON in ${filePath}`);
    }

    configs.push({
      source: filePath,
      config: parsed
    });
  }

  return {
    mergedFrom: files,
    generatedAt: new Date().toISOString(),
    configs
  };
}

async function previewAndConfirmAgentMerge(target: InstallTarget, payload: AgentMergePayload): Promise<'continue' | 'skip' | 'cancel'> {
  const scopes = selectedScopes(target);
  if (scopes.length === 0) {
    return 'skip';
  }

  const scopeSections: string[] = [];
  for (const scope of scopes) {
    const destination = await getAgentMarkdownPath(scope);
    if (!destination) {
      continue;
    }

    const existing = await readFileIfExists(destination);
    const merged = buildAgentMarkdownContent(existing, payload);

    scopeSections.push(
      `## ${scope === 'workspace' ? 'Workspace' : 'Global'} agent.md`,
      `Path: ${destination}`,
      '',
      '```markdown',
      merged,
      '```',
      ''
    );
  }

  const docText = [
    '# Agent JSON Merge Preview',
    '',
    'The following JSON payload (from mcp.json/agent.json) will be merged into agent.md.',
    '',
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
    '',
    ...scopeSections
  ].join('\n');

  const doc = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content: docText
  });

  await vscode.window.showTextDocument(doc, {
    preview: false,
    preserveFocus: false
  });

  const action = await vscode.window.showInformationMessage(
    'Review complete. Continue merging into agent.md?',
    'Continue',
    'Skip agents',
    'Cancel Install'
  );

  if (action === 'Continue') {
    return 'continue';
  }
  if (action === 'Skip agents') {
    return 'skip';
  }
  return 'cancel';
}

async function installAgentConfigPayload(payload: AgentMergePayload, target: InstallTarget): Promise<number> {
  const scopes = selectedScopes(target);
  let updatedTargets = 0;

  for (const scope of scopes) {
    const destination = await getAgentMarkdownPath(scope);
    if (!destination) {
      continue;
    }

    await fs.mkdir(path.dirname(destination), { recursive: true });
    const existing = await readFileIfExists(destination);
    const merged = buildAgentMarkdownContent(existing, payload);
    await fs.writeFile(destination, merged, 'utf8');
    updatedTargets += 1;
  }

  return updatedTargets;
}

async function getAgentMarkdownPath(scope: 'workspace' | 'global'): Promise<string | undefined> {
  if (scope === 'workspace') {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) {
      void vscode.window.showWarningMessage('Workspace install skipped: no workspace folder is open.');
      return undefined;
    }
    return path.join(workspaceRoot, '.vscode', 'agent.md');
  }

  return path.join(getGlobalUserDataBase(), 'agent.md');
}

async function readFileIfExists(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

function buildAgentMarkdownContent(existing: string, payload: AgentMergePayload): string {
  const startMarker = '<!-- MCP-INSTALLER:AGENT-CONFIG START -->';
  const endMarker = '<!-- MCP-INSTALLER:AGENT-CONFIG END -->';

  const block = [
    startMarker,
    '## MCP Installer Agent Configuration',
    '',
    `Generated at: ${payload.generatedAt}`,
    '',
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
    endMarker
  ].join('\n');

  if (!existing || existing.trim().length === 0) {
    return `${block}\n`;
  }

  const start = existing.indexOf(startMarker);
  const end = existing.indexOf(endMarker);

  if (start >= 0 && end > start) {
    const before = existing.slice(0, start).trimEnd();
    const after = existing.slice(end + endMarker.length).trimStart();
    const joined = [before, block, after].filter((part) => part.length > 0).join('\n\n');
    return `${joined}\n`;
  }

  return `${existing.trimEnd()}\n\n${block}\n`;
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
  if (summary.installedAgentTargets > 0) {
    parts.push(`${summary.installedAgentTargets} agent.md merge target(s)`);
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

async function openDirectoryForManualAdjustments(scanRoot: string, preRunPlan: PreRunPlan): Promise<void> {
  const stat = await fs.stat(scanRoot);
  if (!stat.isDirectory()) {
    return;
  }

  const action = await vscode.window.showInformationMessage(
    'Open the source directory in a new VS Code window to review or adjust files before installation?',
    'Open and Wait',
    'Skip'
  );

  if (action !== 'Open and Wait') {
    return;
  }

  const mode = await selectIsolationMode();
  if (mode === undefined) {
    // User dismissed picker — treat as skip
    return;
  }

  const shouldAutoRunPreRunCommands = preRunPlan.lines.length > 0;
  if (shouldAutoRunPreRunCommands) {
    await preparePreRunCommandsTask(scanRoot, preRunPlan, mode);
  }

  const checklistPath = path.join(scanRoot, '.mcp-installer-review.md');
  const checklist = buildReviewChecklist(preRunPlan, scanRoot, mode);
  await fs.writeFile(checklistPath, checklist, 'utf8');

  await launchVSCodeIsolated(scanRoot, mode, shouldAutoRunPreRunCommands);
}

function buildReviewChecklist(preRunPlan: PreRunPlan, scanRoot: string, mode: IsolationMode): string {
  const planLines = preRunPlan.lines.length > 0
    ? preRunPlan.lines.map((line) => `- ${line}`).join('\n')
    : '- (No pre-run commands were configured for this run.)';

  const sourceInfo = preRunPlan.planFilePath
    ? `Source plan file: ${preRunPlan.planFilePath}`
    : 'Source plan file: (none)';

  const isolationLabels: Record<IsolationMode, string> = {
    none: 'No Isolation',
    os: process.platform === 'win32' ? 'Windows App Container (.wsb)'
      : process.platform === 'darwin' ? 'macOS Gatekeeper (sandbox-exec)'
      : 'Linux Isolate (firejail)',
    docker: 'Docker',
    podman: 'Podman',
    wsl: 'WSL Linux'
  };

  return [
    '# MCP Installer Review Checklist',
    '',
    `Review root: ${scanRoot}`,
    sourceInfo,
    `Isolation mode: ${isolationLabels[mode]}`,
    '',
    '## Pre-Run Commands',
    planLines,
    '',
    '## Notes',
    '- Make any edits needed in this directory.',
    '- Close this VS Code window when ready to continue installation.'
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Isolation mode
// ---------------------------------------------------------------------------

type IsolationMode = 'none' | 'os' | 'docker' | 'podman' | 'wsl';

async function selectIsolationMode(): Promise<IsolationMode | undefined> {
  const picks: Array<{ label: string; description: string; value: IsolationMode }> = [];

  if (process.platform === 'win32') {
    picks.push({
      label: '$(shield) Windows App Container (.wsb)',
      description: 'Run VS Code inside Windows Sandbox (requires Windows Sandbox feature enabled)',
      value: 'os'
    });
    picks.push({
      label: '$(terminal-linux) WSL Linux',
      description: 'Run VS Code under Windows Subsystem for Linux (WSL1 or WSL2)',
      value: 'wsl'
    });
  } else if (process.platform === 'darwin') {
    picks.push({
      label: '$(shield) macOS Gatekeeper (sandbox-exec)',
      description: 'Run VS Code with macOS sandbox-exec to restrict network and filesystem access',
      value: 'os'
    });
  } else {
    picks.push({
      label: '$(shield) Linux Isolate (firejail)',
      description: 'Run VS Code with firejail for filesystem isolation (requires firejail)',
      value: 'os'
    });
  }

  picks.push({
    label: '$(extensions) Docker',
    description: 'Run VS Code CLI inside a Docker container (requires Docker)',
    value: 'docker'
  });
  picks.push({
    label: '$(extensions) Podman',
    description: 'Run VS Code CLI inside a Podman container (requires Podman)',
    value: 'podman'
  });
  picks.push({
    label: '$(check) No Isolation',
    description: 'Open the directory directly in a new VS Code window (default)',
    value: 'none'
  });

  const picked = await vscode.window.showQuickPick(picks, {
    title: 'Select isolation for directory review',
    placeHolder: 'Choose how to open the temp directory for pre-run review',
    ignoreFocusOut: true,
    canPickMany: false
  });

  return picked?.value;
}

async function launchVSCodeIsolated(scanRoot: string, mode: IsolationMode, runPreRunCommandsTask: boolean): Promise<void> {
  try {
    switch (mode) {
      case 'none': {
        await runProcess('code', buildCodeLaunchArgs(scanRoot, runPreRunCommandsTask));
        break;
      }

      case 'wsl': {
        const rawPath = await runProcessCapture('wsl', ['wslpath', '-u', scanRoot]);
        const unixPath = rawPath.trim();
        await runProcess('wsl', ['--', 'code', ...buildCodeLaunchArgs(unixPath, runPreRunCommandsTask)]);
        break;
      }

      case 'docker':
      case 'podman': {
        const binary = mode;
        const defaultImage = 'mcr.microsoft.com/devcontainers/universal:latest';
        const image = await vscode.window.showInputBox({
          title: `${mode === 'docker' ? 'Docker' : 'Podman'} image for VS Code review`,
          prompt: 'Enter the container image — it must have the VS Code CLI (code) available',
          value: defaultImage,
          ignoreFocusOut: true
        });
        if (!image) {
          throw new Error('Container image not provided; isolation launch cancelled.');
        }
        const codeArgs = buildCodeLaunchArgs('.', runPreRunCommandsTask).filter((arg) => arg !== '.');
        await runProcess(binary, [
          'run', '--rm',
          '-v', `${scanRoot}:/workspace`,
          '-w', '/workspace',
          image,
          'code',
          ...codeArgs,
          '.'
        ]);
        break;
      }

      case 'os': {
        if (process.platform === 'win32') {
          await launchWindowsSandbox(scanRoot, runPreRunCommandsTask);
        } else if (process.platform === 'darwin') {
          const profile = ['(version 1)', '(allow default)', '(deny network*)'].join('\n');
          await runProcess('sandbox-exec', ['-p', profile, 'code', ...buildCodeLaunchArgs(scanRoot, runPreRunCommandsTask)]);
        } else {
          await runProcess('firejail', ['--noprofile', `--private=${scanRoot}`, 'code', ...buildCodeLaunchArgs(scanRoot, runPreRunCommandsTask)]);
        }
        break;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const fallback = await vscode.window.showWarningMessage(
      `Isolated launch failed: ${message}  Fall back to opening without isolation?`,
      'Open Without Isolation',
      'Skip Review'
    );
    if (fallback === 'Open Without Isolation') {
      try {
        await runProcess('code', buildCodeLaunchArgs(scanRoot, runPreRunCommandsTask));
      } catch {
        void vscode.window.showWarningMessage('Could not launch VS Code. Install workflow will continue without manual review.');
      }
    }
  }
}

function buildCodeLaunchArgs(targetPath: string, runPreRunCommandsTask: boolean): string[] {
  const args = ['--new-window', '--wait'];
  if (runPreRunCommandsTask) {
    args.push('--command', 'workbench.action.tasks.build');
  }
  args.push(targetPath);
  return args;
}

async function launchWindowsSandbox(scanRoot: string, runPreRunCommandsTask: boolean): Promise<void> {
  const sentinelPath = path.join(scanRoot, '.mcp-installer-sandbox-done');
  const launchScriptPath = path.join(scanRoot, '.mcp-installer-launch.cmd');
  const hostCodeExecutable = await resolveWindowsCodeExecutablePath();
  const hostCodeDir = path.dirname(hostCodeExecutable);
  const sandboxCodeExecutable = `C:\\vscode-app\\${path.basename(hostCodeExecutable)}`;

  // Remove any leftover sentinel from a previous run.
  try { await fs.rm(sentinelPath, { force: true }); } catch { /* ignore */ }

  // The launcher script writes the sentinel after VS Code exits inside the sandbox.
  const codeArgs = [
    '--new-window',
    '--wait',
    '--user-data-dir',
    'C:\\workspace\\.mcp-installer-vscode-data'
  ];

  if (runPreRunCommandsTask) {
    codeArgs.push('--command', 'workbench.action.tasks.build');
  }

  codeArgs.push('C:\\workspace');

  const codeCommand = quoteWindowsCommand([sandboxCodeExecutable, ...codeArgs]);
  const launchScript = [
    '@echo off',
    'setlocal',
    `${codeCommand}`,
    'if errorlevel 1 exit /b %errorlevel%',
    'echo done > C:\\workspace\\.mcp-installer-sandbox-done',
    'endlocal'
  ].join('\r\n');
  await fs.writeFile(launchScriptPath, `${launchScript}\r\n`, 'utf8');

  const wsb = [
    '<Configuration>',
    '  <MappedFolders>',
    '    <MappedFolder>',
    `      <HostFolder>${escapeXml(scanRoot)}</HostFolder>`,
    '      <SandboxFolder>C:\\workspace</SandboxFolder>',
    '      <ReadOnly>false</ReadOnly>',
    '    </MappedFolder>',
    '    <MappedFolder>',
    `      <HostFolder>${escapeXml(hostCodeDir)}</HostFolder>`,
    '      <SandboxFolder>C:\\vscode-app</SandboxFolder>',
    '      <ReadOnly>true</ReadOnly>',
    '    </MappedFolder>',
    '  </MappedFolders>',
    '  <LogonCommand>',
    '    <Command>cmd /c C:\\workspace\\.mcp-installer-launch.cmd</Command>',
    '  </LogonCommand>',
    '</Configuration>'
  ].join('\n');

  const wsbPath = path.join(scanRoot, '.mcp-installer-review.wsb');
  await fs.writeFile(wsbPath, wsb, 'utf8');

  // WindowsSandbox.exe is non-blocking — spawn and poll for sentinel.
  childProcess.spawn('WindowsSandbox.exe', [wsbPath], { detached: true, stdio: 'ignore' }).unref();

  void vscode.window.showInformationMessage(
    'Windows Sandbox launched. Review and edit files inside the sandbox, then close VS Code to signal completion. Installation will resume automatically.'
  );

  // Poll for sentinel; give up after 30 minutes.
  const timeoutMs = 30 * 60 * 1000;
  const pollIntervalMs = 2000;
  const start = Date.now();

  await new Promise<void>((resolve) => {
    const poll = setInterval(async () => {
      try {
        await fs.access(sentinelPath);
        clearInterval(poll);
        resolve();
      } catch {
        if (Date.now() - start > timeoutMs) {
          clearInterval(poll);
          resolve(); // Timed out — continue anyway.
        }
      }
    }, pollIntervalMs);
  });
}

async function resolveWindowsCodeExecutablePath(): Promise<string> {
  const candidates = [
    process.execPath,
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
    path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Microsoft VS Code', 'Code.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft VS Code', 'Code.exe')
  ].filter((candidate) => candidate && candidate.toLowerCase().endsWith('.exe'));

  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }

  try {
    const resolved = (await runProcessCapture('where', ['Code.exe'])).split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
    if (resolved) {
      return resolved;
    }
  } catch {
    // Ignore and fall through to failure.
  }

  throw new Error('Could not find Code.exe on the host machine for Windows Sandbox launch.');
}

function quoteWindowsCommand(parts: string[]): string {
  return parts.map((part) => {
    if (/^[A-Za-z0-9_./:\\-]+$/.test(part)) {
      return part;
    }
    return `"${part.replace(/"/g, '""')}"`;
  }).join(' ');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function runProcessCapture(command: string, args: string[]): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = childProcess.spawn(command, args, { shell: false });
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (data: Buffer) => chunks.push(data));
    child.on('error', (error) => reject(new Error(`Failed to run ${command}: ${error.message}`)));
    child.on('exit', (code) => {
      if (code === 0 || code === null) {
        resolve(Buffer.concat(chunks).toString('utf8'));
        return;
      }
      reject(new Error(`${command} exited with code ${code ?? 'unknown'}.`));
    });
  });
}

async function preparePreRunCommandsTask(scanRoot: string, preRunPlan: PreRunPlan, mode: IsolationMode): Promise<void> {
  const vscodeDir = path.join(scanRoot, '.vscode');
  await fs.mkdir(vscodeDir, { recursive: true });

  const commandsPath = path.join(vscodeDir, 'pre-run-commands.cmds');
  const psRunnerPath = path.join(vscodeDir, 'mcp-pre-run-runner.ps1');
  const shRunnerPath = path.join(vscodeDir, 'mcp-pre-run-runner.sh');
  const tasksPath = path.join(vscodeDir, 'tasks.json');

  const commandsFileLines = [
    '# MCP Installer pre-run commands source file (.cmds)',
    '# This file is intentionally non-executable and is consumed by MCP task runners inside the isolated VS Code session.',
    ...preRunPlan.lines
  ];

  const psRunnerLines = [
    '$ErrorActionPreference = "Stop"',
    '$commandsFile = Join-Path $PSScriptRoot "pre-run-commands.cmds"',
    'Write-Host "[MCP Installer] Running pre-run commands from $commandsFile"',
    'Get-Content $commandsFile | ForEach-Object {',
    '  $line = $_.Trim()',
    '  if ([string]::IsNullOrWhiteSpace($line)) { return }',
    '  if ($line.StartsWith("#skill ") -or $line.StartsWith("/skill ") -or $line.StartsWith("#skills ") -or $line.StartsWith("/skills ")) {',
    '    Write-Host "[MCP Installer] Skill command requires manual review in Copilot Chat: $line"',
    '    return',
    '  }',
    '  if ($line.StartsWith("#")) { return }',
    '  & cmd /c $line',
    '  if ($LASTEXITCODE -ne 0) { throw "Pre-run command failed with exit code $LASTEXITCODE: $line" }',
    '}',
    'Write-Host "[MCP Installer] Pre-run commands finished."'
  ];

  const shRunnerLines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'commands_file="$(dirname "$0")/pre-run-commands.cmds"',
    'echo "[MCP Installer] Running pre-run commands from ${commands_file}"',
    'while IFS= read -r raw_line || [ -n "$raw_line" ]; do',
    '  line="$(printf "%s" "$raw_line" | sed -e "s/^[[:space:]]*//" -e "s/[[:space:]]*$//")"',
    '  [ -z "$line" ] && continue',
    '  if [[ "$line" == "#skill "* || "$line" == "/skill "* || "$line" == "#skills "* || "$line" == "/skills "* ]]; then',
    '    echo "[MCP Installer] Skill command requires manual review in Copilot Chat: $line"',
    '    continue',
    '  fi',
    '  if [[ "$line" == "#"* ]]; then',
    '    continue',
    '  fi',
    '  bash -lc "$line"',
    'done < "$commands_file"',
    'echo "[MCP Installer] Pre-run commands finished."'
  ];

  // Always overwrite the .cmds source file for security and deterministic runs.
  await fs.writeFile(commandsPath, `${commandsFileLines.join('\n')}\n`, 'utf8');
  await fs.writeFile(psRunnerPath, `${psRunnerLines.join('\n')}\n`, 'utf8');
  await fs.writeFile(shRunnerPath, `${shRunnerLines.join('\n')}\n`, 'utf8');

  const useUnixTaskShell = isUnixLikeRuntime(mode);
  const taskCommand = useUnixTaskShell ? 'bash' : 'powershell';
  const taskArgs = useUnixTaskShell
    ? ['.vscode/mcp-pre-run-runner.sh']
    : ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', '.\\.vscode\\mcp-pre-run-runner.ps1'];

  const tasks = {
    version: '2.0.0',
    tasks: [
      {
        label: 'MCP: Run Pre-Run Commands',
        type: 'shell',
        command: taskCommand,
        args: taskArgs,
        group: { kind: 'build', isDefault: true },
        problemMatcher: [] as string[],
        presentation: {
          reveal: 'always',
          panel: 'shared',
          focus: true,
          clear: false
        }
      }
    ]
  };

  await fs.writeFile(tasksPath, `${JSON.stringify(tasks, null, 2)}\n`, 'utf8');
}

function isUnixLikeRuntime(mode: IsolationMode): boolean {
  if (mode === 'wsl' || mode === 'docker' || mode === 'podman') {
    return true;
  }

  if (mode === 'none') {
    return process.platform !== 'win32';
  }

  if (mode === 'os') {
    return process.platform !== 'win32';
  }

  return false;
}