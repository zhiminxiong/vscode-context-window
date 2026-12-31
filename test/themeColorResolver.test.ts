import { beforeEach, describe, expect, it } from 'vitest';
import { resolveSemanticRules, resolveSemanticSelectorStyles } from '../src/themeColorResolver';
import { resolveSelectorStyle } from '../media/semanticSelector.js';
import { setSetting, setupVscode, type FakeExtension } from './support/vscode';
import { THEME_LABEL, makeRustAnalyzerExtension, makeThemeExtension, makeTypeExtension } from './support/fixtures';

const CUSTOMIZATIONS = 'editor.semanticTokenColorCustomizations';

// 用户在 settings.json 里的配置，与真实场景一致：*.declaration 加粗。
const USER_RULES = {
    [`[${THEME_LABEL}]`]: { rules: { '*.declaration': { fontStyle: 'bold' } } },
};

let themeExt: FakeExtension;
let exts: FakeExtension[];

function setup(settings: Record<string, unknown> = {}, extra: FakeExtension[] = []) {
    exts = [themeExt, makeRustAnalyzerExtension(), ...extra];
    setupVscode({ extensions: exts, settings: { 'workbench.colorTheme': THEME_LABEL, ...settings } });
}

beforeEach(() => {
    themeExt = makeThemeExtension();
    setup();
});

describe('默认样式（按语言）', () => {
    it('Rust：*.mutable 解析为下划线，keyword 取主题的 keyword 色', () => {
        const styles = resolveSemanticSelectorStyles('rust')!;
        expect(styles.defaults).toContainEqual(expect.objectContaining({ type: '*', modifiers: ['mutable'], underline: true }));
        expect(styles.defaults.find(r => r.type === 'keyword' && !r.modifiers.length)?.foreground).toBe('0000ff');
    });

    it('其它语言、没有语言时都不带 Rust 扩展的 *.mutable', () => {
        for (const lang of ['cpp', undefined]) {
            const styles = resolveSemanticSelectorStyles(lang)!;
            expect(styles.defaults.some(r => r.type === '*')).toBe(false);
        }
    });

    it('候选 scope 一起取主题里匹配最长的，而不是第一个有样式的', () => {
        // function 的候选是 entity.name.function 与 support.function：前者只命中主题的 entity（长度 1），
        // 后者命中 support.function（长度 2），后者更具体。
        const styles = resolveSemanticSelectorStyles('rust')!;
        expect(styles.defaults.find(r => r.type === 'function' && !r.modifiers.length)?.foreground).toBe('0000aa');
    });

    it('与 resolveSemanticRules 对同一类型取到同一个颜色', () => {
        const selector = resolveSemanticSelectorStyles('rust')!;
        const rules = resolveSemanticRules('rust')!;
        const compared: string[] = [];
        for (const r of rules) {
            if (r.token.includes('.') || !r.foreground) { continue; }
            const s = selector.defaults.find(d => d.type === r.token && !d.modifiers.length);
            if (!s) { continue; }
            expect(s.foreground, r.token).toBe(r.foreground);
            compared.push(r.token);
        }
        expect(compared).toEqual(expect.arrayContaining(['keyword', 'variable', 'function']));
    });

    it('找不到当前主题时返回 undefined，不抛异常', () => {
        setupVscode({ extensions: [makeRustAnalyzerExtension()], settings: { 'workbench.colorTheme': 'Missing' } });
        expect(resolveSemanticSelectorStyles('rust')).toBeUndefined();
    });
});

describe('显式规则', () => {
    it('用户的 fontStyle: "bold" 记成四个样式位全定义', () => {
        setup({ [CUSTOMIZATIONS]: USER_RULES });
        const styles = resolveSemanticSelectorStyles('rust')!;
        expect(styles.explicit).toContainEqual({
            type: '*', modifiers: ['declaration'], bold: true, italic: false, underline: false, strikethrough: false,
        });
    });

    it('*.mutable:rust 记下语言', () => {
        setup({ [CUSTOMIZATIONS]: { [`[${THEME_LABEL}]`]: { rules: { '*.mutable:rust': { underline: false } } } } });
        const styles = resolveSemanticSelectorStyles('rust')!;
        expect(styles.explicit).toContainEqual({ type: '*', modifiers: ['mutable'], language: 'rust', underline: false });
    });
});

describe('superType', () => {
    it('含 VSCode 内置的 member → method 与扩展声明的类型', () => {
        const { superTypes } = resolveSemanticSelectorStyles('rust')!;
        expect(superTypes).toMatchObject({ member: 'method', selfKeyword: 'keyword', arithmetic: 'operator' });
    });

    it('类型注册表是全局的：同名类型后注册的覆盖先注册的', () => {
        setup({}, [makeTypeExtension('foo', 'class'), makeTypeExtension('foo', 'interface')]);
        expect(resolveSemanticSelectorStyles('rust')!.superTypes.foo).toBe('interface');
    });

    it('后注册者没写 superType 时清掉先前的', () => {
        setup({}, [makeTypeExtension('foo', 'class'), makeTypeExtension('foo')]);
        expect(resolveSemanticSelectorStyles('rust')!.superTypes).not.toHaveProperty('foo');
    });
});

