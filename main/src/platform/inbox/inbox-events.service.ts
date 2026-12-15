import { Injectable } from '@nestjs/common';

export interface InboxCounts {
  /** 未终结的待办数 */
  openTasks: number;
  /** 其中紧急的 */
  urgentTasks: number;
  /** 未读且未过期的消息数 */
  unreadMessages: number;
}

/** inbox:changed 的载荷：只含计数与 id，不含标题与正文（MC07） */
export interface InboxChangedPayload {
  counts: InboxCounts;
  taskIds?: string[];
  messageIds?: string[];
}

/**
 * 向用户房间 `user:{userId}` 推送 inbox:changed（ChatGateway 在连接时让 socket 加入该房间）。
 * 经 global.nestApp 惰性取得 ChatGateway，避免 AgentModule 与本模块互相依赖；推送失败不影响写入。
 */
@Injectable()
export class InboxEventsService {
  changed(userId: string, payload: InboxChangedPayload): void {
    try {
      const app = (global as any).nestApp;
      if (!app) return;
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { ChatGateway } = require('../../agent/core/agent.gateway');
      const gateway = app.get(ChatGateway, { strict: false });
      gateway?.server?.to(`user:${userId}`).emit('inbox:changed', payload);
    } catch {
      // best effort：前端下次打开铃铛时仍会拉到最新数据
    }
  }
}
