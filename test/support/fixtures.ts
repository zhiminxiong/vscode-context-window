// 测试夹具：一个浅色主题扩展 + 与 rust-analyzer 清单同结构的语言扩展。
// 清单内容取自已安装的 rust-analyzer 0.3.x 的 package.json（只留与语义着色相关的部分）。

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FakeExtension } from './vscode';

export const THEME_LABEL = 'Test Light';

export const THEME_JSON = {
    tokenColors: [
        { scope: 'keyword', settings: { foreground: '#0000ff' } },
        { scope: 'variable', settings: { foreground: '#000080' } },
        { scope: 'entity', settings: { foreground: '#00aa00' } },
        { scope: 'support.function', settings: { foreground: '#0000aa' } },
        { scope: 'markup.underline', settings: { fontStyle: 'underline' } },
    ],
};

export function makeThemeExtension(themeJson: object = THEME_JSON): FakeExtension {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-theme-'));
    fs.writeFileSync(path.join(dir, 'theme.json'), JSON.stringify(themeJson));
    return {
        extensionPath: dir,
        packageJSON: { contributes: { themes: [{ id: THEME_LABEL, label: THEME_LABEL, path: 'theme.json' }] } },
    };
}

export function makeRustAnalyzerExtension(): FakeExtension {
    return {
        extensionPath: '/fake/rust-analyzer',
        packageJSON: {
            contributes: {
                semanticTokenTypes: [
                    { id: 'selfKeyword', superType: 'keyword' },
                    { id: 'selfTypeKeyword', superType: 'keyword' },
                    { id: 'boolean', superType: 'keyword' },
                    { id: 'arithmetic', superType: 'operator' },
                    { id: 'lifetime' },
                ],
                semanticTokenScopes: [
                    {
                        language: 'rust',
                        scopes: {
                            keyword: ['keyword.other.rust'],
                            'keyword.controlFlow': ['keyword.control.rust'],
                            lifetime: ['storage.modifier.lifetime.rust'],
                            '*.mutable': ['markup.underline'],
                        },
                    },
                ],
            },
        },
    };
}

// 与某语言无关的扩展：声明一个类型的 superType，用来测同名类型后注册者覆盖。
export function makeTypeExtension(id: string, superType?: string): FakeExtension {
    return {
        extensionPath: `/fake/${id}-${superType ?? 'none'}`,
        packageJSON: { contributes: { semanticTokenTypes: [{ id, ...(superType ? { superType } : {}) }] } },
    };
}
