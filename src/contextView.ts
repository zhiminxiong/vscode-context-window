import * as vscode from 'vscode';
import { lockPanelGroup, showPanelInNewWindow } from './auxiliaryWindow';
import { Renderer, FileContentInfo, statFile, stampsEqual } from './renderer';
import { resolveSemanticRules, resolveRawTokenColors, resolveSemanticSelectorStyles, SemanticSelectorStyles } from './themeColorResolver';
import { getGrammarMaps, getGrammarContent, getLanguageConfiguration } from './grammarRegistry';
import { blameLine, blameLineDiff, openBlameDiff } from './lineBlame';
import { debugLog, loggingEnabled } from './log';
import { enclosingSymbolRange, relocateSymbolsByName } from './enclosingSymbol';
import { collectCallerLocationsAt } from './findRelation';
import { RelationImplementationList } from './callRelation';
import { CacheKey, cacheKeyEquals, cacheKeyNone, createCacheKey } from './wordCacheKey';

export const FLOAT_CONTEXT_VIEW_TYPE = 'FloatContextView';

enum UpdateMode {
    Live = 'live',
    Sticky = 'sticky',
}

type JumpMode = 'definition' | 'typeDefinition' | 'implementation' | 'references' | 'relation';

const JUMP_MODES: readonly JumpMode[] = ['definition', 'typeDefinition', 'implementation', 'references', 'relation'];

const JUMP_PROVIDER_COMMAND: Record<Exclude<JumpMode, 'relation'>, string> = {
    definition: 'vscode.executeDefinitionProvider',
    typeDefinition: 'vscode.executeTypeDefinitionProvider',
    implementation: 'vscode.executeImplementationProvider',
    references: 'vscode.executeReferenceProvider',
};
const maxHistorySize = 50;
const MOUSE_RELEASE_DELAY = 300;   // 鼠标松开检测延时（ms）
const INITIAL_UPDATE_DELAY = 2000; // 初始化后保底更新延时（ms）
const PROGRESS_TIMEOUT_MS = 10 * 60 * 1000; // 语言服务把请求挂死时，进度条最多转这么久

interface HistoryInfo {
    content: FileContentInfo | undefined;
    // 「返回该条时光标应落回的位置」，均为 0-based，-1 表示未知。
    // navigateLine 由来源侧写入（离开该段时点击的行）；navigateColumn 是同一次点击的列，
    // 有了列才能精确回到当初点出去的那个 token，否则前端只能退回行尾。
    navigateLine: number;
    navigateColumn: number;
    // 这一跳落到的符号名，供顶栏跳转链（foo → bar → baz）显示。
    symbolName: string;
}

// 跳转链只存指针，正文重载后再从磁盘读。workspaceState 跟工作区走。
const SESSION_STATE_KEY = 'contextView.session';
const SESSION_VERSION = 1;
const SESSION_PERSIST_DELAY = 200;

interface PersistedTrailEntry {
    uri: string;
    range: {
        start: { line: number; character: number };
        end: { line: number; character: number };
    };
    navigateLine: number;
    navigateColumn: number;
    symbolName: string;
}

interface PersistedSession {
    version: number;
    historyIndex: number;
    pinned: boolean;
    history: PersistedTrailEntry[];
}

export class ContextWindowProvider implements vscode.WebviewViewProvider, vscode.WebviewPanelSerializer {
    // Add a new property to cache the last content
    private _history: HistoryInfo[] = [];
    private _historyIndex: number = 0;

    private _mousePressed: boolean = false;
    private _mouseTimer?: NodeJS.Timeout;  // 添加timer引用

    private _keyboardUpdateTimer: NodeJS.Timeout | null = null;
    private _lastKeyboardUpdateTime = 0;
    private readonly _keyboardUpdateDebounce = 500;

    private _initialUpdateTimer?: NodeJS.Timeout; // 构造时的保底更新延时引用

    //private static readonly outputChannel = vscode.window.createOutputChannel('Context View');

    private currentUri: vscode.Uri | undefined = undefined;
    private currentLine: number = 0; // 添加行号存储
    private currentColumn: number = 0; // 与 currentLine 配对的列号（0-based）
    public static readonly viewType = 'contextView.context';

    private static readonly pinnedContext = 'contextView.contextWindow.isPinned';

    private readonly _disposables: vscode.Disposable[] = [];
    private readonly _extensionUri: vscode.Uri;

    private readonly _renderer = new Renderer();

    private _view?: vscode.WebviewView;
    private _currentCacheKey: CacheKey = cacheKeyNone;
    private _loading?: { cts: vscode.CancellationTokenSource };

    private _updateMode = UpdateMode.Sticky;
    private _pinned = false;
    private _currentPanel?: vscode.WebviewPanel; // 添加成员变量存储当前面板
    private _detaching?: Promise<void>; // 独立窗口正在打开，防止重入建出第二个面板
    private _pickItems: any[] | undefined; // 添加成员变量存储选择项

    private _themeListener: vscode.Disposable | undefined;

    private _isFirstStart: boolean = true;
    private _lastUpdateEditor: vscode.TextEditor | undefined;

    private _lastContentHash: string | undefined;  // 最近一次的内容标识
    private _lastContent: FileContentInfo | undefined;  // 最近一次的内容
    private _semanticRulesLanguageId: string | undefined;  // 最近一次按该语言解析过语义配色

    // 内容请求按开始顺序编号。进度条只归最新那一号；界面只往前走，
    // 比已刷出内容更早的请求晚到时直接丢弃（语言服务的请求取消不了，挂着也不影响）。
    private _requestSeq = 0;
    private _shownSeq = 0;
    private _progressSeq = 0;  // 0：没有在等的请求
    private _progressTimer?: ReturnType<typeof setTimeout>;
    /** Find Relation (in ContextView) 会自己按点击位置跳，避免 jumpMode 写入后再用主编辑器光标刷一次。 */
    private _skipJumpModeContentRefresh = false;
    private _listImplementationsAt?: (
        uri: vscode.Uri,
        position: vscode.Position,
        reqId: number,
        onPartial?: (list: RelationImplementationList) => void
    ) => Promise<RelationImplementationList>;

    private _persistTimer?: NodeJS.Timeout;
    private _restorePromise?: Promise<void>;
    private _restoredSession = false;

    // —— 对齐 VSCode ModelSemanticColoring 的 semantic 异步补取（内容先出、data 后覆盖）——
    // 内容下发后不阻塞，延迟(debounce)向语言服务器取整篇 semantic data，取到再单独postMessage 下发。
    private _semanticTimer: NodeJS.Timeout | null = null;
    private _semanticCts?: vscode.CancellationTokenSource;
    // 自适应 debounce：对齐 VSCode 的 min 300 / max 2000 + SlidingWindowAverage(6)。
    private _semanticDelays: number[] = [];
    private static readonly SEMANTIC_MIN_DELAY = 300;
    private static readonly SEMANTIC_MAX_DELAY = 2000;
    // 取不到语义 token 时的重试间隔（ms）。语言服务（rust-analyzer 等）在窗口重载后才注册 provider，
    // 面板内容往往先于它渲染；主编辑器靠 provider 的变更事件刷新，这里没有该事件，只能隔一阵再取。
    // 首次请求另计（约 0.3s），加上这些间隔总计约 1 分钟。
    private static readonly SEMANTIC_RETRY_DELAYS = [1000, 2000, 4000, 8000, 15000, 30000];

    setImplementationLister(lister: NonNullable<ContextWindowProvider['_listImplementationsAt']>): void {
        this._listImplementationsAt = lister;
    }

