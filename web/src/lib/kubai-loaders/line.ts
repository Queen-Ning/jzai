'use client';

// 经 next.config 的 resolveAlias 替换 kubai-icons/line/dynamic（官方装载器会把全量图标拉进构建图，见 runtime.ts）
import { makeLoadIcon } from './runtime';

export const loadIcon = makeLoadIcon('line');
