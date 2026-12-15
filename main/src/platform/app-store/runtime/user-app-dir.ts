/**
 * 用户的应用目录（企业套件 60 §2、49 T-F-01）：{workspace}/{userId}/apps/{shortName}。
 *
 * 应用按用户隔离地存放用户的文件（如企业套件的附件），与主台为用户保存的上传、导出（WorkspaceService.getUserDir）
 * 在同一个用户目录下，随主台对用户目录的管理（备份、迁移工作区、删除用户）一起处理。
 * - 只对首方应用（io.jzai.*）开放；
 * - 用户编号按 WorkspaceService 的规则校验（只含字母、数字、下划线与连字符），应用短名同样校验，防路径穿越；
 * - 纯函数，不建目录：进程内（AppContext）与独立进程的子进程（ChildAppContext，工作区根由握手给出）共用。
 */
import * as path from 'path';
import { isFirstPartyAppId } from '../first-party';

const SEGMENT = /^[A-Za-z0-9_-]{1,100}$/;

export function userAppDir(root: string, appId: string, shortName: string, userId: string): string {
  if (!isFirstPartyAppId(appId)) throw new Error(`User app dir is only available to first-party apps (app ${appId})`);
  if (typeof userId !== 'string' || !SEGMENT.test(userId)) throw new Error(`Invalid userId: ${JSON.stringify(userId)}`);
  if (typeof shortName !== 'string' || !SEGMENT.test(shortName)) throw new Error(`Invalid app short name: ${JSON.stringify(shortName)}`);
  const base = path.resolve(root);
  const dir = path.resolve(base, userId, 'apps', shortName);
  if (!dir.startsWith(base + path.sep)) throw new Error(`Path escapes workspace: ${userId}`);
  return dir;
}
