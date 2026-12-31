import * as vscode from 'vscode';
import { debugLog } from './log';

// 后端透传给前端的语义 token 负载。
// legend：tokenTypes / tokenModifiers 索引表（由语言服务器提供，按语言而定）。
// data：LSP 标准 5 元组 delta 编码 [ΔLine, ΔStartChar, length, tokenTypeIdx, tokenModifiers]，
//       Uint32Array 转成 number[] 以便跨 webview 序列化。
export interface SemanticLegend {
    tokenTypes: string[];
    tokenModifiers: string[];
}

export interface SemanticPayload {
    legend: SemanticLegend;
    data: number[];
}

export interface FileStamp {
    mtime: number;
    size: number;
}

export interface FileContentInfo {
    content: string;
    range: {
        start: { line: number; character: number };
        end: { line: number; character: number };
    };
    jmpUri: string;
    languageId: string; // 添加语言ID用于Monaco Editor
    documentVersion: number;
    lineCount: number;
    semantic?: SemanticPayload | null; // VSCode 语义 token（按需，可能为空）
    // 对齐 VSCode：legend 与 data 解耦。legend 快、随内容一起下发，供前端首帧建 styling；
    // data慢、异步补取。此字段为「仅 legend」，即使 data 尚未取到也可先行下发。
    legend?: SemanticLegend | null;
    // 上次读到这份正文时的磁盘 mtime+size。git 改盘而 VS Code 不重载时，
    // doc.version 不变，靠这个判断该不该丢缓存、改从磁盘读。
    fileStamp?: FileStamp | null;
}

interface FileCacheEntry {
    content: string;
    languageId: string;
    documentVersion: number;  // 添加：文档版本号
    fileStamp?: FileStamp | null;
    // 与内容同版本缓存的语义 token。只缓存取到的数据：取不到（语言服务未就绪）不记，下次再取。
    semantic?: SemanticPayload | null;
    // 仅 legend 的缓存（比 data 便宜很多、稳定）：命中时可直接随内容下发，避免每次重取。同样只缓存取到的。
    legend?: SemanticLegend | null;
}

// loadContent 的返回结构：仅包含与 range 无关的内容与元数据
interface LoadedContent {
    content: string;
    languageId: string;
    documentVersion: number;
    lineCount: number;
    semantic?: SemanticPayload | null;
    legend?: SemanticLegend | null;
    fileStamp?: FileStamp | null;
}

export async function statFile(uri: vscode.Uri): Promise<FileStamp | null> {
    if (uri.scheme !== 'file' && uri.scheme !== 'vscode-remote') {
        return null;
    }
    try {
        const st = await vscode.workspace.fs.stat(uri);
        return { mtime: st.mtime, size: st.size };
    } catch {
        return null;
    }
}

export function stampsEqual(a?: FileStamp | null, b?: FileStamp | null): boolean {
    return !!a && !!b && a.mtime === b.mtime && a.size === b.size;
}

export class Renderer {
    private readonly _disposables: vscode.Disposable[] = [];
        
    // 创建一个事件发射器用于通知需要重新渲染
    private readonly _onNeedsRender = new vscode.EventEmitter<void>();
    public readonly needsRender: vscode.Event<void>;

    // 大文件内容缓存。
    // 利用 JS Map 保持插入顺序的特性实现 O(1) LRU：
    //   命中时 delete + set 把条目移到末尾（最近使用）；
    //   淘汰时直接取 keys().next().value（最旧条目）。
    private readonly _fileCache = new Map<string, FileCacheEntry>();
    // 每个 uri 上次读正文时的磁盘戳。小文件不进 _fileCache，git 改盘后仍靠这里发现。
    // invalidateUri 只清内容、不清戳，否则 Refresh 后对不上旧盘、会误信过期 buffer。
    private readonly _fileStamps = new Map<string, FileStamp>();
    // 后端大文件缓存容量（可配）：最多缓存多少个大文件
    private maxCacheSize = 20;
    // 大文件 size 阈值（字节，可配）：文件内容超过该大小视为大文件，需要后端缓存
    private largeFileSizeThreshold = 100 * 1024;

