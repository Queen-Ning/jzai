#!/usr/bin/env python
"""样式发布：把 shell.css 复制成带版本号的文件并改页面引用。

Electron 里 `styles/shell.css?v=xxx` 的 query 参数在部分机器上绕不过缓存，
表现为改了样式、重开客户端还是旧的样子。用文件名区分版本可以强制重新加载。

用法：
    python scripts/css-bump.py 20261203a

之后把 renderer/styles/shell.<ver>.css 和两个 html 一起部署。
"""
import io
import os
import re
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main():
    if len(sys.argv) < 2:
        print('用法: python scripts/css-bump.py <版本号，如 20261203a>')
        return 1
    ver = sys.argv[1].strip()
    if not re.fullmatch(r'[0-9A-Za-z._-]+', ver):
        print('版本号只能包含字母数字和 . _ -')
        return 1

    styles = os.path.join(ROOT, 'renderer', 'styles')
    src = os.path.join(styles, 'shell.css')
    if not os.path.exists(src):
        print('找不到 renderer/styles/shell.css')
        return 1

    target = 'shell.%s.css' % ver
    shutil.copyfile(src, os.path.join(styles, target))

    pages = ['index.html', 'settings.html']
    for name in pages:
        p = os.path.join(ROOT, 'renderer', name)
        s = io.open(p, encoding='utf-8').read()
        s2 = re.sub(r'styles/shell(?:\.[0-9A-Za-z._-]+)?\.css(\?v=[0-9A-Za-z]+)?',
                    'styles/' + target, s)
        io.open(p, 'w', encoding='utf-8', newline='\n').write(s2)
        print('%-14s -> styles/%s' % (name, target))

    # 清掉其它带版本号的旧副本，只留最新的这一份
    for f in os.listdir(styles):
        if re.fullmatch(r'shell\.[0-9A-Za-z._-]+\.css', f) and f != target:
            os.remove(os.path.join(styles, f))
            print('删除旧副本', f)

    print('\n部署：')
    print('  cp renderer/styles/%s <app>/renderer/styles/' % target)
    print('  cp renderer/index.html renderer/settings.html <app>/renderer/')
    return 0


if __name__ == '__main__':
    sys.exit(main())
