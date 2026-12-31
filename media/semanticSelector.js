//@ts-check

// 语义 token 的选择器匹配。不依赖 window / monaco，webview 与测试共用。
//
// 规则由扩展端 resolveSemanticSelectorStyles 下发：
//   explicit：主题与用户 semanticTokenColors 里的规则；
//   defaults：内置与扩展 semanticTokenScopes 的探测 scope，经主题 tokenColors 解析出的样式；
//   superTypes：token 类型的父类型（rust-analyzer 的 selfKeyword → keyword）。
//
// 对齐 VSCode ColorThemeData.getTokenStyle：
//   - 打分：语言 +10；类型 100 - 在继承链里的位置（'*' 为 0）；每个修饰符 +100；
//   - 颜色与各样式位各自独立取最高分，同分后者覆盖；
//   - 显式规则定义过的属性，默认值不能再覆盖，默认值只补没定义的属性。

export const STYLE_KEYS = ['foreground', 'bold', 'italic', 'underline', 'strikethrough'];

/**
 * @typedef {{ type: string, modifiers: string[], language?: string, foreground?: string,
 *   bold?: boolean, italic?: boolean, underline?: boolean, strikethrough?: boolean }} SelectorRule
 * @typedef {{ explicit?: SelectorRule[], defaults?: SelectorRule[], superTypes?: Record<string, string> }} SelectorStyles
 */

/**
 * 解析某语义 token 的样式。返回对象只含有定义的字段，全都没有时返回 undefined。
 * @param {SelectorStyles | undefined} styles
 * @param {string} type
 * @param {string[]} modifiers
 * @param {string} [language]
 */
export function resolveSelectorStyle(styles, type, modifiers, language) {
    if (!styles) { return undefined; }

    /** @type {string[]} */
    const hierarchy = [];
    for (let t = type; t && !hierarchy.includes(t); t = styles.superTypes?.[t]) { hierarchy.push(t); }

    /** @param {SelectorRule[] | undefined} rules */
    const pick = (rules) => {
        /** @type {Record<string, any>} */
        const style = {};
        /** @type {Record<string, number>} */
        const scores = {};
        for (const r of rules || []) {
            if (r.language && r.language !== language) { continue; }
            const level = r.type === '*' ? 100 : hierarchy.indexOf(r.type);
            if (level < 0 || !r.modifiers.every(m => modifiers.includes(m))) { continue; }
            const score = (100 - level) + r.modifiers.length * 100 + (r.language ? 10 : 0);
            for (const k of STYLE_KEYS) {
                const v = /** @type {any} */ (r)[k];
                if (v !== undefined && score >= (scores[k] ?? -1)) { scores[k] = score; style[k] = v; }
            }
        }
        return style;
    };
    const style = { ...pick(styles.defaults), ...pick(styles.explicit) };
    return Object.keys(style).length ? style : undefined;
}

// Monaco 的语义样式用颜色表索引表示颜色。把选择器规则用到的颜色逐个登记成主题规则，
// 渲染时再用同一个 token 查回索引（见 editorTheme.installSemanticRenderMatch）。
export const SELECTOR_COLOR_TOKEN = 'cw-semantic-color';

/** @param {SelectorStyles | undefined} styles */
export function selectorColorRules(styles) {
    const colors = new Set();
    for (const r of [...(styles?.explicit || []), ...(styles?.defaults || [])]) {
        if (r.foreground) { colors.add(r.foreground); }
    }
    return [...colors].map(c => ({ token: `${SELECTOR_COLOR_TOKEN}.${c}`, foreground: c }));
}