    constructor() {
        // 使用自己的事件发射器
        this.needsRender = this._onNeedsRender.event;

        // 读取缓存配置，并监听配置变更
        this.refreshConfig();
        this._disposables.push(
            vscode.workspace.onDidChangeConfiguration(e => {
                if (e.affectsConfiguration('contextView.contextWindow.backendCacheSize') ||
                    e.affectsConfiguration('contextView.contextWindow.backendLargeFileSize')) {
                    this.refreshConfig();
                }
            })
        );
    }

    // 从 VS Code 配置读取后端缓存参数
    private refreshConfig(): void {
        const cfg = vscode.workspace.getConfiguration('contextView.contextWindow');
        this.maxCacheSize = Math.max(1, cfg.get('backendCacheSize', 20));
        // 配置以 KB 为单位，转换为字节
        this.largeFileSizeThreshold = cfg.get('backendLargeFileSize', 100) * 1024;
        // 新容量可能比当前缓存小，主动裁剪到位
        while (this._fileCache.size > this.maxCacheSize) {
            this.evictLRU();
        }
    }

    dispose() {
        let item: vscode.Disposable | undefined;
        while ((item = this._disposables.pop())) {
            item.dispose();
        }
        this._onNeedsRender.dispose();

        this._fileCache.clear();
        this._fileStamps.clear();
    }

    public invalidateUri(uri: vscode.Uri): void {
        this._fileCache.delete(uri.toString());
    }

    // 判断某文档对应语言是否启用了语义高亮（对齐 VSCode：读取 editor.semanticHighlighting.enabled，
    // 并按文档语言解析 "[languageId]": {...} 这类按语言覆盖）。
    // 取值规则与 VSCode 一致：仅当显式为 false 时禁用；true / "configuredByTheme" / 未设置 均视为启用。
    private isSemanticHighlightingEnabled(doc: vscode.TextDocument): boolean {
        const val = vscode.workspace
            .getConfiguration('editor', doc)
            .get<boolean | string>('semanticHighlighting.enabled');
        return val !== false;
    }

    // 仅在非默认 tokenizer 模式（useDefaultTokenizer 关闭）下才向语言服务器索取语义 token：
    // 此时基础语法层由真实 TextMate 接管、语义层叠加其上。默认模式纯用 Monaco 内置 tokenizer，无需多一次较贵的语义请求。
    // 同时尊重 VSCode 的 editor.semanticHighlighting.enabled（含按语言覆盖，如 "[csharp]": {...}）：
    // 某语言显式关闭语义高亮时，与主编辑器一致——完全不取、不下发语义 token，纯靠 TextMate 着色。
    private wantsSemantic(doc: vscode.TextDocument): boolean {
        return !vscode.workspace
            .getConfiguration('contextView.contextWindow')
            .get<boolean>('useDefaultTokenizer', true)
            && this.isSemanticHighlightingEnabled(doc);
    }

    /** 这份文档此刻是否应该有语义 token（取不到时值得重试）。 */
    public async expectsSemantic(uri: vscode.Uri): Promise<boolean> {
        return this.wantsSemantic(await this.acquireDocument(uri));
    }

    public async renderUriRange(uri: vscode.Uri, range: vscode.Range): Promise<FileContentInfo> {
        return this.getFileContents(uri, range, 'plaintext');
    }

    public async renderDefinition(languageId: string, def: vscode.Location | vscode.LocationLink): Promise<FileContentInfo> {
        if (def instanceof vscode.Location) {
            return await this.getFileContents(def.uri, def.range, languageId);
        } else {
            if (def.targetSelectionRange)
                return await this.getFileContents(def.targetUri, def.targetSelectionRange, languageId);
            else
                return await this.getFileContents(def.targetUri, def.targetRange, languageId);
        }
    }

    /**
     * 跳转渲染：读取文件内容并补上定位 range。
     */
    private async getFileContents(uri: vscode.Uri, range: vscode.Range, languageId: string): Promise<FileContentInfo> {
        const loaded = await this.loadContent(uri, languageId);
        return {
            content: loaded.content,
            range: {
                start: { line: range.start.line, character: range.start.character },
                end: { line: range.end.line, character: range.end.character }
            },
            jmpUri: uri.toString(),
            languageId: loaded.languageId,
            documentVersion: loaded.documentVersion,
            lineCount: loaded.lineCount,
            semantic: loaded.semantic,
            legend: loaded.legend,
            fileStamp: loaded.fileStamp ?? null
        };
    }

