// 'vscode' 模块的测试桩（见 vitest.config.mts 的 alias）。只实现测试用到的部分：
// extensions.all、workspace.getConfiguration(section).get(key)，以及 Renderer 取文档/语义 token 要用的 API。
// 每个用例先调 setupVscode 重置。

export interface FakeExtension {
    extensionPath: string;
    packageJSON: any;
}

export const extensions: { all: FakeExtension[] } = { all: [] };

let settings: Record<string, unknown> = {};

export class EventEmitter<T> {
    private listeners: Array<(e: T) => void> = [];
    event = (listener: (e: T) => void) => {
        this.listeners.push(listener);
        return { dispose: () => { this.listeners = this.listeners.filter(l => l !== listener); } };
    };
    fire(e: T) { this.listeners.forEach(l => l(e)); }
    dispose() { this.listeners = []; }
}

export class Range {
    constructor(public startLine: number, public startCharacter: number, public endLine: number, public endCharacter: number) {}
}

export interface FakeDocument {
    uri: { toString(): string; fsPath: string; scheme: string };
    version: number;
    languageId: string;
    isClosed: boolean;
    isDirty: boolean;
    lineCount: number;
    getText(range?: Range): string;
}

export function makeDocument(path: string, text: string, languageId = 'rust'): FakeDocument {
    const uri = { toString: () => `file:///${path}`, fsPath: path, scheme: 'file' };
    return { uri, version: 1, languageId, isClosed: false, isDirty: false, lineCount: text.split('\n').length, getText: () => text };
}

// executeCommand 的行为由用例按命令名提供；没提供的命令返回 undefined（与语言服务未就绪时一致）。
const commandHandlers = new Map<string, (...args: any[]) => unknown>();
const documents: FakeDocument[] = [];

export const commands = {
    async executeCommand(command: string, ...args: any[]) {
        return commandHandlers.get(command)?.(...args);
    },
};

export const workspace = {
    getConfiguration(section: string) {
        return {
            get<T>(key: string, defaultValue?: T): T {
                const value = settings[`${section}.${key}`];
                return (value === undefined ? defaultValue : value) as T;
            },
        };
    },
    onDidChangeConfiguration: () => ({ dispose() {} }),
    get textDocuments() { return documents; },
    openTextDocument: async (uri: { toString(): string }) => documents.find(d => d.uri.toString() === uri.toString()),
    fs: {
        stat: async () => ({ mtime: 1, size: 1 }),
        readFile: async () => new Uint8Array(),
    },
};

// settings 的键写完整设置名，如 'workbench.colorTheme'、'editor.semanticTokenColorCustomizations'。
export function setupVscode(options: {
    extensions?: FakeExtension[];
    settings?: Record<string, unknown>;
    documents?: FakeDocument[];
    commands?: Record<string, (...args: any[]) => unknown>;
}): void {
    extensions.all = options.extensions ?? [];
    settings = options.settings ?? {};
    documents.length = 0;
    documents.push(...(options.documents ?? []));
    commandHandlers.clear();
    Object.entries(options.commands ?? {}).forEach(([name, fn]) => commandHandlers.set(name, fn));
}

// 用例中途改某一项设置（其余不变），用来验证缓存失效。
export function setSetting(name: string, value: unknown): void {
    settings = { ...settings, [name]: value };
}

// 用例中途改某个命令的行为（模拟语言服务从没就绪变成就绪）。
export function setCommand(name: string, fn: (...args: any[]) => unknown): void {
    commandHandlers.set(name, fn);
}