    constructor(
        private readonly _context: vscode.ExtensionContext,
    ) {
        this._extensionUri = this._context.extensionUri;
        const saved = this.readPersistedSession();
        if (saved?.pinned) {
            this._pinned = true;
            void vscode.commands.executeCommand('setContext', ContextWindowProvider.pinnedContext, true);
        }
        // 监听主题变化：除主题名外，同步下发新主题解析出的语义配色，使 Monaco 实时跟随 VSCode 配色
        this._themeListener = vscode.window.onDidChangeActiveColorTheme(theme => {
            this.postThemeUpdate(this._resolveLanguageId(), theme);
        });

        // 监听编辑器配置变化
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('editor')) {
                const updatedConfig = this._getVSCodeEditorConfiguration();
                // 语义/TextMate 配色的用户覆盖变了：重新下发配色并重建 Monaco 主题，无需重新加载窗口。
                if (e.affectsConfiguration('editor.semanticTokenColorCustomizations') ||
                    e.affectsConfiguration('editor.tokenColorCustomizations')) {
                    this.postThemeUpdate(this._resolveLanguageId());
                }
                // 指令高亮（#include 等）的配色/字重，或括号对着色开关变化时，同步最新 contextEditorCfg，
                // 使 webview 内的对应样式与 VSCode 保持一致。
                if (e.affectsConfiguration('editor.tokenColorCustomizations') ||
                    e.affectsConfiguration('editor.fontWeight') ||
                    e.affectsConfiguration('editor.bracketPairColorization.enabled') ||
                    e.affectsConfiguration('editor.bracketPairColorization.independentColorPoolPerBracketType') ||
                    // 主编辑器 sticky scroll 开关变化时，若本插件未显式设置（跟随模式），
                    // 需回推最新有效值刷新 webview 的粘附行显示。
                    e.affectsConfiguration('editor.stickyScroll.enabled')) {
                    this.postMessageToWebview({
                        type: 'updateContextEditorCfg',
                        contextEditorCfg: updatedConfig.contextEditorCfg,
                        customThemeRules: updatedConfig.customThemeRules
                    });
                }
            }
            if (e.affectsConfiguration('contextView.logging')) {
                const updated = this._getVSCodeEditorConfiguration();
                this.postMessageToWebview({
                    type: 'updateContextEditorCfg',
                    contextEditorCfg: updated.contextEditorCfg,
                    customThemeRules: updated.customThemeRules
                });
            }
            if (e.affectsConfiguration('contextView.contextWindow')) {
                if (this._behaviorOnlySettingChanged(e)) {
                    const cw = vscode.workspace.getConfiguration('contextView.contextWindow');
                    this.postMessageToWebview({
                        type: 'updateViewFlags',
                        doubleClickSelectsBracketPair: cw.get('doubleClickSelectsBracketPair', true),
                        jumpTrail: cw.get('jumpTrail', true),
                        lineBlame: cw.get('lineBlame', true),
                        enableHover: cw.get('enableHover', false),
                        stickyScroll: this._resolveStickyScrollEnabled(
                            cw,
                            vscode.workspace.getConfiguration('editor')
                        ),
                        jumpMode: normalizeJumpMode(cw.get('jumpMode', 'definition'))
                    });
                    if (e.affectsConfiguration('contextView.contextWindow.jumpMode')) {
                        this.postMessageToWebview({ type: 'clearDefinitionList' });
                        this.invalidateCacheKey();
                        if (!this._skipJumpModeContentRefresh) {
                            this.update();
                        }
                    }
                    return;
                }
                // 重新获取配置并发送给webview
                const newConfig = this._getVSCodeEditorConfiguration();
                this.postMessageToWebview({
                    type: 'updateContextEditorCfg',
                    contextEditorCfg: newConfig.contextEditorCfg,
                    customThemeRules: newConfig.customThemeRules
                });
                this.updateConfiguration();
                if (e.affectsConfiguration('contextView.contextWindow.jumpMode')) {
                    this.postMessageToWebview({ type: 'clearDefinitionList' });
                    this.invalidateCacheKey();
                    if (!this._skipJumpModeContentRefresh) {
                        this.update();
                    }
                }
            }
        }, null, this._disposables);

        // when the extension is deactivated，clean up resources
        this._disposables.push(
            vscode.Disposable.from({
                dispose: () => {
                    if (this._currentPanel) {
                        this._currentPanel.dispose();
                        this._currentPanel = undefined;
                    }
                }
            })
        );
        let lastDocumentVersion: number | undefined;
        // 修改选择变化事件处理
        vscode.window.onDidChangeTextEditorSelection((e) => {
            // 跳过非空选区的更新
            if (!e.selections[0].isEmpty) {
                return;
            }

            const currentDocumentVersion = e.textEditor.document.version;

            // 检查是否是输入事件（文档版本变化）
            if (lastDocumentVersion && currentDocumentVersion !== lastDocumentVersion) {
                // 输入事件（文档版本变化）：仅记录版本，不触发更新
                lastDocumentVersion = currentDocumentVersion;
                return;
            }

            lastDocumentVersion = currentDocumentVersion;

            //console.log('[definition] onDidChangeTextEditorSelection: ', e);

            // 只处理鼠标和键盘触发的事件
            if (e.kind === vscode.TextEditorSelectionChangeKind.Mouse || 
                e.kind === vscode.TextEditorSelectionChangeKind.Keyboard) {
                
                if (e.kind === vscode.TextEditorSelectionChangeKind.Mouse) {
                    // 鼠标事件：标记需要更新，但等待鼠标松开
                    this._mousePressed = true;

                    // 清除之前的timer
                    if (this._mouseTimer) {
                        clearTimeout(this._mouseTimer);
                    }
                    
                    // 设置一个延时检测鼠标松开状态
                    this._mouseTimer = setTimeout(() => {
                        if (this._mousePressed) {
                            this._mousePressed = false;
                            const editor = vscode.window.activeTextEditor;
                            if (editor?.selection.isEmpty) {
                                this.update();
                            }
                        }
                    }, MOUSE_RELEASE_DELAY);
                } else {
                    // 键盘事件：直接更新
                    this._handleKeyboardUpdate();
                }
            }
        }, null, this._disposables);

        this._renderer.needsRender(() => {
            //console.log('[definition] needsRender update');
            this.update(/* force */ true);
        }, undefined, this._disposables);

        this.updateConfiguration();
        //this.update(); // 此时view还未创建，无法更新

        // Add delayed initial update，保底更新
        this._initialUpdateTimer = setTimeout(() => {
            this._initialUpdateTimer = undefined;
            void this.runInitialUpdate();
        }, INITIAL_UPDATE_DELAY);

        // listen for language status changes
        vscode.languages.onDidChangeDiagnostics(e => {
            if (!this._isFirstStart)
                return;
            this._isFirstStart = false;
            const editor = vscode.window.activeTextEditor;
            
            if (editor && e.uris.some(uri => uri.toString() === editor.document.uri.toString())) {
                //console.log('[definition] Document diagnostics updated, updating definitions');
                void this.restoreSession().then(() => {
                    if (this._pinned || this._restoredSession) {
                        return;
                    }
                    this.update(/* force */ true);
                });
            }
        }, null, this._disposables);
    }

    async deserializeWebviewPanel(webviewPanel: vscode.WebviewPanel, _state: any): Promise<void> {
        this._currentPanel = webviewPanel;
        this.applyWebviewOptions(webviewPanel.webview);
        this.resetWebviewPanel(webviewPanel);
        await this.restoreSession();
        this.revealRestoredContent();
    }

    // 键盘更新防抖方法
    private _handleKeyboardUpdate() {
        const now = Date.now();
        
        // 清除之前的timer
        if (this._keyboardUpdateTimer) {
            clearTimeout(this._keyboardUpdateTimer);
        }
        
        // 如果距离上次更新时间太短，使用防抖
        if (now - this._lastKeyboardUpdateTime < this._keyboardUpdateDebounce) {
            this._keyboardUpdateTimer = setTimeout(() => {
                this._performKeyboardUpdate();
            }, this._keyboardUpdateDebounce);
        } else {
            // 直接更新
            this._performKeyboardUpdate();
        }
    }

    // 执行键盘更新
    private _performKeyboardUpdate() {
        this._lastKeyboardUpdateTime = Date.now();
        
        // 使用异步方式执行更新，避免阻塞键盘响应
        setImmediate(() => {
            this.update();
        });
    }

    private getCurrentContent() : HistoryInfo {
        return (this._history && this._history.length > this._historyIndex)
            ? this._history[this._historyIndex]
            : { content: undefined, navigateLine: -1, navigateColumn: -1, symbolName: '' };
    }

    // fromLine / fromColumn：离开「当前这一条」时用户点击的位置（0-based），写回旧的当前条，
    // 返回时据此把光标精确放回当初点出去的那个 token 上。只有行没有列时前端只能退到行尾，
    // 光标会落在无关标识符上（Monaco 的同词高亮跟着跑偏）。
    // symbolName：落到的符号名；缺省则从定义 range 截标识符。
    private addToHistory(contentInfo: FileContentInfo, fromLine: number =-1, fromColumn: number =-1, symbolName?: string) {
        //console.log('[definition] add history from line', fromLine, 'column', fromColumn);
        const name = (symbolName && symbolName.trim()) || nameFromContent(contentInfo);
        const current = this._history[this._historyIndex];
        // 已经停在这个定义上再点它（或点到同一处的另一次调用）不再叠一条。
        if (current && this.isSameHistoryTarget(current, contentInfo, name)) {
            return;
        }
        // 清除_historyIndex后的内容
        this._history = this._history.slice(0, this._historyIndex + 1);
        this._history.push({ content: contentInfo, navigateLine: -1, navigateColumn: -1, symbolName: name });
        this._historyIndex++;

        this._history[this._historyIndex-1].navigateLine = fromLine;
        this._history[this._historyIndex-1].navigateColumn = fromColumn;

        // this._history.forEach(element => {
        //     console.log('[definition] history element', element);
        // });

        if (this._history.length > maxHistorySize) {
            this._history.shift();
            this._historyIndex--;
        }
        this.schedulePersist();
    }

    /** 同一文件、同一行、同一个名字，视为同一次跳转。 */
    private isSameHistoryTarget(current: HistoryInfo, next: FileContentInfo, name: string): boolean {
        const shown = current.content;
        if (!shown?.jmpUri || !next?.jmpUri || shown.jmpUri !== next.jmpUri) {
            return false;
        }
        const shownLine = shown.range?.start?.line;
        const nextLine = next.range?.start?.line;
        if (typeof shownLine !== 'number' || shownLine !== nextLine) {
            return false;
        }
        const shownName = current.symbolName || nameFromContent(shown);
        if (shownName && name) {
            return shownName === name;
        }
        return shown.range?.start?.character === next.range?.start?.character;
    }

    private applyWebviewOptions(webview: vscode.Webview): void {
        webview.options = {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.joinPath(this._extensionUri, 'media'),
                vscode.Uri.joinPath(this._extensionUri, 'node_modules', 'monaco-editor'),
                vscode.Uri.joinPath(this._extensionUri, 'node_modules', 'vscode-oniguruma')
            ]
        };
    }

    private readPersistedSession(): PersistedSession | undefined {
        const raw = this._context.workspaceState.get<PersistedSession>(SESSION_STATE_KEY);
        if (!raw || raw.version !== SESSION_VERSION || !Array.isArray(raw.history)) {
            return undefined;
        }
        return raw;
    }

    private schedulePersist(): void {
        if (this._persistTimer) {
            clearTimeout(this._persistTimer);
        }
        this._persistTimer = setTimeout(() => {
            this._persistTimer = undefined;
            this.flushPersist();
        }, SESSION_PERSIST_DELAY);
    }

    private flushPersist(): void {
        if (this._persistTimer) {
            clearTimeout(this._persistTimer);
            this._persistTimer = undefined;
        }
        const history: PersistedTrailEntry[] = [];
        for (const h of this._history) {
            const uri = h.content?.jmpUri;
            if (!uri) {
                continue;
            }
            history.push({
                uri,
                range: h.content!.range,
                navigateLine: h.navigateLine,
                navigateColumn: h.navigateColumn,
                symbolName: h.symbolName || ''
            });
        }
        const session: PersistedSession = {
            version: SESSION_VERSION,
            historyIndex: Math.max(0, Math.min(this._historyIndex, Math.max(0, history.length - 1))),
            pinned: this._pinned,
            history
        };
        void this._context.workspaceState.update(SESSION_STATE_KEY, session);
    }

    private restoreSession(): Promise<void> {
        if (!this._restorePromise) {
            this._restorePromise = this.doRestoreSession();
        }
        return this._restorePromise;
    }

    private async doRestoreSession(): Promise<void> {
        const saved = this.readPersistedSession();
        if (!saved || saved.history.length === 0) {
            return;
        }
        const restored: HistoryInfo[] = [];
        let newIndex = 0;
        for (let i = 0; i < saved.history.length; i++) {
            const entry = saved.history[i];
            const content = await this.rehydrateEntry(entry);
            if (!content) {
                continue;
            }
            restored.push({
                content,
                navigateLine: typeof entry.navigateLine === 'number' ? entry.navigateLine : -1,
                navigateColumn: typeof entry.navigateColumn === 'number' ? entry.navigateColumn : -1,
                symbolName: entry.symbolName || nameFromContent(content)
            });
            if (i <= saved.historyIndex) {
                newIndex = restored.length - 1;
            }
        }
        if (!restored.length) {
            return;
        }
        this._history = restored;
        this._historyIndex = newIndex;
        this._restoredSession = true;
        this._pinned = !!saved.pinned;
        void vscode.commands.executeCommand('setContext', ContextWindowProvider.pinnedContext, this._pinned);
        const cur = this.getCurrentContent();
        if (cur.content?.jmpUri) {
            try {
                this.currentUri = vscode.Uri.parse(cur.content.jmpUri);
            } catch {
                this.currentUri = undefined;
            }
            this.currentLine = cur.content.range?.start?.line ?? 0;
            this.currentColumn = cur.content.range?.start?.character ?? 0;
        }
    }

    private async rehydrateEntry(entry: PersistedTrailEntry): Promise<FileContentInfo | undefined> {
        if (!entry || typeof entry.uri !== 'string' || !entry.range?.start || !entry.range?.end) {
            return undefined;
        }
        try {
            const uri = vscode.Uri.parse(entry.uri);
            const range = new vscode.Range(
                new vscode.Position(Math.max(0, entry.range.start.line), Math.max(0, entry.range.start.character)),
                new vscode.Position(Math.max(0, entry.range.end.line), Math.max(0, entry.range.end.character))
            );
            return await this._renderer.renderUriRange(uri, range);
        } catch {
            return undefined;
        }
    }

    private revealRestoredContent(): void {
        const cur = this.getCurrentContent();
        if (cur.content) {
            this.renderDirectly();
            void this.updateContent(cur.content);
        } else {
            this.postHistory();
        }
        this.postMessageToWebview({
            type: 'pinState',
            pinned: this._pinned
        });
        this.updateTitle();
    }

    // 下发主题与配色：主题名、语义规则、选择器样式（均随语言变）、TextMate 规则，webview 据此重建 Monaco 主题。
    // 主题切换、语言切换、editor.semanticTokenColorCustomizations / tokenColorCustomizations 变化共用。
    private postThemeUpdate(languageId: string | undefined, theme?: vscode.ColorTheme) {
        this.postMessageToWebview({
            type: 'updateTheme',
            theme: this._getVSCodeTheme(theme),
            themeSemanticRules: resolveSemanticRules(languageId),
            themeSemanticSelectorStyles: resolveSemanticSelectorStyles(languageId),
            // 方案 B：同步刷新「全部 textmate scope → 颜色」，使基础语法层实时跟随
            themeTextmateRules: this._isTextmateEnabled() ? resolveRawTokenColors() : undefined
        });
    }

    // 获取 VS Code 主题对应的 Monaco 主题
    private _getVSCodeTheme(theme?: vscode.ColorTheme): string {
        if (!theme) {
            theme = vscode.window.activeColorTheme;
        }

        switch (theme.kind) {
            case vscode.ColorThemeKind.Dark:
                return 'vs-dark';
            case vscode.ColorThemeKind.HighContrast:
                return 'hc-black';
            default:
                return 'vs';
        }
    }

    // 返回当前主题对应的配置键：lightThemeRules 或 darkThemeRules
    private getThemeRuleKey(): 'lightThemeRules' | 'darkThemeRules' {
        const current = this._getVSCodeTheme(); // 约定：返回 'vs'（light）或其他（dark/hc）
        return current === 'vs' ? 'lightThemeRules' : 'darkThemeRules';
    }

    // 读取当前主题的规则数组（仅 rules）
    private getThemeRules(): any[] {
        const cfg = vscode.workspace.getConfiguration('contextView.contextWindow');
        const key = this.getThemeRuleKey();
        const rules = cfg.get<any[]>(key, []);
        return Array.isArray(rules) ? rules : [];
    }

    // 写回当前主题的规则数组（仅 rules，global = true）
    private async setThemeRules(rules: any[]): Promise<void> {
        const cfg = vscode.workspace.getConfiguration('contextView.contextWindow');
        const key = this.getThemeRuleKey();
        await cfg.update(key, rules, true);
    }

    // upsert：按 token 更新/新增一条规则（仅 foreground/fontStyle）
    private upsertRule(rules: any[], token: string, patch: { foreground?: string; fontStyle?: string }): any[] {
        const idx = rules.findIndex(r => r && r.token === token);
        if (idx >= 0) {
            // 克隆原条目，按需求设置或清除字段（patch 中不存在则清空）
            const base = { ...rules[idx] };
            base.token = token;

            if (Object.prototype.hasOwnProperty.call(patch, 'foreground')) {
                base.foreground = patch.foreground;
            } else {
                delete base.foreground;
            }

            if (Object.prototype.hasOwnProperty.call(patch, 'fontStyle')) {
                base.fontStyle = patch.fontStyle;
            } else {
                delete base.fontStyle;
            }

            const out = rules.slice();
            out[idx] = base;
            return out;
        } else {
            // 新增：只包含 token 和 patch 中存在的字段
            const next: any = { token };
            if (Object.prototype.hasOwnProperty.call(patch, 'foreground')) {
                next.foreground = patch.foreground;
            }
            if (Object.prototype.hasOwnProperty.call(patch, 'fontStyle')) {
                next.fontStyle = patch.fontStyle;
            }
            return [...rules, next];
        }
    }

    // 基础语法层是否用真实 TextMate：仅在非默认模式（useDefaultTokenizer 关闭）下启用，
    // 默认模式纯用 Monaco 内置 Monarch。原 useTextmateGrammar 开关已移除，非默认模式直接走 TextMate。
    private _isTextmateEnabled(): boolean {
        return !vscode.workspace
            .getConfiguration('contextView.contextWindow')
            .get<boolean>('useDefaultTokenizer', true);
    }

    /** Footer view flags only — do not rebuild theme/editor chrome. */
    private _behaviorOnlySettingChanged(e: vscode.ConfigurationChangeEvent): boolean {
        if (!e.affectsConfiguration('contextView.contextWindow')) {
            return false;
        }
        const appearance = [
            'updateMode', 'jumpTrailMaxItems', 'lineBlameHover',
            'fontSize', 'fontFamily', 'minimap', 'useDefaultTokenizer', 'fixToken',
            'fixStickyScroll', 'occurrencesHighlight', 'contextDoubleClickSelectsSymbol',
            'selectionBackground', 'inactiveSelectionBackground',
            'selectionHighlightBackground', 'selectionHighlightBorder', 'cacheSizeLimit'
        ];
        return appearance.every(key => !e.affectsConfiguration(`contextView.contextWindow.${key}`));
    }

    // 解析 Sticky Scroll 的有效开关值（三态 → 布尔）。
    //插件自身配置 contextView.contextWindow.stickyScroll：
    //   · 未设置（null / undefined）→ 跟随主编辑器 editor.stickyScroll.enabled（保持与VSCode 同步）；
    //   · 显式 true/false → 以插件设置为准（右键菜单切换会写入此项，从而覆盖 VSCode 全局值）。
    private _resolveStickyScrollEnabled(
        contextWindowConfig: vscode.WorkspaceConfiguration,
        editorConfig: vscode.WorkspaceConfiguration
    ): boolean {
        const own = contextWindowConfig.get<boolean | null>('stickyScroll', null);
        if (typeof own === 'boolean') {
            return own;
        }
        // 未设置：跟随主编辑器全局开关（VSCode 默认 true）。
        return editorConfig.get<boolean>('stickyScroll.enabled', true);
    }

    // 持久化跳转链顶栏开关：右键菜单切换时由 webview 发来，写入用户全局配置。
    // 写入后 onDidChangeConfiguration 会通过 updateContextEditorCfg 把最新值广播回 webview。
    private async handleSetLineBlame(message: any) {
        try {
            const value = !!message?.value;
            const cfg = vscode.workspace.getConfiguration('contextView.contextWindow');
            await cfg.update('lineBlame', value, true);
        } catch (err) {
            console.error('[context-window] setLineBlame failed:', err);
        }
    }

    // 行 blame 浮窗提交信息里的 http(s) 链接。webview CSP 禁跳转，由这边打开。
    private async handleOpenExternal(message: any) {
        const raw = String(message?.url ?? '').trim();
        if (!raw) {
            return;
        }
        try {
            const uri = vscode.Uri.parse(raw);
            if (uri.scheme !== 'http' && uri.scheme !== 'https') {
                return;
            }
            await vscode.env.openExternal(uri);
        } catch (err) {
            console.error('[context-window] openExternal failed:', err);
        }
    }

    // 浮窗 Changes：在主编辑区打开 previousSha ↔ sha 的文件 diff。
    private async handleOpenLineBlameChanges(message: any) {
        const uri = String(message?.uri ?? '');
        const previousSha = String(message?.previousSha ?? '');
        const sha = String(message?.sha ?? '');
        const workingTree = !!message?.workingTree;
        const line = message?.line | 0;
        if (!uri || (!sha && !workingTree)) {
            return;
        }
        try {
            await openBlameDiff(uri, previousSha, sha, { workingTree, line });
        } catch (err) {
            console.error('[context-window] openLineBlameChanges failed:', err);
            vscode.window.showErrorMessage('Failed to open git changes');
        }
    }

    private async handleSetJumpTrail(message: any) {
        try {
            const value = !!message?.value;
            const cfg = vscode.workspace.getConfiguration('contextView.contextWindow');
            await cfg.update('jumpTrail', value, true);
        } catch (err) {
            console.error('[context-window] setJumpTrail failed:', err);
        }
    }

    // 底栏上拉列表切换跳转模式。写入后走 updateViewFlags，只同步模式并按新 provider 重查，不重建主题。
    private async handleSetJumpMode(message: any) {
        try {
            const mode = normalizeJumpMode(message?.mode);
            const cfg = vscode.workspace.getConfiguration('contextView.contextWindow');
            await cfg.update('jumpMode', mode, true);
        } catch (err) {
            console.error('[context-window] setJumpMode failed:', err);
        }
    }

    private async handleSetUpdateMode(message: any) {
        try {
            const mode = message?.value === 'sticky' ? 'sticky' : 'live';
            const cfg = vscode.workspace.getConfiguration('contextView.contextWindow');
            await cfg.update('updateMode', mode, true);
        } catch (err) {
            console.error('[context-window] setUpdateMode failed:', err);
        }
    }

    // 持久化 Sticky Scroll 开关：右键菜单切换时由webview 发来，写入插件自身配置（覆盖跟随 VSCode 的默认行为）。
    // 写入后 onDidChangeConfiguration 回调会通过 updateContextEditorCfg 把最新有效值广播回 webview。
    private async handleSetStickyScroll(message: any) {
        try {
            const value = !!message?.value;
            const cfg = vscode.workspace.getConfiguration('contextView.contextWindow');
            await cfg.update('stickyScroll', value, true);
        } catch (err) {
            console.error('[context-window] setStickyScroll failed:', err);
        }
    }

    // 从 editor.tokenColorCustomizations 读取 #include 等预处理指令的前景色。
    // 与扩展端 VSCode 装饰（registerDirectiveDecorations）取色保持一致，使 webview Monaco 高亮同源。
    private _readDirectiveColor(): string {
        const config = vscode.workspace.getConfiguration('editor.tokenColorCustomizations');
        const textMateRules = (config?.get('textMateRules') || []) as Array<{
            scope: string;
            settings: { foreground?: string };
        }>;
        for (const rule of textMateRules) {
            if (rule.scope === 'keyword.control.directive.include') {
                return rule.settings.foreground || '#0000FF';
            }
        }
        return '#0000FF'; // 默认颜色
    }

    // 当前 Context 正在展示的语言。语义探测 scope（support.variable.ts）按语言贡献，必须带上。
    private _resolveLanguageId(): string | undefined {
        return this._lastContent?.languageId
            || this.getCurrentContent()?.content?.languageId
            || vscode.window.activeTextEditor?.document.languageId;
    }

    // 获取 VS Code 编辑器完整配置
    private _getVSCodeEditorConfiguration(): any {
        // 获取所有编辑器相关配置
        const editorConfig = vscode.workspace.getConfiguration('editor');
        const contextWindowConfig = vscode.workspace.getConfiguration('contextView.contextWindow');
        const currentTheme = this._getVSCodeTheme();
        
        // 构建配置对象
        const config: {
            theme: string;
            editorOptions: any;
            contextEditorCfg: any;
            customThemeRules?: any[];
            themeSemanticRules?: any[];
            themeSemanticSelectorStyles?: SemanticSelectorStyles;
            themeTextmateRules?: any[];
        } = {
            theme: currentTheme,
            // 将编辑器配置转换为对象
            editorOptions: {
                ...Object.assign({}, editorConfig),
                links: false,
                // Context 视图的 Monaco 跑在 webview 里。editor.experimentalGpuAcceleration
                // 为 on 时，Monaco 0.56 会删掉正文 DOM、改画 WebGPU 画布；webview 里画布画不上时正文就是空白。
                // 面板不跟随这个开关，固定走 DOM 渲染。
                experimentalGpuAcceleration: 'off'
            },
            contextEditorCfg: {
                selectionBackground: contextWindowConfig.get('selectionBackground', '#07c2db71'),
                inactiveSelectionBackground: contextWindowConfig.get('inactiveSelectionBackground', '#07c2db71'),
                selectionHighlightBackground: contextWindowConfig.get('selectionHighlightBackground', '#5bdb0771'),
                selectionHighlightBorder: contextWindowConfig.get('selectionHighlightBorder', '#5bdb0791'),
                fontSize: contextWindowConfig.get('fontSize', 14),
                fontFamily: contextWindowConfig.get('fontFamily', 'Consolas, monospace'),
                minimap: contextWindowConfig.get('minimap', true),
                useDefaultTokenizer: contextWindowConfig.get('useDefaultTokenizer', true),
                // VSCode 的括号对着色开关：下发给 webview，使 Monaco 括号对着色行为与 VSCode 一致。
                bracketPairColorization: editorConfig.get<boolean>('bracketPairColorization.enabled', true),
                // () / [] / {} / <> 是否各自从 foreground1 重新计数。VSCode 默认 false；
                // 用户开了则 start() 的括号不会跟外层 class 的 { 抢同一档色。
                independentColorPoolPerBracketType: editorConfig.get<boolean>('bracketPairColorization.independentColorPoolPerBracketType', false),
                cacheSizeLimit: contextWindowConfig.get('cacheSizeLimit', 30),
                fixStickyScroll: contextWindowConfig.get('fixStickyScroll', false),
                // 是否启用自定义 hover 提示（右键菜单可切换，默认 false）。
                // webview 启动/运行期读取该值决定是否注册低延迟、复用主编辑区 LSP 的 hover provider。
                enableHover: contextWindowConfig.get('enableHover', false),
                // #include/#pragma/#region/#endregion 等指令高亮：开关与配色同步给 webview，
                // 使 Monaco 编辑器内做与 VSCode 编辑器一致的指令着色。
                fixToken: contextWindowConfig.get('fixToken', false),
                directiveColor: this._readDirectiveColor(),
                // 「双击选中整对括号/引号（含定界符）」：主编辑器左键双击与本面板右键双击共用。
                // {si} 指示器展示并切换这一项。
                doubleClickSelectsBracketPair: contextWindowConfig.get('doubleClickSelectsBracketPair', true),
                // Context Window 行号栏双击选中当前行所属的最小函数/类/命名空间。默认开。
                contextDoubleClickSelectsSymbol: contextWindowConfig.get('contextDoubleClickSelectsSymbol', true),
                // Monaco 内置「光标处同词高亮」开关，默认关。本面板的光标是程序设置的（跳转/返回定位），
                // 而该高亮只认光标所在的词，差一列就框到旁边的无关标识符上。
                occurrencesHighlight: contextWindowConfig.get('occurrencesHighlight', false),
                // Sticky Scroll（顶部粘附的函数/类标题行）是否显示的「有效值」。
                // 本插件配置 contextView.contextWindow.stickyScroll 为三态：
                //   · null（默认，未设置）→ 跟随主编辑器 editor.stickyScroll.enabled；
                //   · true/false → 以插件自身设置为准（右键菜单切换即写入此项，从而覆盖 VSCode 全局值）。
                // 后端在此把三态解析成一个明确的布尔值下发，前端启动/运行期据此设置 Monaco 的 stickyScroll.enabled。
                stickyScroll: this._resolveStickyScrollEnabled(contextWindowConfig, editorConfig),
                // 跳转链顶栏（定义 hop 面包屑）：右键可关，默认开。
                jumpTrail: contextWindowConfig.get('jumpTrail', true),
                // 顶栏最多显示几个具名 crumb（不含 › / …）。超出收进 … 下拉。
                jumpTrailMaxItems: contextWindowConfig.get('jumpTrailMaxItems', 8),
                // 用户点击某行后，在该行行尾显示 git 摘要。跳转定位不显示。
                lineBlame: contextWindowConfig.get('lineBlame', true),
                // 勾选：指针移到行尾摘要即出浮窗。不勾选（默认）：按住 Alt 才出。lineBlame 关或没有摘要时仍不出现。
                lineBlameHover: contextWindowConfig.get('lineBlameHover', false),
                logging: loggingEnabled(),
                // 点击符号时走哪一种 LSP 跳转。默认 Definition；底栏上拉列表可改。
                jumpMode: normalizeJumpMode(contextWindowConfig.get('jumpMode', 'definition')),
                updateMode: String(contextWindowConfig.get('updateMode') || 'live') === 'sticky' ? 'sticky' : 'live',
            }
        };

        // 自定义主题规则：始终下发当前主题对应的用户规则（右键改色保存的内容），
        // 不再受 useDefaultTokenizer 门控——无论默认 tokenizer 还是语义模式，保存的配色都应生效。
        config.customThemeRules = this.getThemeRules();

        // 从当前 VSCode 主题解析出的语义 token 真实配色，作为 Monaco 的默认色（前端可被用户规则覆盖）。
        // 解析失败时为 undefined，前端回退到硬编码兜底色。
        const languageId = this._resolveLanguageId();
        this._semanticRulesLanguageId = languageId;
        config.themeSemanticRules = resolveSemanticRules(languageId);
        config.themeSemanticSelectorStyles = resolveSemanticSelectorStyles(languageId);

        // 方案 B：启用真实 TextMate 语法时，下发主题全部 tokenColors（scope → 颜色），供基础语法层着色。
        if (this._isTextmateEnabled()) {
            config.themeTextmateRules = resolveRawTokenColors();
        }

        return config;
    }

    dispose() {
        //ContextWindowProvider.outputChannel.appendLine('[definition] Provider disposing...');
        // 清理所有 pending 定时器，避免插件停用后回调到已释放对象上
        if (this._mouseTimer) {
            clearTimeout(this._mouseTimer);
            this._mouseTimer = undefined;
        }
        if (this._keyboardUpdateTimer) {
            clearTimeout(this._keyboardUpdateTimer);
            this._keyboardUpdateTimer = null;
        }
        if (this._initialUpdateTimer) {
            clearTimeout(this._initialUpdateTimer);
            this._initialUpdateTimer = undefined;
        }
        if (this._progressTimer) {
            clearTimeout(this._progressTimer);
            this._progressTimer = undefined;
        }

        // 取消并释放正在进行的更新加载
        // 否则 CancellationTokenSource 与其内部 emitter 会随 provider 实例长驻，
        // 且未 cancel 的异步链仍可能在 dispose 后触发 postMessageToWebview。
        if (this._loading) {
            try { this._loading.cts.cancel(); } catch (_) { /* noop */ }
            try { this._loading.cts.dispose(); } catch (_) { /* noop */ }
            this._loading = undefined;
        }

        // 清理 semantic 异步补取的定时器与进行中的请求，避免 dispose 后回调到已释放对象
        if (this._semanticTimer) {
            clearTimeout(this._semanticTimer);
            this._semanticTimer = null;
        }
        if (this._semanticCts) {
            try { this._semanticCts.cancel(); } catch (_) { /* noop */ }
            try { this._semanticCts.dispose(); } catch (_) { /* noop */ }
            this._semanticCts = undefined;
        }

        // 确保关闭定义选择面板
        if (this._currentPanel) {
            this._currentPanel.dispose();
            this._currentPanel = undefined;
        }

        // 清理其他资源
        let item: vscode.Disposable | undefined;
        this.flushPersist();
        while ((item = this._disposables.pop())) {
            item.dispose();
        }

        //ContextWindowProvider.outputChannel.dispose();
        if (this._themeListener) {
            this._themeListener.dispose();
            this._themeListener = undefined;
        }

        // Renderer 自己持有 config 监听、needsRender emitter 和大文件缓存，
        // provider 是它唯一的持有者，不在这里释放就会随实例长驻。
        this._renderer.dispose();

        // 释放对大对象的强引用：历史里每条 HistoryInfo.content 含整文件文本，
        // 多次跳转后可达 MB 级；provider 实例自身可能被外部弱引用滞留，主动清空有助 GC。
        this._history = [];
        this._historyIndex = 0;
        this._lastContent = undefined;
        this._lastContentHash = undefined;
        this._pickItems = undefined;
        this._lastUpdateEditor = undefined;
        this._view = undefined;
    }

    private navigate(direction: 'back' | 'forward') {
        const lastIdx = this._historyIndex;
        // 实现导航逻辑
        if (direction === 'back' && this._historyIndex > 0) {
            this._historyIndex--;
        } else if (direction === 'forward' && this._historyIndex < this._history.length - 1) {
            this._historyIndex++;
        }
        if (lastIdx !== this._historyIndex) {
            this.schedulePersist();
            this.revealHistoryEntry(lastIdx);
        }
    }

    // 跳转链随机访问：点中间某一截，等价于前进/后退落到该条。
    private navigateTo(index: number) {
        if (index < 0 || index >= this._history.length || index === this._historyIndex) {
            return;
        }
        const fromIndex = this._historyIndex;
        this._historyIndex = index;
        this.schedulePersist();
        this.revealHistoryEntry(fromIndex);
    }

    private revealHistoryEntry(fromIndex: number) {
        this.postMessageToWebview({
                type: 'clearDefinitionList'
            });

        const entry = this._history[this._historyIndex];
        // 往回走时落在离开这一条时点出去的那一行（navigateLine / navigateColumn）。
        // 往前走仍落到该条定义并居中。
        const returning = this._historyIndex < fromIndex;
        const line = returning && typeof entry?.navigateLine === 'number' ? entry.navigateLine : -1;
        const column = returning && typeof entry?.navigateColumn === 'number' ? entry.navigateColumn : -1;
        this.renderDirectly();
        this.updateContent(entry?.content, line, column);
        // 历史导航后展示的已不是「主编辑区当前光标处」的上下文，缓存键必须失效，
        // 否则再点主编辑区那个原 token 会被 update() 的同键判定挡掉（见 invalidateCacheKey 说明）
        this.invalidateCacheKey();
    }

    // 把当前跳转链推给前端。只有多于 1 条时顶栏才显示。
    private postHistory() {
        this.postMessageToWebview({
            type: 'updateHistory',
            index: this._historyIndex,
            items: this._history.map(h => {
                const startLine = h.content?.range?.start?.line;
                return {
                    name: h.symbolName || nameFromContent(h.content),
                    file: basenameFromUri(h.content?.jmpUri),
                    uri: h.content?.jmpUri || '',
                    // 定义落点，1-based，供拷贝调用链给 AI。
                    line: (typeof startLine === 'number' && startLine >= 0) ? startLine + 1 : 0
                };
            })
        });
    }

    // 让 update() 的缓存键失效。
    // _currentCacheKey 记录的是「webview 当前展示的内容对应主编辑区的哪个位置(uri+版本+词范围)」，
    // update() 靠它跳过重复计算。但 webview 内部的跳转 / 定义列表选择 / 历史前进后退都会把展示内容
    // 换成别处，而主编辑区光标并没有动 —— 此时缓存键仍是旧 token 的键，与实际展示内容已经不符。
    // 用户再点主编辑区那个原 token（uri、文档版本、词范围都没变）就会命中同键判定被直接 return，
    // 表现为「点了没反应」。所以凡是在插件内单方面改过展示内容，都要把键置空，让下一次 update 必定重算。
    private invalidateCacheKey() {
        this._currentCacheKey = cacheKeyNone;
    }

    public showFloatingWebview() {
        if (this._currentPanel) {
            return;
            // 如果面板已经存在，直接显示, 但会导致进入preview模式
            //this._currentPanel.reveal(vscode.ViewColumn.Beside, true);
        } else {
            this.createFloatingWebview(vscode.ViewColumn.Beside);
            void lockPanelGroup(this._currentPanel);
        }
    }

    public async showFloatingWebviewIndependent(): Promise<void> {
        // Re-entering while the window is still opening would create a second panel.
        if (!this._detaching) {
            this._detaching = showPanelInNewWindow(FLOAT_CONTEXT_VIEW_TYPE, this._currentPanel, column => this.createFloatingWebview(column))
                .then(() => undefined)
                .finally(() => {
                    this._detaching = undefined;
                });
        }
        await this._detaching;
    }

    private postMessageToWebview(message: any) {
        this._view?.webview.postMessage(message);
        this._currentPanel?.webview.postMessage(message);
    }

    public async navigateCommand(
        uri: string,
        range: { start: { line: number; character: number }; end: { line: number; character: number } },
        token: string = '',
        recordTrail: boolean = true
    ) {
        // Validate input parameters
        if (!uri || typeof uri !== 'string') {
            vscode.window.showErrorMessage('Invalid URI provided');
            return;
        }

        if (!range) {
            vscode.window.showErrorMessage('Range parameter is required');
            return;
        }

        // Validate range parameters
        if (range.start.line < 1 || range.end.line < 1 || 
            range.start.character < 1 || range.end.character < 1) {
            vscode.window.showErrorMessage('Invalid range parameters: line numbers must be >= 1 and characters must be >= 1');
            return;
        }

        if (range.start.line > range.end.line || 
            (range.start.line === range.end.line && range.start.character > range.end.character)) {
            vscode.window.showErrorMessage('Invalid range: start position must be before or equal to end position');
            return;
        }

        // Parse and validate URI
        let targetUri: vscode.Uri;
        try {
            targetUri = vscode.Uri.parse(uri);
        } catch (error) {
            vscode.window.showErrorMessage(`Invalid URI format: ${error instanceof Error ? error.message : 'Unknown error'}`);
            return;
        }

        // Check if file exists and is accessible
        try {
            // Use workspace.fs to check if file exists
            try {
                const stats = await vscode.workspace.fs.stat(targetUri);
                if (stats.type !== vscode.FileType.File) {
                    vscode.window.showErrorMessage('The provided URI does not point to a file');
                    return;
                }
            } catch (statError) {
                // File doesn't exist or is not accessible
                vscode.window.showErrorMessage(`File not found or not accessible: ${uri}`);
                return;
            }
        } catch (error) {
            vscode.window.showWarningMessage(`Unable to verify file accessibility, proceeding anyway: ${error instanceof Error ? error.message : 'Unknown error'}`);
            // Continue anyway - might be a remote file or special URI scheme
        }

        const editor = vscode.window.activeTextEditor || this._lastUpdateEditor;
        const languageId = editor ? editor.document.languageId : 'plaintext';

        const startLine = range.start.line - 1;
        const startChar = range.start.character - 1;
        const endLine = range.end.line - 1;
        let endChar = range.end.character - 1;
        // 点位置 range 是零宽，前端不会画符号高亮。光标处确实是这个标识符时才扩选。
        const tokenName = (token || '').trim();
        if (tokenName && startLine === endLine && startChar === endChar) {
            const ident = tokenName.replace(/\(.*\)$/, '').split(/::|\./).pop() || tokenName;
            try {
                const doc = await vscode.workspace.openTextDocument(targetUri);
                const text = startLine < doc.lineCount ? doc.lineAt(startLine).text : '';
                if (text.startsWith(ident, startChar)) {
                    endChar = startChar + ident.length;
                }
            } catch {
                // 对不上就不选，避免把行首的 import 切成 im。
            }
        }

        const definition = new vscode.Location(
            targetUri,
            new vscode.Range(
                new vscode.Position(startLine, startChar),
                new vscode.Position(endLine, endChar)
            )
        );

        const contentInfo = await this._renderer.renderDefinition(languageId, definition);
        this.renderDirectly();
        this._pickItems = undefined;
        this.postMessageToWebview({ type: 'clearDefinitionList' });
        // 先入历史再刷新内容，这样 updateContent 下发的跳转链已含本条。
        if (recordTrail) {
            this.addToHistory(contentInfo, range.start.line - 1, range.start.character - 1, token);
        }
        this.updateContent(contentInfo);
        this.currentUri = targetUri;
        this.currentLine = startLine;
        this.currentColumn = startChar;

        // 同 handleJumpDefinition：命令式跳转同样只改了展示内容，主编辑区光标没动，缓存键需失效
        this.invalidateCacheKey();
    }

    private async handleWebviewMessage(webview: vscode.Webview) {
        webview.onDidReceiveMessage(async message => {
            const editor = vscode.window.activeTextEditor || this._lastUpdateEditor;
            switch (message.type) {
                case 'tokenStyle.get':
                    this.handleTokenStyleGet(message);
                    break;
                case 'tokenStyle.set':
                    await this.handleTokenStyleSet(message);
                    break;
                case 'editorReady':
                    this.handleEditorReady(webview);
                    break;
                case 'pin':
                    await vscode.commands.executeCommand('contextView.contextWindow.pin');
                    break;
                case 'unpin':
                    await vscode.commands.executeCommand('contextView.contextWindow.unpin');
                    break;
                case 'float':
                    this.showFloatingWebview();
                    break;
                case 'floatIndependent':
                    void this.showFloatingWebviewIndependent();
                    break;
                case 'revealInFileExplorer':
                    await this.handleRevealInFileExplorer(message);
                    break;
                case 'navigate':
                    if (typeof message.index === 'number') {
                        this.navigateTo(message.index);
                    } else {
                        this.navigate(message.direction);
                    }
                    break;
                case 'refreshContent':
                    await this.handleRefreshContent();
                    break;
                case 'requestContent':
                    this.handleRequestContent(message);
                    break;
                case 'requestSemantic':
                    // 前端命中缓存直接渲染（不走 requestContent）但尚无 data时，主动来要一次。
                    this.handleRequestSemantic(message);
                    break;
                case 'requestGrammar':
                    this.handleRequestGrammar(message);
                    break;
                case 'requestLanguageConfig':
                    this.handleRequestLanguageConfig(message);
                    break;
                case 'jumpDefinition':
                    this.handleJumpDefinition(message, editor);
                    break;
                case 'requestHover':
                    this.handleRequestHover(message);
                    break;
                case 'requestLineBlame':
                    await this.handleRequestLineBlame(message);
                    break;
                case 'requestLineBlameDiff':
                    await this.handleRequestLineBlameDiff(message);
                    break;
                case 'setEnableHover':
                    await this.handleSetEnableHover(message);
                    break;
                case 'setStickyScroll':
                    await this.handleSetStickyScroll(message);
                    break;
                case 'setJumpTrail':
                    await this.handleSetJumpTrail(message);
                    break;
                case 'setJumpMode':
                    await this.handleSetJumpMode(message);
                    break;
                case 'setUpdateMode':
                    await this.handleSetUpdateMode(message);
                    break;
                case 'setLineBlame':
                    await this.handleSetLineBlame(message);
                    break;
                case 'openLineBlameChanges':
                    await this.handleOpenLineBlameChanges(message);
                    break;
                case 'openExternal':
                    await this.handleOpenExternal(message);
                    break;
                case 'toggleSelectBracketPair':
                    // {si} 与快捷键/右键菜单切同一项。只改行为开关，不回推主题。
                    await vscode.commands.executeCommand('contextView.contextWindow.toggleSelectBracketPair', { quiet: true });
                    break;
                case 'doubleClick':
                    await this.handleDoubleClick(message);
                    break;
                case 'selectEnclosingSymbol':
                    await this.handleSelectEnclosingSymbol(message);
                    break;
                case 'definitionItemSelected':
                    this.handleDefinitionItemSelected(message, editor);
                    break;
                case 'closeDefinitionList':
                    this.postMessageToWebview({ type: 'clearDefinitionList' });
                    break;
                case 'showCallRelation': {
                    const loc = {
                        uri: this.currentUri?.toString(),
                        line: typeof message.line === 'number' ? message.line : this.currentLine,
                        character: typeof message.character === 'number' ? message.character : this.currentColumn
                    };
                    const cmd = message.independent
                        ? 'contextView.callRelation.showIndependent'
                        : 'contextView.callRelation.show';
                    await vscode.commands.executeCommand(cmd, loc);
                    break;
                }
                case 'findCallRelation': {
                    const loc = {
                        uri: this.currentUri?.toString(),
                        line: typeof message.line === 'number' ? message.line : this.currentLine,
                        character: typeof message.character === 'number' ? message.character : this.currentColumn
                    };
                    await vscode.commands.executeCommand('contextView.callRelation.findRelation', loc);
                    break;
                }
                case 'findCallRelationInContext': {
                    const loc = {
                        uri: this.currentUri?.toString(),
                        line: typeof message.line === 'number' ? message.line : this.currentLine,
                        character: typeof message.character === 'number' ? message.character : this.currentColumn
                    };
                    await vscode.commands.executeCommand('contextView.callRelation.findRelationInContext', loc);
                    break;
                }
                case 'listContextImplementations':
                    await this.handleListContextImplementations(message);
                    break;
                case 'pickContextImplementation':
                    await this.handlePickContextImplementation(message);
                    break;
                case 'debugLog':
                    if (message.module === 'bracket' && Array.isArray(message.lines)) {
                        for (const line of message.lines) {
                            if (typeof line === 'string') {
                                debugLog('bracket', line);
                            }
                        }
                    }
                    break;
                case 'copyToClipboard':
                    // 粘附行(sticky scroll)区域的选中内容不占用 Monaco 的 model 选区，
                    // 故 Monaco 自带的复制命令拿不到它；而 webview 内的 navigator.clipboard
                    // 受焦点/权限限制经常静默失败，因此统一交给扩展端用 VSCode 官方 API 写入。
                    if (typeof message.text === 'string' && message.text.length > 0) {
                        await vscode.env.clipboard.writeText(message.text);
                        if (typeof message.notify === 'string' && message.notify) {
                            vscode.window.setStatusBarMessage(message.notify, 2000);
                        }
                    }
                    break;
            }
        });
    }

    /**
     * 统一发送 updateMetadata 消息，避免在多处重复构造 contentHash + postMessage。
     * @param content      内容信息
     * @param curLine      1-based 当前行（-1 表示无）
     * @param includeRange 是否附带 range（updateContent 场景需要）
     * @param target       指定目标 webview；不传则广播到 view + panel
     * @param curColumn    1-based 当前列（-1 表示无，前端退回行尾）
     */
    private postMetadata(content: FileContentInfo, curLine: number, includeRange: boolean, target?: vscode.Webview, curColumn: number = -1) {
        const uri = content.jmpUri.toString();
        const currentVersion = content.documentVersion;
        const msg: any = {
            type: 'updateMetadata',
            contentHash: contentInfoHash(content),
            uri,
            languageId: content.languageId,
            updateMode: this._updateMode,
            curLine,
            curColumn,
            documentVersion: currentVersion,
            fileStamp: content.fileStamp ?? null
        };
        if (includeRange) {
            msg.range = content.range;
        }
        if (target) {
            target.postMessage(msg);
        } else {
            this.postMessageToWebview(msg);
        }
    }

    // 通过 token 查询颜色与字体样式（仅从 rules 读取）
    private handleTokenStyleGet(message: any) {
        try {
            const token = String(message.token ?? '');
            const rules = this.getThemeRules();
            let rule = rules.find(r => r && r.token === token);
            // 如果找不到，去掉语言后缀（最后一个 . 之后的部分）再尝试一次
            if (!rule) {
                const lastDot = token.lastIndexOf('.');
                if (lastDot > 0) {
                    const tokenNoLang = token.slice(0, lastDot);
                    rule = rules.find(r => r && r.token === tokenNoLang);
                }
            }

            this.postMessageToWebview({
                type: 'tokenStyle.get.result',
                token,
                found: !!rule,
                style: rule,
            });
        } catch (err) {
            this.postMessageToWebview({
                type: 'tokenStyle.get.result',
                error: String(err),
                token: message?.token,
                found: false,
                style: null,
            });
        }
    }

    // 通过 token 设置颜色与字体样式（仅写入 rules）
    private async handleTokenStyleSet(message: any) {
        try {
            const token = String(message.token ?? '').trim();
            const patch: { foreground?: string; fontStyle?: string } = {};

            if (message.newStyle && typeof message.newStyle.foreground === 'string' && message.newStyle.foreground.trim()) {
                // Monaco 主题规则要求颜色不含 '#'（与 themeColorResolver 下发的规则一致）；
                // 取色弹窗的 <input type=color> 返回 "#rrggbb"，这里统一去掉前导 '#' 再持久化，避免渲染时颜色被丢弃。
                patch.foreground = message.newStyle.foreground.trim().replace(/^#/, '');
            }
            if (message.newStyle) {
                // 始终按取色面板两个复选框「显式」写入 fontStyle（含都不勾时写空串 ""）。
                // 关键：空串 = 显式「无粗体/斜体」，会覆盖主题默认样式；若像旧逻辑那样「都不勾就不写」，
                // upsertRule 会删除 fontStyle 字段，token 便回退继承主题默认字体样式——如语义 token
                // method.declaration.async 会继承 *.declaration 默认的 bold，表现为「去掉 italic 后 bold 又冒出来」。
                // 显式写入后，复选框状态 === 存储 === 渲染，彻底消除样式泄漏与不一致。
                const parts: string[] = [];
                if (message.newStyle.bold) { parts.push('bold'); }
                if (message.newStyle.italic) { parts.push('italic'); }
                patch.fontStyle = parts.join(' ');
            }
            if (!token) {
                throw new Error('token is required');
            }

            const prev = this.getThemeRules();
            const next = this.upsertRule(prev, token, patch);
            await this.setThemeRules(next);

            // 立即把最新规则下发前端并重建主题，使保存的配色即时生效
            // （不依赖 onDidChangeConfiguration 的异步回调，避免延迟或丢失）
            const cfg = this._getVSCodeEditorConfiguration();
            this.postMessageToWebview({
                type: 'updateContextEditorCfg',
                contextEditorCfg: cfg.contextEditorCfg,
                customThemeRules: cfg.customThemeRules
            });
            this.postMessageToWebview({
                type: 'tokenStyle.set.result',
                ok: true,
                token,
            });
        } catch (err) {
            this.postMessageToWebview({
                type: 'tokenStyle.set.result',
                ok: false,
                token: message?.token,
                error: String(err),
            });
        }
    }

    // 浮动面板的编辑器就绪：若有缓存内容则立即恢复
    private handleEditorReady(webview: vscode.Webview) {
        if (!(this._currentPanel && webview === this._currentPanel.webview)) {
            return;
        }
        const curContext = this.getCurrentContent();
        if (curContext?.content) {
            // 恢复时携带 range，确保面板重新就绪后能滚动并高亮到定义行
            this.postMetadata(curContext.content, curContext.navigateLine + 1, true, this._currentPanel.webview, curContext.navigateColumn + 1);
        }
        this.postMessageToWebview({
            type: 'pinState',
            pinned: this._pinned
        });
        this.postHistory();
        // 新 webview 从零开始，不知道此刻有没有更新在跑；进度条状态得补一次，
        // 否则面板重建（浮动/独立窗口切换、reload）落在更新中间时它是空的，
        // 而结束时那次 endProgress 又只对已经知情的 webview 有意义。
        this.syncProgress();
    }

    private async handleRevealInFileExplorer(message: any) {
        if (!message.filePath) {
            return;
        }
        try {
            const uri = vscode.Uri.parse(message.filePath);
            await vscode.commands.executeCommand('revealFileInOS', uri);
        } catch (error) {
            console.error('[context-window] revealInExplorer error:', error);
        }
    }

    // 右键 Refresh：丢掉前后端文件缓存，按当前 URI 重读。钉住时也能用。
    // 文件改过之后旧行号对不上，高亮和跳转链按符号名重新定位。
    private async handleRefreshContent(): Promise<void> {
        const shown = this._lastContent ?? this.getCurrentContent()?.content;
        if (!shown?.jmpUri) {
            return;
        }
        let uri: vscode.Uri;
        try {
            uri = vscode.Uri.parse(shown.jmpUri.toString());
        } catch {
            return;
        }
        const start = shown.range?.start;
        const end = shown.range?.end;
        const range = new vscode.Range(
            start?.line ?? 0,
            start?.character ?? 0,
            end?.line ?? start?.line ?? 0,
            end?.character ?? start?.character ?? 0
        );
        const previous = shown;
        this.postMessageToWebview({ type: 'invalidateFileCache', uri: uri.toString() });
        this._renderer.invalidateUri(uri);
        this._lastContent = undefined;
        this._lastContentHash = undefined;
        try {
            const ticket = this.beginRequest();
            await this.withProgress(ticket, (async () => {
                const contentInfo = await this.relocateRefreshedContent(uri, range, shown);
                if (!this.claimRender(ticket)) {
                    return;
                }
                if (this._history.length > this._historyIndex && this._history[this._historyIndex]) {
                    this._history[this._historyIndex].content = contentInfo;
                    this.schedulePersist();
                }
                this.currentLine = contentInfo.range.start.line;
                this.currentColumn = contentInfo.range.start.character;
                this.updateContent(contentInfo);
                this.invalidateCacheKey();
            })());
        } catch (err) {
            if (!this._lastContent) {
                this._lastContent = previous;
                this._lastContentHash = contentInfoHash(previous);
            }
            console.error('[context-window] refresh content failed:', err);
        }
    }

    private async relocateRefreshedContent(
        uri: vscode.Uri,
        staleRange: vscode.Range,
        previous: FileContentInfo
    ): Promise<FileContentInfo> {
        const contentInfo = await this._renderer.renderUriRange(uri, staleRange);
        const key = uri.toString();
        const sameFile = this._history.filter(h => historyUriMatches(h.content?.jmpUri, key));
        if (!sameFile.length) {
            const name = this.getCurrentContent()?.symbolName || nameFromContent(previous);
            const [relocated] = await relocateSymbolsByName(uri, [{
                name,
                hintLine: previous.range?.start?.line ?? 0
            }]);
            if (relocated) {
                contentInfo.range = {
                    start: { line: relocated.start.line, character: relocated.start.character },
                    end: { line: relocated.end.line, character: relocated.end.character }
                };
            }
            return contentInfo;
        }
        const relocated = await relocateSymbolsByName(uri, sameFile.map(h => ({
            name: h.symbolName || nameFromContent(h.content) || nameFromContent(previous),
            hintLine: h.content?.range?.start?.line ?? previous.range?.start?.line ?? 0
        })));
        for (let i = 0; i < sameFile.length; i++) {
            const found = relocated[i];
            const nextRange = found
                ? {
                    start: { line: found.start.line, character: found.start.character },
                    end: { line: found.end.line, character: found.end.character }
                }
                : sameFile[i].content!.range;
            sameFile[i].content = { ...contentInfo, range: nextRange };
        }
        const current = this.getCurrentContent().content;
        return current ?? contentInfo;
    }

    // WebView 请求完整内容（优先命中最近一次的单槽缓存，未命中则按 uri 现取）
    private handleRequestContent(message: any) {
        if (message.contentHash && message.contentHash === this._lastContentHash && this._lastContent) {
            const hitUri = vscode.Uri.parse(this._lastContent.jmpUri.toString());
            const hitVersion = this._lastContent.documentVersion;
            this.postMessageToWebview({
                type: 'updateContent',
                contentHash: this._lastContentHash,
                body: this._lastContent.content,
                uri: this._lastContent.jmpUri.toString(),
                languageId: this._lastContent.languageId,
                updateMode: this._updateMode,
                range: this._lastContent.range,
                documentVersion: hitVersion,
                lineCount: this._lastContent.lineCount,
                fileStamp: this._lastContent.fileStamp ?? null,
                // 对齐 VSCode：内容阶段带 legend（快、供首帧建 styling），不带 data（TextMate 先着色）
                semantic: null,
                legend: this._lastContent.legend ?? null
            });
            // 内容已下发，异步补 semantic data（带 debounce + 版本校验），取到后单独覆盖
            this.scheduleSemanticUpdate(hitUri, hitVersion);
            return;
        }

        // 单槽快照未命中：不再放弃，改为按 uri 现取。
        // 大文件自动命中后端 _fileCache，小文件重新读取也很便宜；
        // 不再依赖会被下一次 updateContent 覆盖的 _lastContent 单槽。
        (async () => {
            try {
                const reqUri = vscode.Uri.parse(message.uri);
                const info = await this._renderer.getContentByUri(reqUri);
                this.postMessageToWebview({
                    type: 'updateContent',
                    contentHash: message.contentHash,
                    body: info.content,
                    uri: message.uri,
                    languageId: info.languageId,
                    updateMode: this._updateMode,
                    documentVersion: info.documentVersion,
                    lineCount: info.lineCount,
                    fileStamp: info.fileStamp ?? null,
                    // 对齐 VSCode：内容阶段带 legend（快、供首帧建 styling），不带 data（TextMate 先着色）
                    semantic: null,
                    legend: info.legend ?? null
                    // 不回传 range/curLine：前端用 updateMetadata 阶段保存的定位信息
                });
                // 内容已下发，异步补 semantic data（带 debounce + 版本校验），取到后单独覆盖
                this.scheduleSemanticUpdate(reqUri, info.documentVersion);
            } catch (e) {
                this.postMessageToWebview({
                    type: 'contentError',
                    contentHash: message.contentHash,
                    uri: message.uri,
                    message: 'Content not available'
                });
            }
        })();
    }

    // 前端命中缓存直接渲染时（不经 requestContent），若本地无 data 则发此消息补取。
    // 复用 scheduleSemanticUpdate 的 debounce + 版本校验，取到后以 updateSemantic 单独下发。
    private handleRequestSemantic(message: any) {
        if (!message?.uri) {
            return;
        }
        try {
            const reqUri = vscode.Uri.parse(message.uri);
            const version = typeof message.documentVersion === 'number' ? message.documentVersion : 0;
            this.scheduleSemanticUpdate(reqUri, version);
        } catch {
            // uri 解析失败：静默忽略，前端保持 TextMate 着色
        }
    }

    // 自适应 debounce 延迟：对齐 VSCode的 min/max + 最近 N 次耗时滑动平均。
    private currentSemanticDelay(): number {
        if (this._semanticDelays.length === 0) {
            return ContextWindowProvider.SEMANTIC_MIN_DELAY;
        }
        const avg = this._semanticDelays.reduce((a, b) => a + b, 0) / this._semanticDelays.length;
        return Math.max(
            ContextWindowProvider.SEMANTIC_MIN_DELAY,
            Math.min(ContextWindowProvider.SEMANTIC_MAX_DELAY, avg)
        );
    }

    /**
     * 对齐 VSCode ModelSemanticColoring：内容渲染后，延迟(debounce)异步取整篇 semantic data 再单独下发。
     * - 每次调用取消上一轮定时器与请求（RunOnceScheduler 语义），避免快速跳转时请求堆积；
     * - 带 documentVersion 版本校验，等待期间文档若已变/切走则丢弃结果（对齐 getVersionId 过期丢弃）；
     * - 记录请求耗时更新滑动平均，驱动自适应 debounce。
     */
    private scheduleSemanticUpdate(uri: vscode.Uri, documentVersion: number, attempt = 0) {
        // 取消上一轮（定时器 + 进行中的请求）
        if (this._semanticTimer) {
            clearTimeout(this._semanticTimer);
            this._semanticTimer = null;
        }
        this._semanticCts?.cancel();

        const delay = attempt === 0
            ? this.currentSemanticDelay()
            : ContextWindowProvider.SEMANTIC_RETRY_DELAYS[attempt - 1];
        this._semanticTimer = setTimeout(async () => {
            this._semanticTimer = null;
            const cts = new vscode.CancellationTokenSource();
            this._semanticCts = cts;
            const start = Date.now();
            const name = uri.fsPath.split(/[\\/]/).pop();
            try {
                const semantic = await this._renderer.fetchSemanticForUri(uri);

                // 更新滑动平均（保留最近 6 次，与 VSCode SlidingWindowAverage(6) 一致）
                const elapsed = Date.now() - start;
                this._semanticDelays.push(elapsed);
                if (this._semanticDelays.length > 6) {
                    this._semanticDelays.shift();
                }

                if (cts.token.isCancellationRequested) {
                    debugLog('semantic', `${name} v${documentVersion} attempt=${attempt}: cancelled`);
                    return;
                }
                // 版本校验：等待期间文档可能被编辑或已切换到别的文件
                const nowVersion = await this._renderer.getDocumentVersion(uri);
                if (nowVersion !== documentVersion) {
                    debugLog('semantic', `${name} v${documentVersion} attempt=${attempt}: dropped, document is now v${nowVersion}`);
                    return;
                }

                // 取不到：语言服务可能还没就绪（窗口刚重载时 rust-analyzer 等晚于面板）。
                // 主编辑器靠 provider 的变更事件刷新，扩展 API 拿不到这个事件，只能隔一阵再取。
                const retryable = attempt < ContextWindowProvider.SEMANTIC_RETRY_DELAYS.length
                    && !semantic && await this._renderer.expectsSemantic(uri);
                const nextDelay = retryable ? ContextWindowProvider.SEMANTIC_RETRY_DELAYS[attempt] : 0;
                debugLog('semantic', `${name} v${documentVersion} attempt=${attempt} (${elapsed}ms): `
                    + (semantic
                        ? `tokens=${semantic.data.length / 5}`
                        : retryable
                            ? `no tokens, retry in ${nextDelay}ms`
                            : `no tokens, giving up (${attempt} retries)`));
                if (retryable) {
                    this.scheduleSemanticUpdate(uri, documentVersion, attempt + 1);
                    return;
                }

                this.postMessageToWebview({
                    type: 'updateSemantic',
                    uri: uri.toString(),
                    documentVersion,
                    semantic: semantic ?? null
                });
            } catch (e) {
                // 异常时前端保持 TextMate 着色
                debugLog('semantic', `${name} v${documentVersion} attempt=${attempt} failed: `
                    + (e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)));
            }
        }, delay);
    }

    // 用户点击的那一行的 git blame 摘要。查不到就回空，前端清掉装饰。
    private async handleRequestLineBlame(message: any) {
        const reqId = message?.reqId;
        const uri = String(message?.uri ?? '');
        const line = message?.line | 0;
        const empty = () => this.postMessageToWebview({ type: 'lineBlameResult', reqId, uri, line, text: '' });
        if (typeof reqId !== 'number' || !uri || line < 1) {
            empty();
            return;
        }
        try {
            const info = await blameLine(uri, line);
            this.postMessageToWebview({
                type: 'lineBlameResult',
                reqId,
                uri,
                line,
                text: info?.text || '',
                hover: info?.hover,
                stamp: info?.stamp || ''
            });
        } catch {
            empty();
        }
    }

    // 浮窗打开后再取当前行增删，点行尾摘要时不打 git diff。
    private async handleRequestLineBlameDiff(message: any) {
        const reqId = message?.reqId;
        const uri = String(message?.uri ?? '');
        const line = message?.line | 0;
        const empty = () => this.postMessageToWebview({ type: 'lineBlameDiffResult', reqId, uri, line, diff: [] });
        if (typeof reqId !== 'number' || !uri || line < 1) {
            empty();
            return;
        }
        try {
            const diff = await blameLineDiff(uri, line);
            this.postMessageToWebview({
                type: 'lineBlameDiffResult',
                reqId,
                uri,
                line,
                diff: diff || []
            });
        } catch {
            empty();
        }
    }

    // Webview hover：转发到主编辑区已就绪的 LSP（vscode.executeHoverProvider），
    // 把 markdown 内容回传给前端 hoverProvider，由其 resolve monaco.languages.Hover。
    // 使用 reqId 配对避免乱序串扰；拿到结果即可，超时由前端兜底 resolve(null)。
    private async handleRequestHover(message: any) {
        const reqId = message?.reqId;
        const empty = () => this.postMessageToWebview({ type: 'hoverResult', reqId, contents: [] });
        if (typeof reqId !== 'number' || !message?.uri || !message?.position) {
            empty();
            return;
        }
        try {
            const targetUri = vscode.Uri.parse(message.uri);
            const pos = new vscode.Position(
                Math.max(0, message.position.line | 0),
                Math.max(0, message.position.character | 0)
            );

            const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
                'vscode.executeHoverProvider',
                targetUri,
                pos
            );

            if (!hovers || !hovers.length) {
                empty();
                return;
            }

            // 把 (vscode.MarkdownString | { language, value } | string)[] 统一展平为 markdown 字符串数组
            const contents: string[] = [];
            let mergedRange: vscode.Range | undefined;
            for (const h of hovers) {
                if (!h) { continue; }
                if (h.range) {
                    mergedRange = mergedRange ? mergedRange.union(h.range) : h.range;
                }
                for (const c of (h.contents || [])) {
                    if (typeof c === 'string') {
                        if (c.trim()) { contents.push(c); }
                    } else if (c && typeof (c as vscode.MarkdownString).value === 'string') {
                        const v = (c as vscode.MarkdownString).value;
                        if (v.trim()) { contents.push(v); }
                    } else if (c && typeof (c as { language?: string; value?: string }).value === 'string') {
                        // { language, value } 形式：包成代码块
                        const cb = c as { language?: string; value?: string };
                        const lang = cb.language || '';
                        contents.push('```' + lang + '\n' + (cb.value ?? '') + '\n```');
                    }
                }
            }

            const range = mergedRange ? {
                // Monaco 1-based
                startLine: mergedRange.start.line + 1,
                startCol: mergedRange.start.character + 1,
                endLine: mergedRange.end.line + 1,
                endCol: mergedRange.end.character + 1
            } : undefined;

            this.postMessageToWebview({ type: 'hoverResult', reqId, contents, range });
        } catch (e) {
            empty();
        }
    }

    // 持久化 Hover Tips 开关：底栏 tips 图标切换时由 webview 发来，此处写入用户全局配置；
    // 写入后 onDidChangeConfiguration 走 updateViewFlags，只同步开关，不重建主题。
    private async handleSetEnableHover(message: any) {
        try {
            const value = !!message?.value;
            const cfg = vscode.workspace.getConfiguration('contextView.contextWindow');
            await cfg.update('enableHover', value, true);
        } catch (err) {
            console.error('[context-window] setEnableHover failed:', err);
        }
    }

    // 方案 B：webview 按 scopeName 请求语法文件原始内容，这里读文件并回包。
    private handleRequestGrammar(message: any) {
        const scopeName = String(message?.scopeName ?? '');
        if (!scopeName) {
            this.postMessageToWebview({ type: 'grammarData', scopeName, found: false });
            return;
        }
        try {
            const src = getGrammarContent(scopeName);
            if (src) {
                this.postMessageToWebview({
                    type: 'grammarData',
                    scopeName,
                    found: true,
                    content: src.content,
                    path: src.path
                });
            } else {
                this.postMessageToWebview({ type: 'grammarData', scopeName, found: false });
            }
        } catch (err) {
            this.postMessageToWebview({ type: 'grammarData', scopeName, found: false, error: String(err) });
        }
    }

    // webview 按 languageId 索取 VSCode 语言配置（brackets 含 `${` 等），接到 Monaco。
    private handleRequestLanguageConfig(message: any) {
        const languageId = String(message?.languageId ?? '');
        if (!languageId) {
            this.postMessageToWebview({ type: 'languageConfigData', languageId, found: false });
            return;
        }
        try {
            const config = getLanguageConfiguration(languageId);
            if (config) {
                this.postMessageToWebview({ type: 'languageConfigData', languageId, found: true, config });
            } else {
                this.postMessageToWebview({ type: 'languageConfigData', languageId, found: false });
            }
        } catch (err) {
            this.postMessageToWebview({ type: 'languageConfigData', languageId, found: false, error: String(err) });
        }
    }

    // 点击符号：查找定义并渲染
    private handleJumpDefinition(message: any, editor: vscode.TextEditor | undefined) {
        if (!editor || !(message.uri?.length > 0)) {
            return;
        }

        const ticket = this.beginRequest();
        const updatePromise = (async () => {
            const position = new vscode.Position(message.position.line, message.position.character);
            const definitions = await this.getDefinitionsAt(vscode.Uri.parse(message.uri), position);
            if (ticket < this._shownSeq) {
                return;
            }

            if (definitions && definitions.length > 0) {
                // 主动隐藏定义列表（在处理新的跳转前）
                if (definitions.length === 1) {
                    this.postMessageToWebview({ type: 'clearDefinitionList' });
                }

                let definition = definitions[0];

                // 如果有多个定义，传递给 Monaco Editor
                if (definitions.length > 1) {
                    definition = await this.showDefinitionPicker(definitions, editor, position);
                }

                const target = definitionTarget(definition);
                const contentInfo = (target && await this.reuseShownContent(target.uri, target.range))
                    || await this._renderer.renderDefinition(editor.document.languageId, definition);
                if (!this.claimRender(ticket)) {
                    return;
                }
                // message.position 是「离开当前段时点击的行/列」，行列一起记，返回时才能落回该 token。
                // message.token 是用户点的词，即这一跳的目的地名字。
                this.addToHistory(contentInfo, message.position.line, message.position.character, message.token);
                this.updateContent(contentInfo);
            } else {
                this.postMessageToWebview({
                    type: 'noSymbolFound',
                    pos: message.position,
                    token: message.token
                });
            }

            // 插件内跳转后（无论跳成功还是显示 No symbol found），展示内容已与主编辑区光标位置脱钩，
            // 缓存键必须失效，否则回到 VSCode 再点原来那个 token 会因同键判定而无响应
            this.invalidateCacheKey();
        })();

        // 不 await：点击的回包不该把消息循环挂住。但 promise 必须收口，
        // 否则 renderer 或语言服务抛错时是一条无人接手的 rejection。
        void this.withProgress<void>(ticket, updatePromise).catch(err => {
            console.error('[context-window] jump definition failed:', err);
        });
    }

    // 双击底部区域：在主编辑区打开当前上下文文件并跳转
    private async handleDoubleClick(message: any) {
        if (message.location !== 'bottomArea') {
            return;
        }

        const shown = this._lastContent ?? this.getCurrentContent()?.content;
        if (!shown?.jmpUri) {
            return;
        }

        this.currentUri = vscode.Uri.parse(shown.jmpUri.toString());
        this.currentLine = shown.range?.start.line ?? 0;
        this.currentColumn = shown.range?.start.character ?? 0;
        if (!this.currentUri) {
            return;
        }

        const document = await vscode.workspace.openTextDocument(this.currentUri);
        const line = this.currentLine;
        const character = Math.max(0, this.currentColumn);
        const range = new vscode.Range(line, character, line, character);
        const column = this._currentPanel ? vscode.ViewColumn.One : vscode.ViewColumn.Active;

        const openedEditor = await vscode.window.showTextDocument(document, {
            selection: range,
            viewColumn: column,
            preserveFocus: false,
            preview: false
        });

        if (openedEditor !== vscode.window.activeTextEditor) {
            console.error('[context-window] Failed to open text editor');
        }

        this._currentCacheKey = createCacheKey(vscode.window.activeTextEditor);
    }

    // Context Window 行号栏双击：查出当前行所属的最小函数/类/命名空间，把 range 回给 webview 设选区。
    private async handleSelectEnclosingSymbol(message: any) {
        const reqId = message.reqId;
        const reply = (range?: vscode.Range) => {
            this.postMessageToWebview({
                type: 'selectEnclosingSymbol.result',
                reqId,
                range: range ? {
                    startLineNumber: range.start.line + 1,
                    startColumn: range.start.character + 1,
                    endLineNumber: range.end.line + 1,
                    endColumn: range.end.character + 1
                } : null
            });
        };

        const uriStr = typeof message.uri === 'string' ? message.uri : '';
        const line = message.line;
        if (!uriStr || typeof line !== 'number' || !Number.isInteger(line) || line < 0) {
            reply();
            return;
        }

        try {
            const range = await enclosingSymbolRange(vscode.Uri.parse(uriStr), line);
            reply(range);
        } catch (err) {
            console.error('[context-window] selectEnclosingSymbol failed:', err);
            reply();
        }
    }

    // 定义列表项被选中：同文件只改定位，换文件才重新加载。
    private handleDefinitionItemSelected(message: any, editor: vscode.TextEditor | undefined) {
        if (!this._pickItems || message.index === undefined) {
            return;
        }
        const selected = this._pickItems[message.index];
        if (!selected) {
            return;
        }

        const ticket = this.beginRequest();
        const apply = (contentInfo: FileContentInfo) => {
            if (!this.claimRender(ticket)) {
                return;
            }
            if (this._history.length > this._historyIndex) {
                this._history[this._historyIndex].content = contentInfo;
                this._history[this._historyIndex].symbolName = nameFromContent(contentInfo);
                this.schedulePersist();
            }
            this.updateContent(contentInfo);
            this.invalidateCacheKey();
        };

        const target = definitionTarget(selected.definition);
        const updatePromise = (async () => {
            try {
                const reused = target ? await this.reuseShownContent(target.uri, target.range) : undefined;
                if (reused) {
                    apply(reused);
                    return;
                }
                apply(await this._renderer.renderDefinition(
                    editor?.document.languageId || 'plaintext',
                    selected.definition
                ));
            } catch (error) {
                if (ticket < this._shownSeq) {
                    return;
                }
                this.postMessageToWebview({
                    type: 'showContentError',
                    message: 'Failed to load definition content'
                });
            }
        })();

        void this.withProgress<void>(ticket, updatePromise).catch(err => {
            console.error('[context-window] definition item selected failed:', err);
        });
    }

    /** 当前面板已在展示该文件、文档仍打开、且版本未变时，只换 range，不重读正文。 */
    private async reuseShownContent(uri: vscode.Uri, range: vscode.Range): Promise<FileContentInfo | undefined> {
        const shown = this._lastContent;
        if (!shown?.jmpUri || shown.jmpUri.toString() !== uri.toString()) {
            return undefined;
        }
        const key = uri.toString();
        const open = vscode.workspace.textDocuments.find(d => !d.isClosed && d.uri.toString() === key);
        // 不在 textDocuments 里：没有可对比的 version，不能当命中。
        // 关掉之后磁盘可能已变，交给 renderDefinition 重新 acquire 再读。
        if (!open || open.version !== shown.documentVersion) {
            return undefined;
        }
        // 有未保存编辑时以 buffer 为准，不对磁盘戳。
        // 干净文档：git 改盘后 version 往往不变，再 stat 一次，对不上就重读。
        if (!open.isDirty && shown.fileStamp) {
            const disk = await statFile(uri);
            if (disk && !stampsEqual(shown.fileStamp, disk)) {
                return undefined;
            }
        }
        return {
            ...shown,
            range: {
                start: { line: range.start.line, character: range.start.character },
                end: { line: range.end.line, character: range.end.character }
            }
        };
    }

    private resetWebviewPanel(panel: vscode.WebviewPanel) {
        panel.webview.html = this._getHtmlForWebview(panel.webview);

        const iconPath = vscode.Uri.joinPath(this._extensionUri, 'media', 'icon.png');

        panel.iconPath = { light: iconPath, dark: iconPath };

        this.handleWebviewMessage(panel.webview);

        panel.onDidDispose(() => {
            // this.saveState();
            // 只有当前面板被关掉才清引用，否则会把后建的那个一并抹掉。
            if (this._currentPanel === panel) {
                this._currentPanel = undefined;
            }
        });
    }

    private createFloatingWebview(column: vscode.ViewColumn): vscode.WebviewPanel {
        let title = "Context Window";
        const curContext = this.getCurrentContent();
        if (curContext?.content && curContext.content.jmpUri) {
            let filePath;
            try {
                filePath = decodeURIComponent(curContext.content.jmpUri);
            } catch (e) {
                filePath = curContext.content.jmpUri;
            }
            const filename = filePath.split('/').pop()?.split('\\').pop();
            title = filename ?? "Context Window";
        }

        this._currentPanel = vscode.window.createWebviewPanel(
            FLOAT_CONTEXT_VIEW_TYPE,
            title,
            column,
            {
                enableScripts: true,
                enableForms: true,
                retainContextWhenHidden: true,
                localResourceRoots: [
                    vscode.Uri.joinPath(this._extensionUri, 'media'),
                    vscode.Uri.joinPath(this._extensionUri, 'node_modules', 'monaco-editor'),
                    vscode.Uri.joinPath(this._extensionUri, 'node_modules', 'vscode-oniguruma')
                ]
            }
        );

        this.resetWebviewPanel(this._currentPanel);

        this._currentPanel.webview.postMessage({
            type: 'pinState',
            pinned: this._pinned
        });
        return this._currentPanel;
    }

    public resolveWebviewView(
        webviewView: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken,
    ) {
        this._view = webviewView;

        this.applyWebviewOptions(webviewView.webview);
    
        // 使用 _getHtmlForWebview 方法生成 HTML 内容
        webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

        // 添加webview消息处理
        this.handleWebviewMessage(webviewView.webview);

        webviewView.onDidChangeVisibility(() => {
            if (this._view?.visible) {
                const curContext = this.getCurrentContent();
                // 有缓存内容时立即恢复；没有则保持 Monaco "Ready for content." 状态，不主动查找定义
                if (curContext?.content) {
                    // 恢复时携带 range，确保视图重新可见后能滚动并高亮到定义行
                    this.postMetadata(curContext.content, curContext.navigateLine + 1, true, this._view.webview, curContext.navigateColumn + 1);
                }
                this.postHistory();
            }
        });

        webviewView.onDidDispose(() => {
            this._view = undefined;
        });

        this.updateTitle();

        void this.restoreSession().then(() => {
            this.revealRestoredContent();
        });
    }

    public pin() {
        this.updatePinned(true);
    }

    public unpin() {
        this.updatePinned(false);
    }

    public show() {
        if (!this._view) {
            vscode.commands.executeCommand('contextView.context.focus').then(() => {
            });
            return;
        }
        this._view.show?.();
    }

    private updatePinned(value: boolean) {
        if (this._pinned === value) {
            return;
        }

        this._pinned = value;
        vscode.commands.executeCommand('setContext', ContextWindowProvider.pinnedContext, value);
        this.schedulePersist();
        // 通知 Webview
        this.postMessageToWebview({
            type: 'pinState',
            pinned: this._pinned
        });

        this.update();
    }

    private updateTitle() {
        if (!this._view) {
            return;
        }
        this._view.description = this._pinned ? "(pinned)" : undefined;
    }
    private _getHtmlForWebview(webview: vscode.Webview) {
        // 获取Monaco Editor资源的URI
        const monacoScriptUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this._extensionUri, 'node_modules', 'monaco-editor', 'min', 'vs')
        ).toString();
        
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'main.js'));
        const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'main.css'));
        const tokenPickerStyleUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'tokenPicker.css'));
        const navigationScriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'navigation.js'));

        // 方案 B：oniguruma WASM 资源 URI + 语法/注入映射（启用时才下发，避免无谓收割与体积）
        const textmateEnabled = this._isTextmateEnabled();
        const wasmUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this._extensionUri, 'node_modules', 'vscode-oniguruma', 'release', 'onig.wasm')
        ).toString();
        const grammarMaps = textmateEnabled ? getGrammarMaps() : { languageToScope: {}, injections: {}, languageToTokenConfig: {} };
        const textmateConfig = {
            enabled: textmateEnabled,
            wasmUri,
            languageToScope: grammarMaps.languageToScope,
            injections: grammarMaps.injections,
            languageToTokenConfig: grammarMaps.languageToTokenConfig
        };

        const nonce = getNonce();

        // 获取当前主题
        const currentTheme = this._getVSCodeTheme();
        const editorConfiguration = this._getVSCodeEditorConfiguration();

        //console.log('[definition] ', currentTheme);
        //console.log('[definition] ', editorConfiguration);

        return /* html */`<!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">

            <meta http-equiv="Content-Security-Policy" content="
                default-src 'none';
                style-src ${webview.cspSource} 'unsafe-inline';
                script-src 'nonce-${nonce}' 'unsafe-eval' 'wasm-unsafe-eval' ${webview.cspSource};
                worker-src ${webview.cspSource} blob:;
                child-src ${webview.cspSource} blob:;
                connect-src ${webview.cspSource} https://www.gravatar.com;
                img-src data: blob: https: ${webview.cspSource};
                font-src ${webview.cspSource} data:;
                ">

            <meta name="viewport" content="width=device-width, initial-scale=1.0">

            <link href="${styleUri}" rel="stylesheet">
            <link href="${tokenPickerStyleUri}" rel="stylesheet">
            
            <title>Definition View</title>
        </head>
        <body>
            <div class="loading"></div>
            <article id="main"></article>
            
            <!-- 主容器：左侧列表 + 右侧Monaco编辑器 -->
            <div id="jump-trail" class="jump-trail" hidden></div>
            <div id="main-container">
                <!-- 左侧定义列表 -->
                <div id="definition-list">
                    <div class="list-items">
                        <!-- 定义列表将通过JavaScript动态填充 -->
                    </div>
                </div>
                
                <!-- 右侧Monaco编辑器 -->
                <div id="container"></div>
            </div>

            <div class="progress-container">
                <div class="progress-bar"></div>
            </div>
            
            <!-- 添加一个简单的初始化脚本，用于调试和传递Monaco路径 -->
            <script nonce="${nonce}">
                //console.log('[definition] HTML loaded');
                window.monacoScriptUri = '${monacoScriptUri}';
                //console.log('[definition] Monaco path set to:', window.monacoScriptUri);

                // 设置当前主题 - 确保使用有效的Monaco主题名称
                window.vsCodeTheme = '${currentTheme}';
                //console.log('[definition] Theme set to:', window.vsCodeTheme);

                // 方案 B：真实 TextMate 语法接入所需的配置（WASM 资源 URI + 语言/注入映射）
                try {
                    window.ctxTextmate = ${JSON.stringify(textmateConfig)};
                } catch (error) {
                    console.error('[context-window] Failed to parse textmate config:', error);
                    window.ctxTextmate = { enabled: false };
                }
                
                // 传递完整编辑器配置 - 使用try-catch避免JSON序列化错误
                try {
                    window.vsCodeEditorConfiguration = ${JSON.stringify(editorConfiguration)};
                    //console.log('[definition] Editor configuration loaded', window.vsCodeEditorConfiguration);
                } catch (error) {
                    console.error('[definition] Failed to parse editor configuration:', error);
                    window.vsCodeEditorConfiguration = { 
                        editorOptions: {}, 
                        theme: '${currentTheme}' 
                    };
                }
            </script>
            
            <!-- 加载我们的主脚本，它会动态加载Monaco -->
            <script type="module" nonce="${nonce}" src="${scriptUri}" onerror="console.error('[definition] Failed to load main.js'); document.getElementById('main').innerHTML = '<div style=\\'color: red; padding: 20px;\\'>Failed to load main.js</div>'"></script>
            
            <!-- 新增底部导航栏 -->
            <div class="nav-bar">
                <button class="nav-button" id="nav-back" title="Go Back">  </button>
                <button class="nav-button" id="nav-forward" title="Go Forward">  </button>
                <button class="nav-jump" id="nav-jump" title="Jump to definition"></button>
                <div class="double-click-area" title="double-click: Jump to definition">
                    <span class="filename-display">
                        <span class="filename-text"></span>
                        <span class="filename-path">
                            <span class="filename-icon"></span>
                            <span class="filename-path-text"></span>
                        </span>
                    </span>
                </div>
                <div class="nav-mode-cluster">
                    <div class="nav-refresh" id="nav-refresh" role="button" title="Refresh the file shown in Context"></div>
                    <!-- 跳转模式：靠左，长度变化时不挤 Sticky / { }。点击上拉选择。 -->
                    <div class="jump-mode" id="jump-mode" title="Jump mode: Go to Definition">
                        <span class="nav-mode-icon" id="jump-mode-icon"></span>
                        <span class="jump-mode-label" id="jump-mode-label">Definition</span>
                    </div>
                    <div class="update-mode" id="update-mode" title="Update mode: Live">
                        <span class="nav-mode-icon" id="update-mode-icon"></span>
                        <span class="update-mode-label" id="update-mode-label">
                            <span class="update-mode-sizer" aria-hidden="true">Sticky</span>
                            <span class="update-mode-text" id="update-mode-text">Live</span>
                        </span>
                    </div>
                    <div class="nav-view-toggles" id="nav-view-toggles">
                        <div class="nav-view-toggle" id="toggle-jump-trail" role="button"></div>
                        <div class="nav-view-toggle" id="toggle-sticky-scroll" role="button"></div>
                        <div class="nav-view-toggle" id="toggle-line-blame" role="button"></div>
                        <div class="nav-view-toggle" id="toggle-hover-tips" role="button"></div>
                    </div>
                    <div class="si-indicator" id="si-indicator" title="Double-click selects the whole bracket/quote pair (including delimiters)"><svg class="si-indicator-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path class="si-indicator-braces" fill="currentColor" d="M5 2C3.89543 2 3 2.89543 3 4V6.00469C3 6.53494 2.99231 6.79889 2.91088 7.00209C2.84826 7.15835 2.71576 7.33309 2.2764 7.55276C2.10701 7.63745 2 7.81058 2 7.99997C2 8.18935 2.10699 8.36249 2.27638 8.44719C2.71569 8.66685 2.84809 8.84151 2.91076 8.99819C2.99233 9.20211 3 9.46732 3 10L3 12C3 13.1046 3.89543 14 5 14C5.27614 14 5.5 13.7761 5.5 13.5C5.5 13.2239 5.27614 13 5 13C4.44772 13 4 12.5523 4 12L4.00003 9.94145C4.00033 9.49235 4.00065 9.03033 3.83924 8.6268C3.74212 8.384 3.59654 8.17962 3.40072 8.00002C3.59646 7.82057 3.74199 7.61645 3.83912 7.37408C4.00065 6.971 4.00033 6.51001 4.00003 6.063L4 4C4 3.44772 4.44772 3 5 3C5.27614 3 5.5 2.77614 5.5 2.5C5.5 2.22386 5.27614 2 5 2ZM11 2C12.1046 2 13 2.89543 13 4V6.00469C13 6.53494 13.0077 6.79889 13.0891 7.00209C13.1517 7.15835 13.2842 7.33309 13.7236 7.55276C13.893 7.63745 14 7.81058 14 7.99997C14 8.18935 13.893 8.36249 13.7236 8.44719C13.2843 8.66685 13.1519 8.84151 13.0892 8.99819C13.0077 9.20211 13 9.46732 13 10V12C13 13.1046 12.1046 14 11 14C10.7239 14 10.5 13.7761 10.5 13.5C10.5 13.2239 10.7239 13 11 13C11.5523 13 12 12.5523 12 12L12 9.94145C11.9997 9.49235 11.9994 9.03033 12.1608 8.6268C12.2579 8.384 12.4035 8.17962 12.5993 8.00002C12.4035 7.82057 12.258 7.61645 12.1609 7.37408C11.9993 6.971 11.9997 6.51001 12 6.063L12 4C12 3.44772 11.5523 3 11 3C10.7239 3 10.5 2.77614 10.5 2.5C10.5 2.22386 10.7239 2 11 2Z"/><g class="si-indicator-badge"><circle cx="12.2" cy="12.2" r="3.9"/><path class="si-badge-check" d="M10.3 12.25 L11.55 13.55 L14.15 10.45" fill="none" stroke="#fff" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/><path class="si-badge-x" d="M10.55 10.55 L13.85 13.85 M13.85 10.55 L10.55 13.85" fill="none" stroke="#fff" stroke-width="1.4" stroke-linecap="round"/></g></svg></div>
                </div>
            </div>

            <script nonce="${nonce}" src="${navigationScriptUri}">
                // 导航按钮事件处理
            </script>
        </body>
        </html>`;
    }

    private async updateContent(contentInfo?: FileContentInfo, curLine: number =-1, curColumn: number =-1) {
        if (contentInfo && contentInfo.content.length && contentInfo.jmpUri) {
            // 只缓存最近一次的内容（供前端请求使用）
            const prevLang = this._semanticRulesLanguageId;
            this._lastContentHash = contentInfoHash(contentInfo);
            this._lastContent = contentInfo;
            if (contentInfo.languageId && contentInfo.languageId !== prevLang) {
                this._semanticRulesLanguageId = contentInfo.languageId;
                this.postThemeUpdate(contentInfo.languageId);
            }

            // 先发送元数据（不包含 body），body 由前端按需 requestContent 拉取
            // 历史里是 0-based，消息里统一转成 Monaco 的 1-based
            this.postMetadata(contentInfo, (curLine !== -1) ? curLine + 1 : -1, true, undefined, (curColumn >= 0) ? curColumn + 1 : -1);

            if (this._currentPanel) {
                let filePath;
                try {
                    filePath = decodeURIComponent(contentInfo.jmpUri);
                } catch (e) {
                    filePath = contentInfo.jmpUri;
                }
                const filename = filePath.split('/').pop()?.split('\\').pop();
                this._currentPanel.title = filename ?? "Context Window";
            }
            this.postHistory();
        } else {
            this.postMessageToWebview({
                type: 'noContent',
                body: '&nbsp;&nbsp;No symbol found.',
                updateMode: this._updateMode,
            });
            this.postHistory();
        }
    }

    /**
     * 把进度条的当前状态推给 webview。webview 是可以被换掉的（浮动/独立窗口切换、
     * reload），新的那个不知道此刻有没有更新在跑，得由这边告诉它一次。
     */
    private syncProgress(): void {
        this.postMessageToWebview({
            type: this._progressSeq > 0 ? 'beginProgress' : 'endProgress'
        });
    }

    /** 新的内容请求：拿号并接管进度条。 */
    private beginRequest(): number {
        const ticket = ++this._requestSeq;
        this._progressSeq = ticket;
        if (this._progressTimer) {
            clearTimeout(this._progressTimer);
        }
        this._progressTimer = setTimeout(() => this.endRequest(ticket), PROGRESS_TIMEOUT_MS);
        this.postMessageToWebview({ type: 'beginProgress' });
        return ticket;
    }

    /** 只有仍是最新的那一号结束时才收起进度条。 */
    private endRequest(ticket: number): void {
        if (ticket !== this._progressSeq) {
            return;
        }
        this._progressSeq = 0;
        if (this._progressTimer) {
            clearTimeout(this._progressTimer);
            this._progressTimer = undefined;
        }
        this.postMessageToWebview({ type: 'endProgress' });
    }

    /** 刷内容前调用。已有更晚的请求刷出过内容时返回 false，结果丢弃。 */
    private claimRender(ticket: number): boolean {
        if (ticket < this._shownSeq) {
            return false;
        }
        this._shownSeq = ticket;
        return true;
    }

    /** 不经请求直接刷内容（历史导航、会话恢复、外部定位）：在跑的请求一律作废。 */
    private renderDirectly(): void {
        const ticket = ++this._requestSeq;
        this._shownSeq = ticket;
        if (this._progressSeq) {
            this.endRequest(this._progressSeq);
        }
    }

    private async withProgress<T>(ticket: number, operation: Promise<T>): Promise<T> {
        try {
            return await operation;
        } finally {
            this.endRequest(ticket);
        }
    }

    private async runInitialUpdate(): Promise<void> {
        if (this._pinned) {
            return;
        }
        await this.restoreSession();
        if (this._pinned || this._restoredSession) {
            return;
        }
        this.update(/* force */ true);
    }

    private async update(ignoreCache = false) {
        if (!this._view?.visible && !this._currentPanel?.visible) {
            //console.log('[definition] update no view');
            return;
        }

        // 上一次 showDefinitionPicker 缓存的多定义条目（含 vscode.Location 引用）可能滞留；
        // 在新一轮 update 起始处清空，避免随 provider 实例长期持有不再用到的对象。
        // showDefinitionPicker 命中多定义分支时会立即重新赋值；单定义分支天然无需保留。
        this._pickItems = undefined;

        this.updateTitle();

        if (this._pinned) {
            //console.log('[definition] update pinned');
            return;
        }

        const newCacheKey = createCacheKey(vscode.window.activeTextEditor);
        if (!ignoreCache && cacheKeyEquals(this._currentCacheKey, newCacheKey)) {
            //console.log('[definition] the same cache key');
            return;
        }

        // Cancel any existing loading
        if (this._loading) {
            this._loading.cts.cancel();
            this._loading = undefined;
        }

        // 检查是否有有效的选择
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            //console.log('[definition] update no editor');
            return;
        }

        this._lastUpdateEditor = editor;
        
        //console.log('[definition] update');
        const loadingEntry = { cts: new vscode.CancellationTokenSource() };
        this._loading = loadingEntry;
        const ticket = this.beginRequest();

        const updatePromise = (async () => {
            const contentInfo = await this.getHtmlContentForActiveEditor(loadingEntry.cts.token);
            //console.log('[definition] updatePromise', contentInfo);
            if (loadingEntry.cts.token.isCancellationRequested) {
                return;
            }

            if (this._loading !== loadingEntry) {
                // A new entry has started loading since we started
                return;
            }
            this._loading = undefined;

            // Sticky 下的空结果不刷界面，也就不该顶掉更早还在跑的面板跳转。
            const renders = this._updateMode === UpdateMode.Live || !!contentInfo.jmpUri;
            if (!renders || !this.claimRender(ticket)) {
                return;
            }
            
            if (contentInfo.jmpUri) {
                this.currentUri = vscode.Uri.parse(contentInfo.jmpUri);
                this.currentLine = contentInfo.range.start.line;
                this.currentColumn = contentInfo.range.start.character;
            }
            
            this._currentCacheKey = newCacheKey;

            this._history = [];
            // 这一条没有「点击离开」的历史，落点就用定义名自身的起始位置
            this._history.push({
                content: contentInfo,
                navigateLine: this.currentLine,
                navigateColumn: this.currentColumn,
                symbolName: nameFromContent(contentInfo)
            });
            this._historyIndex = 0;
            this.schedulePersist();

            this.updateContent(contentInfo);
        })();

        // 光标驱动的自动刷新，没人在等它的结果；但取消之外的真实错误
        // （语言服务抛异常等）必须有人接，否则是一条 unhandled rejection。
        void this.withProgress<void>(ticket, updatePromise).catch(err => {
            console.error('[context-window] update failed:', err);
        });
    }

    private async getHtmlContentForActiveEditor(token: vscode.CancellationToken): Promise<FileContentInfo> {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            return createEmptyContent();
        }

        const definitions = await this.getDefinitionAtCurrentPositionInEditor(editor);

        if (token.isCancellationRequested || !definitions || definitions.length === 0) {
            return createEmptyContent();
        }

        let definition = definitions[0];

        if (definitions.length > 1) {
            const currentPosition = editor.selection.active;
            definition = await this.showDefinitionPicker(definitions, editor, currentPosition);
            if (!definition) {
                return createEmptyContent();
            }
        } else {
            // 主动隐藏定义列表
            this.postMessageToWebview({
                type: 'clearDefinitionList'
            });
        }

        // 此处 definitions 必非空，直接渲染选中的定义
        return await this._renderer.renderDefinition(editor.document.languageId, definition);
    }

    // 统一的跳转解析入口：主编辑区跟踪与面板内点击都走当前 jumpMode。
    private async getDefinitionsAt(uri: vscode.Uri, position: vscode.Position) {
        const mode = this.getJumpMode();
        if (mode === 'relation') {
            const collected = await collectCallerLocationsAt(uri, position, { silent: true });
            return collected?.locations ?? [];
        }
        return await this.executeJumpProvider(JUMP_PROVIDER_COMMAND[mode], uri, position);
    }

    /** 右键菜单：光标下的函数及其子类重写，不看当前定义。先回一版自己，子类随后补上。 */
    private async handleListContextImplementations(message: any): Promise<void> {
        const reqId = Number(message?.reqId) || 0;
        const empty: RelationImplementationList = { items: [], pending: false, timedOut: false, more: 0 };
        const post = (list: RelationImplementationList) => {
            this.postMessageToWebview({ type: 'contextImplementations', reqId: message?.reqId, ...list });
        };
        const shown = this._lastContent;
        if (!shown?.jmpUri || !this._listImplementationsAt || typeof message?.line !== 'number') {
            post(empty);
            return;
        }
        const uri = vscode.Uri.parse(shown.jmpUri);
        const position = new vscode.Position(
            Math.max(0, message.line | 0),
            Math.max(0, Number(message.character) | 0)
        );
        const list = await this._listImplementationsAt(uri, position, reqId, partial => post(partial));
        post(list);
    }

    /** 点某一项：在 Context View 里打开那个实现。 */
    private async handlePickContextImplementation(message: any): Promise<void> {
        const target = message?.target || {};
        const uriStr = typeof target.uri === 'string' ? target.uri : '';
        if (!uriStr) {
            return;
        }
        const line = Math.max(0, Number(target.line) | 0);
        const character = Math.max(0, Number(target.character) | 0);
        const name = typeof message?.name === 'string' ? message.name : '';
        const ticket = this.beginRequest();
        await this.withProgress(ticket, this.openImplementation(ticket, uriStr, line, character, name));
    }

    private async openImplementation(ticket: number, uriStr: string, line: number, character: number, name: string): Promise<void> {
        const uri = vscode.Uri.parse(uriStr);
        const position = new vscode.Position(line, character);
        const from = this._lastContent?.range?.start;
        const defs = await this.executeJumpProvider('vscode.executeDefinitionProvider', uri, position);
        const target = definitionTarget(defs[0]) ?? { uri, range: new vscode.Range(position, position) };
        const content = (await this.reuseShownContent(target.uri, target.range))
            || await this._renderer.renderUriRange(target.uri, target.range);
        if (!this.claimRender(ticket)) {
            return;
        }
        this._pickItems = undefined;
        this.postMessageToWebview({ type: 'clearDefinitionList' });
        this.addToHistory(content, from?.line ?? -1, from?.character ?? -1, name);
        this.updateContent(content);
        this.invalidateCacheKey();
    }

    /** 切到 Relation 并在 Context 里列出 Show Relation 的 incoming（caller 或引用）。 */
    async findRelationInContext(loc?: { uri?: vscode.Uri; position?: vscode.Position }): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        const uri = loc?.uri ?? editor?.document.uri;
        const position = loc?.position ?? editor?.selection.active;
        if (!uri || !position) {
            void vscode.window.showInformationMessage('Open a file and put the cursor on a symbol to find its relations.');
            return;
        }
        this._skipJumpModeContentRefresh = true;
        try {
            const cfg = vscode.workspace.getConfiguration('contextView.contextWindow');
            await cfg.update('jumpMode', 'relation', true);
        } catch (err) {
            console.error('[context-window] set jumpMode relation failed:', err);
        } finally {
            this._skipJumpModeContentRefresh = false;
        }
        this.handleJumpDefinition({
            uri: uri.toString(),
            position: { line: position.line, character: position.character }
        }, editor);
    }

    private getJumpMode(): JumpMode {
        const cfg = vscode.workspace.getConfiguration('contextView.contextWindow');
        return normalizeJumpMode(cfg.get('jumpMode', 'definition'));
    }

    private async executeJumpProvider(command: string, uri: vscode.Uri, position: vscode.Position): Promise<any[]> {
        try {
            const result = await vscode.commands.executeCommand<any[]>(command, uri, position);
            return Array.isArray(result) ? result : [];
        } catch (err) {
            console.error('[context-window] jump provider failed:', command, err);
            return [];
        }
    }

    private async getDefinitionAtCurrentPositionInEditor(editor: vscode.TextEditor) {
        return await this.getDefinitionsAt(editor.document.uri, editor.selection.active);
    }

    private updateConfiguration() {
        const config = vscode.workspace.getConfiguration('contextView');
        this._updateMode = config.get<UpdateMode>('contextWindow.updateMode') === UpdateMode.Sticky
            ? UpdateMode.Sticky
            : UpdateMode.Live;
    }

    private async showDefinitionPicker(definitions: any[], editor: vscode.TextEditor, currentPosition?: vscode.Position): Promise<any> {
        // 准备定义列表数据并发送到webview
        try {
            const definitionListData = definitions.map((definition, index) => {
                try {
                    const def = definition;
                    const uri = (def instanceof vscode.Location) ? def.uri : def.targetUri;
                    const range = (def instanceof vscode.Location) ? def.range : (def.targetSelectionRange ?? def.targetRange);
            
                    // 使用全路径
                    const displayPath = uri.fsPath;

                    return {
                        location: `${displayPath}:${range.start.line + 1}`,
                        filePath: displayPath, // 使用文件系统路径而不是URI
                        lineNumber: range.start.line,
                        columnNumber: range.start.character + 1, // 添加列号信息（转换为1-based）
                        isActive: index === 0, // 第一个定义默认激活
                        definition: definition,
                        uri: uri.toString()
                    };
                } catch (error) {
                    return null;
                }
            });
            
            // 过滤掉null项
            const validDefinitions = definitionListData.filter(item => item !== null);
            
            // 缓存定义项供后续使用
            this._pickItems = validDefinitions;
            
            // 只有在多个结果时才发送列表到 webview（面板 + 浮动窗都走 postMessageToWebview）
            if (validDefinitions.length > 1) {
                // 尝试找到与当前位置最匹配的定义作为默认选择
                const currentFileUri = editor.document.uri.toString();
                let defaultIndex = 0;
                let bestMatch = -1;
                let minDistance = Number.MAX_SAFE_INTEGER;
                
                // 如果有当前位置信息，进行精确匹配
                if (currentPosition) {
                    for (let i = 0; i < validDefinitions.length; i++) {
                        const def = validDefinitions[i];
                        if (def && def.uri === currentFileUri) {
                            // 计算位置距离（行数差 * 1000 + 列数差）
                            const lineDiff = Math.abs(def.lineNumber - currentPosition.line);
                            const charDiff = Math.abs(def.columnNumber - currentPosition.character);
                            const distance = lineDiff * 1000 + charDiff;
                            
                            if (distance < minDistance) {
                                minDistance = distance;
                                bestMatch = i;
                            }
                        }
                    }
                }
                
                // 如果找到了最佳匹配，使用它；否则查找同文件的第一个定义
                if (bestMatch !== -1) {
                    defaultIndex = bestMatch;
                } else {
                    // 回退到文件匹配
                    for (let i = 0; i < validDefinitions.length; i++) {
                        const def = validDefinitions[i];
                        if (def && def.uri === currentFileUri) {
                            defaultIndex = i;
                            break;
                        }
                    }
                }
                
                // 更新激活状态
                validDefinitions.forEach((def, index) => {
                    if (def) {
                        def.isActive = index === defaultIndex;
                    }
                });
                
                this.postMessageToWebview({
                    type: 'updateDefinitionList',
                    definitions: validDefinitions
                });
                
                // 返回匹配当前位置的定义
                return validDefinitions[defaultIndex] && validDefinitions[defaultIndex]?.definition ? validDefinitions[defaultIndex]!.definition : (validDefinitions[0]?.definition || definitions[0]);
            }
            
            // 返回第一个定义作为默认选择
            return validDefinitions.length > 0 && validDefinitions[0] ? validDefinitions[0].definition : definitions[0];
            
        } catch (error) {
            //console.error('Error preparing definitions:', error);
            return definitions[0]; // 出错时返回第一个定义
        }
    }
}