    /**
     * 按 URI 现取文件完整内容（与跳转 range 无关）。
     * 用于前端回源：单槽快照未命中时直接按 uri 重新取内容，
     * 大文件自动命中 _fileCache，小文件重新读取也很便宜。
     * 由调用方负责把定位信息（range/curLine）补上，本方法只管内容。
     */
    public async getContentByUri(uri: vscode.Uri): Promise<LoadedContent> {
        return this.loadContent(uri);
    }

    // 取文档对象：优先复用 VSCode 中已存在且未关闭的 TextDocument，只在确实没有时才 openTextDocument。
    // 为什么不能无脑 openTextDocument：主线程 BoundModelReferenceCollection 对扩展打开的文档是
    // 「每次调用 push 一条新引用 + 各自 3 分钟 TTL」，并在引用数达 60 时批量 dispose 最老的 10 条。
    // 每 dispose 一条就会触发 onDidCloseTextDocument，而 TS 扩展的 closeResource 里
    // `if (wasBufferOpen) this.requestAllDiagnostics()` 会让所有已打开文件重跑诊断。
    // 于是「context 里跳几次→ 引用堆积 → 批量关闭 → 连环全量诊断」把单线程语言服务器占满，
    // 而vscode.executeDefinitionProvider 内部硬编码 CancellationToken.None、无法取消也无法插队，
    // 只能干等前面的活干完 —— 这正是"跳一圈回来再点原token 要 2.4s"的根因。
    // 复用已有文档可避免同一文件反复累积引用，是减少这类风暴最直接的一招。
    private async acquireDocument(uri: vscode.Uri): Promise<vscode.TextDocument> {
        const key = uri.toString();
        const existing = vscode.workspace.textDocuments.find(d => !d.isClosed && d.uri.toString() === key);
        // console.log(`acquireDocument: ${key}, existing: ${existing}`);
        return existing ?? await vscode.workspace.openTextDocument(uri);
    }

