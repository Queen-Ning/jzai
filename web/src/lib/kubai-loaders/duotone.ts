'use client';

// 经 next.config 的 resolveAlias 替换 kubai-icons/duotone/dynamic（见 runtime.ts）
import { makeLoadIcon } from './runtime';

export const loadIcon = makeLoadIcon('duotone');
