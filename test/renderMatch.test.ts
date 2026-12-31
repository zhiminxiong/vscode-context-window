import { beforeAll, describe, expect, it } from 'vitest';
// Monaco 自己的主题实现：和 webview 里渲染语义 token 时查颜色/字体用的是同一份。
import { TokenTheme } from '../node_modules/monaco-editor/esm/vs/editor/common/languages/supports/tokenization.js';
import {
    applyMonacoTheme,
    getEffectiveTokenStyle,
    installSemanticRenderMatch,
} from '../media/editorTheme.js';

// 与 monaco standaloneThemeService.js 里 getTokenStyleMetadata 的实现一致：
// 先查 tokenTheme，再把元数据位拆成颜色索引和样式位。installSemanticRenderMatch 补丁的就是这个方法。
class FakeStandaloneTheme {
    tokenTheme: any;
    getTokenStyleMetadata(type: string, modifiers: string[]) {
        const metadata = this.tokenTheme._match([type].concat(modifiers).join('.')).metadata;
        const fontStyle = (metadata >>> 11) & 15;
        return {
            foreground: (metadata >>> 15) & 511,
            italic: Boolean(fontStyle & 1),
            bold: Boolean(fontStyle & 2),
            underline: Boolean(fontStyle & 4),
            strikethrough: Boolean(fontStyle & 8),
        };
    }
}

const rule = (selector: string, style: object) => {
    const [type, ...modifiers] = selector.split('.');
    return { type, modifiers, ...style };
};

const CONFIG = {
    theme: 'vs',
    // 已知类型的规则（resolveSemanticRules 的产物）
    themeSemanticRules: [
        { token: 'variable', foreground: '000080' },
        { token: 'variable.declaration', foreground: '000080', fontStyle: 'bold' },
        { token: 'method', foreground: 'a00000', fontStyle: 'bold' },
    ],
    // rust-analyzer 的自定义类型与 *.mutable（resolveSemanticSelectorStyles 的产物）
    themeSemanticSelectorStyles: {
        defaults: [rule('keyword', { foreground: '0000ff' }), rule('*.mutable', { underline: true })],
        explicit: [rule('*.declaration', { bold: true, italic: false, underline: false, strikethrough: false })],
        superTypes: { selfKeyword: 'keyword' },
    },
};

const theme = new FakeStandaloneTheme();

function hex(foreground: number) {
    return String(theme.tokenTheme.getColorMap()[foreground]).toLowerCase();
}

function styleOf(token: string, language = 'rust') {
    const [type, ...modifiers] = token.split('.');
    return theme.getTokenStyleMetadata(type, modifiers, language as any);
}

beforeAll(() => {
    let defined: any;
    Object.assign(globalThis, {
        window: { vsCodeEditorConfiguration: CONFIG },
        monaco: { editor: { defineTheme: (_name: string, data: any) => { defined = data; } } },
        // colorUtils.getCssVars 读 CSS 变量；node 里没有 DOM，给个读不到值的桩。
        document: { documentElement: {}, body: {} },
        getComputedStyle: () => ({ getPropertyValue: () => '' }),
    });
    applyMonacoTheme(CONFIG, {}, true);
    theme.tokenTheme = TokenTheme.createFromRawTokenTheme([{ token: '', foreground: '000000' }, ...defined.rules], []);
    installSemanticRenderMatch({ _standaloneThemeService: { getColorTheme: () => theme } } as any);
});

describe('installSemanticRenderMatch（Monaco 渲染语义 token 的补丁）', () => {
    it('自定义类型 selfKeyword：颜色来自父类型 keyword，可变时加下划线', () => {
        const s = styleOf('selfKeyword.mutable.reference')!;
        expect(hex(s.foreground)).toBe('#0000ff');
        expect(s.underline).toBe(true);
        // 没有规则定义粗体：返回 undefined，粗斜体由底层 TextMate 着色决定
        expect(s.bold).toBeUndefined();
    });

    it('*.declaration 的粗体生效，并且让 *.mutable 的下划线不再出现', () => {
        const s = styleOf('selfKeyword.declaration.mutable.reference')!;
        expect(hex(s.foreground)).toBe('#0000ff');
        expect(s.bold).toBe(true);
        expect(s.underline).toBe(false);
    });

    it('不可变的自定义类型也有父类型的颜色，但没有下划线', () => {
        const s = styleOf('selfKeyword.reference')!;
        expect(hex(s.foreground)).toBe('#0000ff');
        expect(s.underline).toBeFalsy();
    });

    it('已知类型沿用原来的规则，可变时叠加下划线', () => {
        const s = styleOf('variable.mutable')!;
        expect(hex(s.foreground)).toBe('#000080');
        expect(s.underline).toBe(true);
    });

    it('已知类型的声明处：加粗、没有下划线', () => {
        const s = styleOf('variable.declaration.mutable')!;
        expect(s.bold).toBe(true);
        expect(s.underline).toBe(false);
    });

    it('完全没有规则的类型返回 undefined，让底层 TextMate 着色透出', () => {
        expect(styleOf('label')).toBeUndefined();
    });

    it('不匹配的语言不受带语言的规则影响', () => {
        expect(styleOf('selfKeyword.mutable', 'cpp')!.underline).toBe(true);
    });
});

describe('getEffectiveTokenStyle（取色面板的初值）', () => {
    it('已知类型带下划线时 fontStyle 里有 underline', () => {
        expect(getEffectiveTokenStyle('variable.mutable', true, true, 'rust').fontStyle).toBe('underline');
        expect(getEffectiveTokenStyle('variable.declaration.mutable', true, true, 'rust').fontStyle).toBe('bold');
    });

    it('自定义类型按选择器解析，与渲染一致', () => {
        const s = getEffectiveTokenStyle('selfKeyword.mutable.reference', true, true, 'rust');
        expect(s).toMatchObject({ found: true, foreground: '0000ff', fontStyle: 'underline' });
        expect(getEffectiveTokenStyle('selfKeyword.declaration.mutable.reference', true, true, 'rust').fontStyle).toBe('bold');
    });

    it('没有任何规则时 found 为 false', () => {
        expect(getEffectiveTokenStyle('label', true, true, 'rust')).toEqual({ found: false });
    });
});
