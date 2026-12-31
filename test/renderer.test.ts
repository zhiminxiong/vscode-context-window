import { beforeEach, describe, expect, it } from 'vitest';
import { Renderer } from '../src/renderer';
import { makeDocument, setCommand, setupVscode } from './support/vscode';

// 窗口刚重载时，语言服务（如 rust-analyzer）比面板晚就绪：先取不到语义 token，过一阵才取得到。
// 取不到的结果不能被缓存，否则这份文档在面板里会一直没有语义着色。

const LEGEND = { tokenTypes: ['selfKeyword', 'function'], tokenModifiers: ['declaration'] };
const DATA = new Uint32Array([0, 0, 4, 0, 1]);

const doc = makeDocument('proj/context.rs', 'fn f(&self) {}\n');

function languageServer(ready: { value: boolean }) {
    return {
        'vscode.provideDocumentSemanticTokensLegend': () => (ready.value ? LEGEND : undefined),
        'vscode.provideDocumentSemanticTokens': () => (ready.value ? { data: DATA } : undefined),
    };
}

function setup(ready: { value: boolean }, largeFileKb: number) {
    setupVscode({
        settings: {
            'contextView.contextWindow.useDefaultTokenizer': false,
            'contextView.contextWindow.backendLargeFileSize': largeFileKb,
        },
        documents: [doc],
        commands: languageServer(ready),
    });
}

describe('Renderer 取语义 token', () => {
    let ready: { value: boolean };
    beforeEach(() => { ready = { value: false }; });

    // backendLargeFileSize = 0 让任何文件都算大文件、进后端缓存，覆盖缓存里留下空结果的情形。
    for (const [name, largeFileKb] of [['小文件', 100], ['进后端缓存的大文件', 0]] as const) {
        it(`${name}：语言服务就绪前取不到，就绪后能取到`, async () => {
            setup(ready, largeFileKb);
            const renderer = new Renderer();
            await renderer.getContentByUri(doc.uri as any);

            expect(await renderer.fetchSemanticForUri(doc.uri as any)).toBeNull();

            ready.value = true;
            const semantic = await renderer.fetchSemanticForUri(doc.uri as any);
            expect(semantic?.legend).toEqual(LEGEND);
            expect(semantic?.data).toEqual([...DATA]);
        });

        it(`${name}：就绪前下发内容时没有 legend，就绪后再次下发就带上`, async () => {
            setup(ready, largeFileKb);
            const renderer = new Renderer();
            expect((await renderer.getContentByUri(doc.uri as any)).legend).toBeNull();

            ready.value = true;
            expect((await renderer.getContentByUri(doc.uri as any)).legend).toEqual(LEGEND);
        });
    }

    it('取到的数据命中缓存，不再请求语言服务', async () => {
        setup(ready, 0);
        ready.value = true;
        const renderer = new Renderer();
        await renderer.getContentByUri(doc.uri as any);
        await renderer.fetchSemanticForUri(doc.uri as any);

        let calls = 0;
        setCommand('vscode.provideDocumentSemanticTokens', () => { calls++; return { data: DATA }; });
        expect((await renderer.fetchSemanticForUri(doc.uri as any))?.data).toEqual([...DATA]);
        expect(calls).toBe(0);
    });

    it('expectsSemantic：默认 tokenizer 模式或该语言关闭语义高亮时不期待语义 token（不必重试）', async () => {
        setup(ready, 100);
        const renderer = new Renderer();
        expect(await renderer.expectsSemantic(doc.uri as any)).toBe(true);

        setupVscode({
            settings: { 'contextView.contextWindow.useDefaultTokenizer': true },
            documents: [doc],
        });
        expect(await new Renderer().expectsSemantic(doc.uri as any)).toBe(false);

        setupVscode({
            settings: {
                'contextView.contextWindow.useDefaultTokenizer': false,
                'editor.semanticHighlighting.enabled': false,
            },
            documents: [doc],
        });
        expect(await new Renderer().expectsSemantic(doc.uri as any)).toBe(false);
    });
});
