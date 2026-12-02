import * as vscode from 'vscode';
import { renderHtml, webviewOptions } from '../webviewHtml';
import { LogController, type HistoryTarget, type LogServices } from './logController';

const VIEW_TYPE = 'kleio.log';
const PANEL_TYPE = 'kleio.logPanel';
const HISTORY_TYPE = 'kleio.history';

/** Owns every place where the log can be shown: the movable view and editor tabs. */
export class LogWebviews implements vscode.WebviewViewProvider, vscode.Disposable {
  /** Log views with a way to bring each of them to the front. */
  private readonly controllers = new Map<LogController, () => void>();
  private readonly histories = new Set<LogController>();
  private pendingReveal?: string;
  private readonly panels = new Set<vscode.WebviewPanel>();
  private orphanTimer?: NodeJS.Timeout;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly services: LogServices) {
    this.disposables.push(
      vscode.window.registerWebviewViewProvider(VIEW_TYPE, this, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
      vscode.window.registerWebviewPanelSerializer(PANEL_TYPE, {
        deserializeWebviewPanel: async (panel) => this.attachPanel(panel, true),
      }),
      vscode.window.tabGroups.onDidChangeTabs(() => this.lookForOrphans()),
    );
    this.lookForOrphans();
  }

  /**
   * A restart of the extension host leaves the log tabs in the editor, but the editor never hands them over to
   * the new host: they stay on screen and no button works. Such a tab, once shown and still not taken up, is
   * replaced by a new log in its place. The delay lets the editor hand over the tabs it does restore.
   */
  private lookForOrphans(): void {
    clearTimeout(this.orphanTimer);
    this.orphanTimer = setTimeout(() => void this.replaceOrphans(), 1500);
  }

  private async replaceOrphans(): Promise<void> {
    for (const group of vscode.window.tabGroups.all) {
      const tab = group.activeTab;
      if (!(tab?.input instanceof vscode.TabInputWebview) || !tab.input.viewType.endsWith(PANEL_TYPE))
        continue;
      const shown = [...this.panels].some((p) => p.visible && p.viewColumn === group.viewColumn);
      if (shown) continue;
      const index = group.tabs.indexOf(tab);
      this.services.log.info(`log tab in column ${group.viewColumn} was left by the previous host: replaced`);
      await vscode.window.tabGroups.close(tab, true);
      this.openInEditor(group.viewColumn).reveal(group.viewColumn);
      await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', value: index + 1 });
    }
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = webviewOptions(this.services.context.extensionUri);
    view.webview.html = renderHtml(view.webview, this.services.context.extensionUri, 'log');
    const controller = this.track(new LogController(view.webview, this.services), () => view.show(true));
    this.services.log.info(`log view #${controller.id}: created in the panel`);
    view.onDidDispose(() => this.untrack(controller));
  }

  openInEditor(column = vscode.ViewColumn.Active): vscode.WebviewPanel {
    const panel = vscode.window.createWebviewPanel(PANEL_TYPE, 'Git Log', column, {
      ...webviewOptions(this.services.context.extensionUri),
      retainContextWhenHidden: true,
    });
    this.attachPanel(panel);
    return panel;
  }

  async openInNewWindow(): Promise<void> {
    const panel = this.openInEditor();
    panel.reveal();
    await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
  }

  /** Shows the commit in the log, opening the log view first when none is open. */
  async revealCommit(hash: string): Promise<void> {
    const [first] = this.controllers;
    if (!first) {
      this.pendingReveal = hash;
      await vscode.commands.executeCommand('kleio.log.focus');
      return;
    }
    for (const controller of this.controllers.keys()) controller.revealCommit(hash);
    first[1]();
  }

  openHistory(target: HistoryTarget): void {
    const panel = vscode.window.createWebviewPanel(HISTORY_TYPE, target.title, vscode.ViewColumn.Active, {
      ...webviewOptions(this.services.context.extensionUri),
      retainContextWhenHidden: true,
    });
    panel.iconPath = vscode.Uri.joinPath(this.services.context.extensionUri, 'media', 'history.svg');
    panel.webview.html = renderHtml(panel.webview, this.services.context.extensionUri, 'log');
    const controller = new LogController(panel.webview, this.services, target, (hash) =>
      this.revealCommit(hash),
    );
    this.histories.add(controller);
    panel.onDidDispose(() => {
      controller.dispose();
      this.histories.delete(controller);
    });
  }

  private attachPanel(panel: vscode.WebviewPanel, restored = false): void {
    panel.iconPath = vscode.Uri.joinPath(this.services.context.extensionUri, 'media', 'kleio.svg');
    panel.webview.options = webviewOptions(this.services.context.extensionUri);
    panel.webview.html = renderHtml(panel.webview, this.services.context.extensionUri, 'log');
    const controller = this.track(new LogController(panel.webview, this.services), () =>
      panel.reveal(undefined, true),
    );
    this.services.log.info(
      `log view #${controller.id}: ${restored ? 'restored' : 'created'} in an editor tab`,
    );
    this.panels.add(panel);
    panel.onDidDispose(() => {
      this.panels.delete(panel);
      this.untrack(controller);
    });
  }

  private track(controller: LogController, reveal: () => void): LogController {
    this.controllers.set(controller, reveal);
    if (this.pendingReveal) {
      controller.revealCommit(this.pendingReveal);
      this.pendingReveal = undefined;
    }
    return controller;
  }

  private untrack(controller: LogController): void {
    controller.dispose();
    this.controllers.delete(controller);
  }

  dispose(): void {
    clearTimeout(this.orphanTimer);
    for (const controller of [...this.controllers.keys(), ...this.histories]) controller.dispose();
    for (const d of this.disposables) d.dispose();
  }
}
