import * as vscode from 'vscode';
import { runSourceWizard } from './sourceWizard';

export function activate(context: vscode.ExtensionContext) {
  const disposable = vscode.commands.registerCommand('mcp-installer.install', async () => {
    const input = await vscode.window.showInputBox({
      title: 'MCP Installer',
      prompt: 'Enter MCP URL or local file path',
      placeHolder: 'https://example.com/mcp.json or C:\\path\\to\\mcp.json',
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
