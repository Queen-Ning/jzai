#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
给 OpenClaw 网关加"渠道配置只重启渠道"的规则补丁。

背景：网关的配置热重载是白名单机制。渠道插件没声明 reload.configPrefixes 时，
任何 channels.* 变更都会落到"整网关重启"（约 15 秒，聊天中断）。
钉钉/飞书插件都没声明，这里在网关的基础规则里补上静态规则，
让这两个渠道改配置时只 stopChannel + startChannel（2~3 秒）。

用法：
    python scripts/patch-channel-hot-reload.py            # 打补丁（幂等）
    python scripts/patch-channel-hot-reload.py --restore  # 从 .bak 还原

注意：网关整包升级会覆盖该文件，升级后需要重新执行。
"""

import glob
import io
import os
import shutil
import sys

OPENCLAW = os.environ.get(
    'OPENCLAW_DIR',
    r'C:/Users/81414/AppData/Local/Programs/jzai-coworker/resources/openclaw',
)
MARK = '本地补丁：渠道配置变更只重启对应渠道'

CHANNELS = [
    ('dingtalk-connector', 'channels.dingtalk-connector'),
    ('feishu', 'channels.feishu'),
]


def find_plan_file():
    hits = glob.glob(os.path.join(OPENCLAW, 'dist', 'config-reload-plan-*.js'))
    hits = [p for p in hits if not p.endswith('.bak')]
    if not hits:
        raise SystemExit('没找到 config-reload-plan-*.js，检查 OPENCLAW_DIR: ' + OPENCLAW)
    return hits[0]


def restore():
    path = find_plan_file()
    bak = path + '.bak-hot-reload'
    if not os.path.exists(bak):
        raise SystemExit('没有备份可还原: ' + bak)
    shutil.copy2(bak, path)
    print('已还原:', path)


def patch():
    path = find_plan_file()
    s = io.open(path, encoding='utf-8').read()
    if MARK in s:
        print('已经是补丁状态，跳过:', path)
        return

    anchor = """\t{
\t\tprefix: "discovery",
\t\tkind: "restart"
\t}
];"""
    if anchor not in s:
        raise SystemExit('没找到 BASE_RELOAD_RULES 结尾锚点，网关版本可能变了，需要人工确认')

    rules = ',\n'.join(
        '\t{\n\t\tprefix: "%s",\n\t\tkind: "hot",\n\t\tactions: ["restart-channel:%s"]\n\t}' % (prefix, cid)
        for cid, prefix in CHANNELS
    )
    replacement = """\t{
\t\tprefix: "discovery",
\t\tkind: "restart"
\t},
\t// %s
%s
];""" % (MARK, rules)

    bak = path + '.bak-hot-reload'
    shutil.copy2(path, bak)
    io.open(path, 'w', encoding='utf-8').write(s.replace(anchor, replacement, 1))
    print('补丁已写入:', path)
    print('备份:', bak)
    print('改完要完整退出客户端再打开（SIGUSR1 软重启不会重新加载模块）')


if __name__ == '__main__':
    if '--restore' in sys.argv:
        restore()
    else:
        patch()
