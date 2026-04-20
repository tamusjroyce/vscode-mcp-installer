import * as vscode from 'vscode';
import { runSourceWizard } from './sourceWizard';

export function activate(context: vscode.ExtensionContext) {
  const disposable = vscode.commands.registerCommand('mcp-installer.install', async () => {
    const input = await vscode.window.showInputBox({
      title: 'MCP Installer',
      prompt: 'Enter a git URL, download URL, local directory, or zip file path',
      placeHolder: 'https://example.com/name/repo.git  or  C:\\path\\to\\directory  or  C:\\path\\downloads\\repo.zip',
      ignoreFocusOut: true,
      validateInput: (value: string) => {
        if (!value || !value.trim()) {
          return 'URL or file path is required';
        }
        return null;
      }
    });

    if (!input) {
      return;
    }

    try {
      await runSourceWizard(input);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown installer error.';
      await vscode.window.showErrorMessage(`MCP installer failed: ${message}`);
    }
  });

  context.subscriptions.push(disposable);
}

export function deactivate() {}