    /**
     * 统一的内容加载逻辑：打开文档 → 查缓存 → 判定大文件 → 入缓存。
     * 是 getFileContents 与 getContentByUri 的公共底座，避免两处流程重复、行为漂移。
     * @param fallbackLanguageId 当文档自身无 languageId 时的回退语言（跳转场景传入当前编辑器语言）
     */
    private async loadContent(uri: vscode.Uri, fallbackLanguageId?: string): Promise<LoadedContent> {
        const cacheKey = uri.toString();
        const diskStampP = statFile(uri);
        const doc = await this.acquireDocument(uri);
        const diskStamp = await diskStampP;
        const currentVersion = doc.version;
        const prevStamp = this._fileCache.get(cacheKey)?.fileStamp ?? this._fileStamps.get(cacheKey);
        const diskChanged = !!(diskStamp && prevStamp && !stampsEqual(prevStamp, diskStamp));
        // 语义 token 的取舍见 wantsSemantic。
        const needSemantic = this.wantsSemantic(doc);

        const fileExtension = uri.fsPath.toLowerCase().split('.').pop();
        const finalLanguageId = fileExtension === 'inc' ? 'cpp' : (doc.languageId || fallbackLanguageId || 'plaintext');

        // git 改盘而 VS Code 没重载：buffer / 大文件缓存都可能仍是旧的，doc.version 也不涨。
        // 未保存的编辑以 buffer 为准，不覆盖。
        if (!doc.isDirty && diskChanged && diskStamp) {
            const content = await this.readDiskText(uri);
            const semantic = undefined;
            const legend = needSemantic ? await this.getLegendTokens(doc) : undefined;
            this._fileStamps.set(cacheKey, diskStamp);
            if (this._fileCache.has(cacheKey) || content.length > this.largeFileSizeThreshold) {
                this.addToCache(cacheKey, {
                    content,
                    languageId: finalLanguageId,
                    documentVersion: currentVersion,
                    fileStamp: diskStamp,
                    semantic,
                    legend: legend ?? undefined
                });
            }
            return {
                content,
                languageId: finalLanguageId,
                documentVersion: currentVersion,
                lineCount: this.lineCountOf(content),
                semantic,
                legend: legend ?? null,
                fileStamp: diskStamp
            };
        }

        if (diskStamp) {
            this._fileStamps.set(cacheKey, diskStamp);
        }

        // 命中后端大文件缓存且版本一致：直接返回，并把条目移到末尾（O(1) LRU）
        const cached = this._fileCache.get(cacheKey);
        if (cached && cached.documentVersion === currentVersion) {
            this._fileCache.delete(cacheKey);
            this._fileCache.set(cacheKey, cached);
            if (diskStamp && !cached.fileStamp) {
                cached.fileStamp = diskStamp;
            }
            // 对齐 VSCode：内容加载阶段不阻塞取整篇 data，只取（或复用）legend 随内容下发；
            // data 交由上层 scheduleSemanticUpdate 异步补取，避免拖慢首屏内容返回。
            let legend = cached.legend;
            if (needSemantic && !legend) {
                legend = await this.getLegendTokens(doc);
                // null 可能只是语言服务还没起来（刚重载窗口），不缓存，下次再问
                if (legend) {
                    cached.legend = legend;
                }
            }
            return {
                content: cached.content,
                languageId: cached.languageId,
                documentVersion: currentVersion,
                lineCount: doc.lineCount,
                // 已缓存到的 data 直接带出（命中即用）；未取过则为 undefined，交由上层异步补取
                semantic: needSemantic ? cached.semantic : null,
                legend: needSemantic ? (legend ?? null) : null,
                fileStamp: diskStamp ?? cached.fileStamp ?? null
            };
        }

        const content = this.readFullFileContent(doc);
        // 语义 token 三态：
        //   undefined —— 本次未向语言服务器索取整篇 data（内容优先返回，data 交上层异步补取；
        //                默认 tokenizer 模式 / 该语言关闭语义高亮时也是 undefined）；
        //   null      —— 索取过但确认为空（未装语言扩展 / 不支持语义 token / 无 token），不必重取；
        //   Payload   —— 索取到数据。
        // 对齐 VSCode：这里不再 `await getSemanticTokens`（整篇 data 慢），让内容立即返回、TextMate 先着色；
        // 只取「legend」（快）随内容下发，供前端首帧建 styling；data 由上层 fetchSemanticForUri 异步补取。
        const semantic = undefined;
        const legend = needSemantic ? await this.getLegendTokens(doc) : undefined;

        // 按内容字节大小判定是否为大文件（content 已无条件读取，零额外开销）
        if (content.length > this.largeFileSizeThreshold) {
            this.addToCache(cacheKey, {
                content,
                languageId: finalLanguageId,
                documentVersion: currentVersion,
                fileStamp: diskStamp ?? null,
                semantic,
                legend: legend ?? undefined
            });
        }

        return {
            content,
            languageId: finalLanguageId,
            documentVersion: currentVersion,
            lineCount: doc.lineCount,
            semantic,
            legend: legend ?? null,
            fileStamp: diskStamp ?? null
        };
    }

