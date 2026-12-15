import * as path from 'path';
import { userAppDir } from './user-app-dir';

describe('userAppDir（企业套件 49 T-F-01）', () => {
  const root = path.resolve('/tmp/ws');
  it('首方应用：{workspace}/{userId}/apps/{shortName}', () => {
    expect(userAppDir(root, 'io.jzai.esuite', 'jz-esuite', 'mq98yn6rxros')).toBe(path.join(root, 'mq98yn6rxros', 'apps', 'jz-esuite'));
    expect(userAppDir(root, 'io.jzai.esuite', 'jz-esuite', 'eb72b636-4755-49f1-b56a-841a4f6fe8e7')).toBe(path.join(root, 'eb72b636-4755-49f1-b56a-841a4f6fe8e7', 'apps', 'jz-esuite'));
  });
  it('非首方应用拒绝', () => {
    expect(() => userAppDir(root, 'com.example.app', 'example', 'u1')).toThrow(/first-party/);
  });
  it('不合规的用户编号与应用短名拒绝（防穿越）', () => {
    for (const bad of ['..', '../x', 'a/b', 'a\\b', '', '.', 'a b', 'x'.repeat(101)]) {
      expect(() => userAppDir(root, 'io.jzai.esuite', 'jz-esuite', bad)).toThrow(/Invalid userId/);
    }
    expect(() => userAppDir(root, 'io.jzai.esuite', '../etc', 'u1')).toThrow(/Invalid app short name/);
    expect(() => userAppDir(root, 'io.jzai.esuite', 'jz-esuite', undefined as unknown as string)).toThrow(/Invalid userId/);
  });
});
