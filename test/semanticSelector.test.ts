import { describe, expect, it } from 'vitest';
import { resolveSelectorStyle, selectorColorRules, type SelectorRule } from '../media/semanticSelector.js';

const rule = (selector: string, style: Partial<SelectorRule>, language?: string): SelectorRule => {
    const [type, ...modifiers] = selector.split('.');
    return { type, modifiers, ...(language ? { language } : {}), ...style };
};

const superTypes = { selfKeyword: 'keyword', arithmetic: 'operator' };

describe('resolveSelectorStyle', () => {
    it('没有规则时返回 undefined', () => {
        expect(resolveSelectorStyle(undefined, 'variable', [])).toBeUndefined();
        expect(resolveSelectorStyle({ explicit: [], defaults: [] }, 'variable', [])).toBeUndefined();
    });

    it('自定义类型沿 superType 继承父类型的默认样式', () => {
        const styles = { defaults: [rule('keyword', { foreground: '0000ff' })], superTypes };
        expect(resolveSelectorStyle(styles, 'selfKeyword', ['reference'])).toEqual({ foreground: '0000ff' });
        expect(resolveSelectorStyle(styles, 'variable', [])).toBeUndefined();
    });

    it('类型越具体分越高：selfKeyword 自己的规则胜过 keyword', () => {
        const styles = {
            defaults: [rule('selfKeyword', { foreground: 'aa0000' }), rule('keyword', { foreground: '0000ff' })],
            superTypes,
        };
        expect(resolveSelectorStyle(styles, 'selfKeyword', [])?.foreground).toBe('aa0000');
    });

    it('通配 *.修饰符 作用于任意类型，需要 token 带有该修饰符', () => {
        const styles = { defaults: [rule('*.mutable', { underline: true })], superTypes };
        expect(resolveSelectorStyle(styles, 'arithmetic', ['mutable'])?.underline).toBe(true);
        expect(resolveSelectorStyle(styles, 'arithmetic', [])).toBeUndefined();
    });

    it('修饰符越多分越高，且与书写顺序无关', () => {
        const styles = {
            defaults: [
                rule('variable.mutable', { foreground: '111111' }),
                rule('variable.mutable.reference', { foreground: '222222' }),
            ],
        };
        expect(resolveSelectorStyle(styles, 'variable', ['reference', 'mutable'])?.foreground).toBe('222222');
        expect(resolveSelectorStyle(styles, 'variable', ['mutable'])?.foreground).toBe('111111');
    });

    it('同分时后出现的规则覆盖先出现的', () => {
        const styles = { defaults: [rule('*.static', { bold: true }), rule('*.mutable', { bold: false })] };
        expect(resolveSelectorStyle(styles, 'variable', ['static', 'mutable'])?.bold).toBe(false);
    });

    it('显式规则定义过的属性，默认值不能再覆盖；没定义的属性仍由默认补上', () => {
        const styles = {
            defaults: [rule('selfKeyword.mutable', { foreground: '0000ff', underline: true })],
            explicit: [rule('*.mutable', { bold: true })],
            superTypes,
        };
        expect(resolveSelectorStyle(styles, 'selfKeyword', ['mutable'])).toEqual({
            foreground: '0000ff',
            underline: true,
            bold: true,
        });
    });

    it('用户的 fontStyle: "bold" 把下划线定义为 false，默认的 *.mutable 下划线因此不生效', () => {
        // 这是 `let mut x` 声明处、`&mut self` 参数没有下划线的原因（*.declaration 配了 bold）。
        const styles = {
            defaults: [rule('*.mutable', { underline: true })],
            explicit: [rule('*.declaration', { bold: true, italic: false, underline: false, strikethrough: false })],
        };
        expect(resolveSelectorStyle(styles, 'variable', ['declaration', 'mutable'])).toMatchObject({
            bold: true,
            underline: false,
        });
        expect(resolveSelectorStyle(styles, 'variable', ['mutable'])?.underline).toBe(true);
    });

    it('带语言的规则只在该语言生效，且比不带语言的同级规则分高', () => {
        const styles = {
            defaults: [rule('*.mutable', { underline: true })],
            explicit: [rule('*.mutable', { underline: false }, 'rust')],
        };
        expect(resolveSelectorStyle(styles, 'variable', ['mutable'], 'rust')?.underline).toBe(false);
        expect(resolveSelectorStyle(styles, 'variable', ['mutable'], 'cpp')?.underline).toBe(true);
        expect(resolveSelectorStyle(styles, 'variable', ['mutable'])?.underline).toBe(true);
    });

    it('superType 成环时不会死循环', () => {
        const styles = { defaults: [rule('b', { bold: true })], superTypes: { a: 'b', b: 'a' } };
        expect(resolveSelectorStyle(styles, 'a', [])).toEqual({ bold: true });
        expect(resolveSelectorStyle(styles, 'c', [])).toBeUndefined();
    });
});

describe('selectorColorRules', () => {
    it('把用到的颜色去重后登记成主题规则', () => {
        const styles = {
            defaults: [rule('keyword', { foreground: '0000ff' }), rule('*.mutable', { underline: true })],
            explicit: [rule('variable', { foreground: '0000ff' }), rule('method', { foreground: 'a00000' })],
        };
        expect(selectorColorRules(styles).map(r => r.foreground)).toEqual(['0000ff', 'a00000']);
        expect(selectorColorRules(undefined)).toEqual([]);
    });
});