    /**
     * 轻量获取「仅 legend」（tokenTypes / tokenModifiers 索引表），不取整篇 data。
     * 对齐 VSCode 架构：provider 注册时 legend 即已知、data 才异步流入。
     * legend 只由 `provideDocumentSemanticTokensLegend` 得到，成本远低于取整篇 data（不跑整篇语义分析），
     * 因此可在「内容下发阶段」随内容一起下发，使前端首帧就用完整 legend 建 styling。
     * 未装语言扩展 / 不支持语义 token →返回 null，前端保持 TextMate 着色。
     */
    private async getLegendTokens(doc: vscode.TextDocument): Promise<SemanticLegend | null> {
        try {
            const legend = await vscode.commands.executeCommand<vscode.SemanticTokensLegend>(
                'vscode.provideDocumentSemanticTokensLegend', doc.uri);
            if (!legend || !legend.tokenTypes || legend.tokenTypes.length === 0) {
                return null;
            }
            return {
                tokenTypes: Array.from(legend.tokenTypes),
                tokenModifiers: Array.from(legend.tokenModifiers || [])
            };
        } catch (e) {
            debugLog('semantic', `legend request failed: ${doc.uri.toString()}: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
            return null;
        }
    }

    /**
     * 供上层异步补取整篇语义 token（对齐 VSCode ModelSemanticColoring：内容先渲染、data 稍后覆盖）。
     * 内部做 needSemantic 判定与缓存回填；返回 null 表示无需/无semantic（前端保持 TextMate 着色）。
     * 注意：不阻塞内容加载，由 contextView 在内容下发后带 debounce 调用。
     */
    public async fetchSemanticForUri(uri: vscode.Uri): Promise<SemanticPayload | null> {
        const doc = await this.acquireDocument(uri);
        if (!this.wantsSemantic(doc)) {
            return null;
        }

        const cacheKey = uri.toString();
        const cached = this._fileCache.get(cacheKey);
        // 缓存里已有整篇 data 且版本一致：直接用，避免重复请求语言服务器。
        // 空结果不缓存：语言服务（如 rust-analyzer）刚起来时会取不到，之后就能取到了。
        if (cached && cached.documentVersion === doc.version && cached.semantic) {
            return cached.semantic;
        }

        const semantic = await this.getSemanticTokens(doc);
        // 回填缓存。注意必须重新 get：上面的 await 期间事件循环可能已改动缓存
        //（其他跳转 addToCache 新增此条目、LRU 淘汰旧条目、或新版本覆盖），
        // 前面的 cached 是await 之前的快照，可能已失效/为undefined，不能直接复用。
        // 仅当该 key 当前确实在缓存中且版本仍一致时才回填，避免写进孤儿对象或污染新版本。
        const latest = this._fileCache.get(cacheKey);
        if (semantic && latest && latest.documentVersion === doc.version) {
            latest.semantic = semantic;
            // data 里也带着权威legend，一并回填，之后命中直接复用
            latest.legend = semantic.legend;
        }
        return semantic;
    }

    /** 供上层做版本校验：拿当前文档版本（对齐 VSCode getVersionId 的过期丢弃） */
    public async getDocumentVersion(uri: vscode.Uri): Promise<number> {
        const doc = await this.acquireDocument(uri);
        return doc.version;
    }

    /**
     * 取整文档的 VSCode 语义 token：调用与编辑器同源的内置命令，
     * 拿到的就是当前语言服务器（cpptools/gopls/TS 等）产出的语义分类。
     * 与编辑器显示的是整文档坐标，前端 Monaco 显示也是整文档，坐标天然一一对应。
     * 任意失败（未装语言扩展 / 不支持语义 token / 文档未纳入分析）均返回 null，前端回退到基础着色。
     */
    private async getSemanticTokens(doc: vscode.TextDocument): Promise<SemanticPayload | null> {
        const uri = doc.uri;
        try {
            const legend = await this.getLegendTokens(doc);
            if (!legend) {
                return null;
            }
            // 1) 先试整文档（< 10 万字符的文件 TS 等语言服务直接给）
            const full = await vscode.commands.executeCommand<vscode.SemanticTokens>(
                'vscode.provideDocumentSemanticTokens', uri);
            let data: number[] | null =
                (full && full.data && full.data.length) ? Array.from(full.data) : null;

            // 2) 整文档为空（大文件被 TS 的 100000 字符上限拒绝）→ 按行分段用 range provider 拼接
            if (!data) {
                data = await this.collectRangeTokensByChunks(doc);
            }
            if (!data || data.length === 0) {
                return null;
            }

            return {
                legend,
                data
            };
        } catch (e) {
            debugLog('semantic', `tokens request failed: ${doc.uri.toString()}: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
            return null;
        }
    }

    /**
     * 大文件分段取语义 token：VSCode 内置 TS 扩展对 > 100000 字符的文档会直接跳过整文档语义 token，
     * 但 range provider 只校验「单次请求范围」的长度。语义 token 不跨行（LSP 规定每个 token 在单行内），
     * 故按行边界切成多段（每段 < 上限）逐段取 range 语义 token，解码为文档绝对坐标后合并，
     * 再重新编码为一份完整的、从文档 (0,0) 起的 delta 序列。前端解码逻辑无需改动。
     */
    private async collectRangeTokensByChunks(doc: vscode.TextDocument): Promise<number[] | null> {
        const LIMIT = 90000; // 留余量，低于 TS 硬编码的 100000
        // 文档由上层（loadContent → acquireDocument）传入复用，此处不再 openTextDocument，
        // 避免同一文件在一次渲染里被重复 push 到主线程的 model 引用集合。
        const uri = doc.uri;

        // 按行切分（token 不跨行，行边界切不截断、段间不重叠）
        const ranges: vscode.Range[] = [];
        let segStart = 0;
        let segChars = 0;
        for (let line = 0; line < doc.lineCount; line++) {
            const lineLen = doc.lineAt(line).text.length + 1; // +1 估算换行符
            if (segChars > 0 && segChars + lineLen > LIMIT) {
                ranges.push(new vscode.Range(segStart, 0, line, 0)); // [segStart, line)
                segStart = line;
                segChars = 0;
            }
            segChars += lineLen;
        }
        ranges.push(new vscode.Range(segStart, 0, doc.lineCount, 0));

        // 逐段取（并行发起，减少往返等待）
        const segs = await Promise.all(ranges.map(r =>
            vscode.commands.executeCommand<vscode.SemanticTokens>(
                'vscode.provideDocumentRangeSemanticTokens', uri, r)
        ));

        // 解码为文档绝对坐标 token
        const abs: Array<{ line: number; char: number; len: number; type: number; mod: number }> = [];
        for (const seg of segs) {
            if (!seg || !seg.data || seg.data.length === 0) { continue; }
            const d = seg.data;
            let line = 0, char = 0;
            for (let i = 0; i + 4 < d.length; i += 5) {
                if (d[i] === 0) { char += d[i + 1]; }
                else { line += d[i]; char = d[i + 1]; }
                abs.push({ line, char, len: d[i + 2], type: d[i + 3], mod: d[i + 4] });
            }
        }
        if (abs.length === 0) { return null; }

        // 段按行递增、段内递增，整体已有序；排序做边界保险
        abs.sort((a, b) => a.line - b.line || a.char - b.char);

        // 重新编码为文档绝对坐标的 delta 5 元组
        const out: number[] = [];
        let pl = 0, pc = 0;
        for (const t of abs) {
            const dLine = t.line - pl;
            const dChar = dLine === 0 ? t.char - pc : t.char;
            out.push(dLine, dChar, t.len, t.type, t.mod);
            pl = t.line; pc = t.char;
        }
        return out;
    }

    // 读取完整文件内容
    private readFullFileContent(doc: vscode.TextDocument): string {
        const rangeText = new vscode.Range(0, 0, doc.lineCount, 0);
        return doc.getText(rangeText);
    }

    private async readDiskText(uri: vscode.Uri): Promise<string> {
        const bytes = await vscode.workspace.fs.readFile(uri);
        return new TextDecoder('utf8').decode(bytes);
    }

    private lineCountOf(text: string): number {
        if (!text) {
            return 1;
        }
        let n = 1;
        for (let i = 0; i < text.length; i++) {
            if (text.charCodeAt(i) === 10) {
                n++;
            }
        }
        return n;
    }

    // 添加到缓存（O(1) LRU）
    private addToCache(key: string, entry: FileCacheEntry): void {
        // 如果已存在，先删除再插入，使其移到末尾（最近使用）
        if (this._fileCache.has(key)) {
            this._fileCache.delete(key);
            this._fileCache.set(key, entry);
            return;
        }

        // 如果缓存已满，淘汰最久未访问的（Map 头部）
        while (this._fileCache.size >= this.maxCacheSize) {
            this.evictLRU();
        }

        // 添加新条目（位于末尾）
        this._fileCache.set(key, entry);
    }

    // LRU 淘汰：移除最久未访问的条目（Map 头部，O(1)）
    private evictLRU(): void {
        const oldestKey = this._fileCache.keys().next().value;
        if (oldestKey !== undefined) {
            this._fileCache.delete(oldestKey);
        }
    }
}
