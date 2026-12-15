import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { initDatabase } from './db/init-database';
import { AppBootstrapService } from './app-bootstrap.service';

// 增加请求体大小限制以支持大量尺寸数据的过滤
import * as express from 'express';
import * as net from 'net';

/**
 * 启动前确认端口空闲。启动过程中激活应用时会为每个应用的数据库角色换一个新口令（口令只在本进程内存中）；
 * 已有主台在运行时，第二个进程若先换了口令、到 listen 才因端口占用退出，正在运行的主台中应用的连接就全部认证失败
 * （客户现场：用户 "app_esuite_role" Password 认证失败）。因此端口被占用时在动数据库之前退出。
 */
async function assertPortFree(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.once('listening', () => probe.close(() => resolve()));
    probe.listen(port);
  }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EADDRINUSE') throw err;
    console.error(`[bootstrap] 端口 ${port} 已被占用：可能已有一个见智主台在运行。为避免改掉它正在使用的应用数据库口令，本进程退出。`);
    process.exit(1);
  });
}

async function bootstrap() {
  await assertPortFree(Number(process.env.PORT ?? 1111));

  // Phase 1: DB migrations + seed data (sequential, before NestJS starts)
  await initDatabase();

  // Phase 2: NestJS application (all tables guaranteed to exist)
  const app = await NestFactory.create(AppModule);
  (global as any).nestApp = app;

  // Phase 2.5: Activate installed app packages (needs global.nestApp)
  await app.get(AppBootstrapService).bootstrap();

  // S2: CORS 白名单（生产环境必须配置 CORS_ORIGINS，否则拒绝跨域）
  const corsOrigins = process.env.CORS_ORIGINS;
  const isProduction = process.env.NODE_ENV === 'production';
  app.enableCors({
    origin: corsOrigins
      ? corsOrigins.split(',').map(s => s.trim()).filter(Boolean)
      : isProduction
        ? false
        : true,
    credentials: true,
  });

  // Wave 1: Security headers
  app.use(helmet({
    contentSecurityPolicy: false,       // SPA requires inline scripts
    crossOriginEmbedderPolicy: false,   // Allow embedding external resources
  }));

  // S8: 全局输入校验
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));

  // 增加请求体大小限制以支持大量尺寸数据（默认100kb -> 1mb）
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ limit: '1mb', extended: true }));

  await app.listen(process.env.PORT ?? 1111);
}
bootstrap();
