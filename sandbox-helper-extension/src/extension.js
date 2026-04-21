const vscode = require('vscode');
const fs = require('fs/promises');
const path = require('path');

function activate(context) {
  const startCommand = vscode.commands.registerCommand('sandboxPreRunHelper.startWalkthrough', async () => {
    try {
      await runWalkthrough();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await vscode.window.showErrorMessage(`Sandbox pre-run helper failed: ${message}`);
    }
  });

  context.subscriptions.push(startCommand);
}

function deactivate() {}

async function runWalkthrough() {
  const workspaceFolder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (!workspaceFolder) {
    await vscode.window.showWarningMessage('Open the sandbox workspace folder before running the pre-run walkthrough.');
    return;
  }

  const workspaceRoot = workspaceFolder.uri.fsPath;
  const cmdsPath = path.join(workspaceRoot, '.vscode', 'pre-run-commands.cmds');

  const loginStep = await vscode.window.showInformationMessage(
    'Step 1/3: Sign in to GitHub Copilot in this sandbox VS Code window, then continue.',
    'Continue',
    'Open Accounts Menu',
    'Cancel'
  );

  if (loginStep === 'Open Accounts Menu') {
    await vscode.commands.executeCommand('workbench.action.accountsActivity');
    return;
  }

  if (loginStep !== 'Continue') {
    return;
  }

  const lines = await readPreRunLines(cmdsPath);
  const shellLines = lines.filter((line) => !isSkillLine(line));
  const skillLines = lines.filter((line) => isSkillLine(line));

  const summary = `Loaded ${lines.length} pre-run line(s): ${shellLines.length} shell command(s), ${skillLines.length} skill prompt(s).`;
  await vscode.window.showInformationMessage(summary);

  if (shellLines.length > 0) {
    const runShell = await vscode.window.showInformationMessage(
      'Step 2/3: Run shell commands in the integrated terminal?',
      'Run Shell Commands',
      'Skip',
      'Cancel'
    );

    if (runShell === 'Cancel') {
      return;
    }

    if (runShell === 'Run Shell Commands') {
      const terminal = vscode.window.createTerminal({ name: 'Sandbox Pre-Run Commands' });
      terminal.show(true);
      for (const cmd of shellLines) {
        terminal.sendText(cmd, true);
      }
    }
  }

  if (skillLines.length > 0) {
    const runSkills = await vscode.window.showInformationMessage(
      'Step 3/3: Dispatch skill prompts to Copilot Chat one-by-one?',
      'Start Skill Prompts',
      'Skip',
      'Cancel'
    );

    if (runSkills === 'Cancel') {
      return;
    }

    if (runSkills === 'Start Skill Prompts') {
      for (let i = 0; i < skillLines.length; i += 1) {
        const sourceLine = skillLines[i];
        const promptText = toSkillPrompt(sourceLine);

        const choice = await vscode.window.showInformationMessage(
          `Skill ${i + 1}/${skillLines.length}: ${promptText}`,
          'Send to Copilot Chat',
          'Copy Only',
          'Skip',
          'Cancel'
        );

        if (choice === 'Cancel') {
          break;
        }

        if (choice === 'Skip') {
          continue;
        }

        await vscode.env.clipboard.writeText(promptText);

        if (choice === 'Send to Copilot Chat') {
          try {
            await vscode.commands.executeCommand('workbench.action.chat.open', promptText);
          } catch {
            await vscode.window.showWarningMessage('Could not auto-open Copilot Chat. Prompt copied to clipboard.');
          }
        }
      }
    }
  }

  await vscode.window.showInformationMessage('Sandbox pre-run walkthrough completed.');
}

async function readPreRunLines(cmdsPath) {
  let raw;
  try {
    raw = await fs.readFile(cmdsPath, 'utf8');
  } catch {
    throw new Error(`Could not read pre-run commands file: ${cmdsPath}`);
  }

  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !line.startsWith('# MCP Installer'))
    .filter((line) => !line.startsWith('# This file is intentionally non-executable'));
}

function isSkillLine(line) {
  const lower = line.toLowerCase();
  return lower.startsWith('#skill ') || lower.startsWith('/skill ') || lower.startsWith('#skills ') || lower.startsWith('/skills ');
}

function toSkillPrompt(line) {
  const prompt = line.replace(/^([#/]skills?\s+)/i, '').trim();
  return prompt ? `/skill ${prompt}` : '/skill';
}

module.exports = {
  activate,
  deactivate
};
