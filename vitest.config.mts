import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
    resolve: {
        // 扩展端代码 import 'vscode'，测试里换成可配置的桩。
        alias: [{ find: /^vscode$/, replacement: fileURLToPath(new URL('./test/support/vscode.ts', import.meta.url)) }],
    },
    test: {
        include: ['test/**/*.test.ts'],
        environment: 'node',
    },
});
