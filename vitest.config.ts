/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Session worktrees live under .claude/ inside the repository. Discovery
    // walks the filesystem, not git, so without this another session's
    // checkout runs its tests against the same shared database.
    exclude: [...configDefaults.exclude, '.claude/**'],
    // Tests share one remote database. Running files in parallel causes
    // deadlocks on the same rows, so force sequential execution.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
