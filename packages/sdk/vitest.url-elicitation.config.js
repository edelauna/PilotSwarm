import { defineConfig } from 'vitest/config';
import base from './vitest.config.js';

// File discovery belongs in include, not a shell glob evaluated before npm changes workspace.
export default defineConfig({
    ...base,
    test: {
        ...base.test,
        include: ['test/local/scripted-harness.test.js', 'test/local/url-elicitation-*.test.js'],
        maxWorkers: 2,
    },
});