function normalizeJumpMode(value: unknown): JumpMode {
    return (typeof value === 'string' && (JUMP_MODES as readonly string[]).includes(value))
        ? value as JumpMode
        : 'definition';
}

function definitionTarget(def: vscode.Location | vscode.LocationLink | undefined): { uri: vscode.Uri; range: vscode.Range } | undefined {
    if (!def) {
        return undefined;
    }
    const loc = def as vscode.Location & vscode.LocationLink;
    if (loc.uri && loc.range) {
        return { uri: loc.uri, range: loc.range };
    }
    if (loc.targetUri) {
        const range = loc.targetSelectionRange ?? loc.targetRange;
        if (range) {
            return { uri: loc.targetUri, range };
        }
    }
    return undefined;
}

function historyUriMatches(jmpUri: string | undefined, key: string): boolean {
    if (!jmpUri) {
        return false;
    }
    if (jmpUri === key) {
        return true;
    }
    try {
        return vscode.Uri.parse(jmpUri).toString() === key;
    } catch {
        return false;
    }
}

function basenameFromUri(uri?: string): string {
    if (!uri) {
        return '';
    }
    let path = uri;
    try {
        path = decodeURIComponent(uri);
    } catch {
        path = uri;
    }
    return path.split('/').pop()?.split('\\').pop() || '';
}