describe('缓存', () => {
    it('同样的主题、设置、扩展、语言返回同一份结果', () => {
        expect(resolveSemanticSelectorStyles('rust')).toBe(resolveSemanticSelectorStyles('rust'));
    });

    it('不同语言各自缓存', () => {
        const rust = resolveSemanticSelectorStyles('rust');
        const cpp = resolveSemanticSelectorStyles('cpp');
        expect(rust).not.toBe(cpp);
        expect(resolveSemanticSelectorStyles('rust')).toBe(rust);
        expect(resolveSemanticSelectorStyles('cpp')).toBe(cpp);
    });

    it('semanticTokenColorCustomizations 变了就重算', () => {
        const before = resolveSemanticSelectorStyles('rust')!;
        setSetting(CUSTOMIZATIONS, USER_RULES);
        const after = resolveSemanticSelectorStyles('rust')!;
        expect(after).not.toBe(before);
        expect(before.explicit).toHaveLength(0);
        expect(after.explicit).toHaveLength(1);
    });

    it('tokenColorCustomizations 变了就重算', () => {
        const before = resolveSemanticSelectorStyles('rust')!;
        setSetting('editor.tokenColorCustomizations', {
            [`[${THEME_LABEL}]`]: { textMateRules: [{ scope: 'keyword', settings: { foreground: '#ff0000' } }] },
        });
        const after = resolveSemanticSelectorStyles('rust')!;
        expect(after).not.toBe(before);
        expect(after.defaults.find(r => r.type === 'keyword' && !r.modifiers.length)?.foreground).toBe('ff0000');
    });

    it('主题换了就重算', () => {
        const before = resolveSemanticSelectorStyles('rust');
        setSetting('workbench.colorTheme', 'Missing');
        expect(resolveSemanticSelectorStyles('rust')).toBeUndefined();
        setSetting('workbench.colorTheme', THEME_LABEL);
        expect(resolveSemanticSelectorStyles('rust')).toEqual(before);
    });

    it('装了新扩展就重算', () => {
        const before = resolveSemanticSelectorStyles('rust')!;
        exts.push(makeTypeExtension('foo', 'class'));
        const after = resolveSemanticSelectorStyles('rust')!;
        expect(after).not.toBe(before);
        expect(after.superTypes.foo).toBe('class');
    });
});

describe('与 SemanticRule 的配合', () => {
    it('只定义下划线的选择器不会给各类型生成修饰符组合，避免盖掉 *.declaration 的加粗', () => {
        setup({ [CUSTOMIZATIONS]: { [`[${THEME_LABEL}]`]: { rules: { ...USER_RULES[`[${THEME_LABEL}]`].rules, '*.mutable': { underline: false } } } } });
        const tokens = resolveSemanticRules('rust')!.map(r => r.token);
        expect(tokens).toContain('variable.declaration');
        expect(tokens.some(t => t.split('.').includes('mutable'))).toBe(false);
    });

    it('选择器还定义了颜色时照常生成组合', () => {
        setup({ [CUSTOMIZATIONS]: { [`[${THEME_LABEL}]`]: { rules: { '*.mutable': { foreground: '#ff0000' } } } } });
        const tokens = resolveSemanticRules('rust')!.map(r => r.token);
        expect(tokens).toContain('variable.mutable');
    });
});

describe('端到端：下发的数据经前端匹配后的样式（Rust）', () => {
    const styleOf = (styles: ReturnType<typeof resolveSemanticSelectorStyles>, token: string, language = 'rust') => {
        const [type, ...modifiers] = token.split('.');
        return resolveSelectorStyle(styles, type, modifiers, language);
    };

    it('可变的 self：蓝色加下划线', () => {
        const styles = resolveSemanticSelectorStyles('rust');
        expect(styleOf(styles, 'selfKeyword.mutable.reference')).toMatchObject({ foreground: '0000ff', underline: true });
    });

    it('&mut self 参数处：*.declaration 加粗，没有下划线', () => {
        setup({ [CUSTOMIZATIONS]: USER_RULES });
        const style = styleOf(resolveSemanticSelectorStyles('rust'), 'selfKeyword.declaration.mutable.reference');
        expect(style).toMatchObject({ foreground: '0000ff', bold: true, underline: false });
    });

    it('+= 这类 operator 子类型也带下划线', () => {
        const styles = resolveSemanticSelectorStyles('rust');
        expect(styleOf(styles, 'arithmetic.mutable')?.underline).toBe(true);
        expect(styleOf(styles, 'arithmetic')?.underline).toBeUndefined();
    });

    it('*.mutable:rust 设为 false 后下划线消失，其它样式不受影响', () => {
        setup({ [CUSTOMIZATIONS]: { [`[${THEME_LABEL}]`]: { rules: { '*.mutable:rust': { underline: false } } } } });
        const style = styleOf(resolveSemanticSelectorStyles('rust'), 'selfKeyword.mutable.reference');
        expect(style).toMatchObject({ foreground: '0000ff', underline: false });
    });
});