// 从定义 range 截出标识符，供跳转链显示。range 通常是 targetSelectionRange（名字本身）。
function contentInfoHash(content: FileContentInfo): string {
    const stamp = content.fileStamp;
    const extra = stamp ? `:${stamp.mtime}:${stamp.size}` : '';
    return `${content.jmpUri.toString()}:${content.documentVersion}${extra}`;
}

function nameFromContent(info: FileContentInfo | undefined): string {
    if (!info || !info.content) {
        return '';
    }
    const sl = info.range?.start?.line ?? 0;
    const sc = info.range?.start?.character ?? 0;
    const el = info.range?.end?.line ?? sl;
    const ec = info.range?.end?.character ?? sc;
    const line = lineOf(info.content, sl);
    if (line === undefined) {
        return '';
    }
    let raw = sl === el
        ? line.slice(sc, ec)
        : line.slice(sc);
    raw = raw.trim();
    if (!raw) {
        const rest = line.slice(sc);
        const m = rest.match(/[A-Za-z_]\w*/);
        raw = m ? m[0] : '';
    }
    const cut = raw.search(/[<(]/);
    const short = cut > 0 ? raw.slice(0, cut) : (raw.split(/\s+/)[0] || raw);
    return short.length > 40 ? short.slice(0, 40) + '…' : short;
}

// 只取第 index 行（0-based）。整篇 split 在千万字符的 d.ts 上要好几秒，且会卡住扩展宿主。
function lineOf(text: string, index: number): string | undefined {
    if (index < 0) {
        return undefined;
    }
    let start = 0;
    for (let i = 0; i < index; i++) {
        const nl = text.indexOf('\n', start);
        if (nl < 0) {
            return undefined;
        }
        start = nl + 1;
    }
    const nl = text.indexOf('\n', start);
    const end = nl < 0 ? text.length : (nl > start && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl);
    return text.slice(start, end);
}

// 统一的空内容工厂，替代多处重复的空 FileContentInfo 字面量
function createEmptyContent(): FileContentInfo {
    return {
        content: '',
        range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 0 }
        },
        jmpUri: '',
        languageId: 'plaintext',
        documentVersion: 0,
        lineCount: 0
    };
}

function getNonce() {
    let text = '';
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) {
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
}

