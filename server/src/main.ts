import { config } from './config.ts';
import { buildApp } from './app.ts';

async function main(): Promise<void> {
  const { app, ctx } = await buildApp();

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info(`${signal} 收到，正在关闭…`);
    const force = setTimeout(() => {
      app.log.error('关闭超时，强制退出');
      process.exit(1);
    }, 3000);
    force.unref();
    try {
      await app.close();
    } catch (err) {
      app.log.error({ err }, '关闭时出错');
    }
    clearTimeout(force);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (err) => app.log.error({ err }, 'unhandledRejection'));
  process.on('uncaughtException', (err) => app.log.error({ err }, 'uncaughtException'));

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      app.log.error(`端口 ${config.port} 已被占用。换一个端口：PORT=8788 npm start`);
    } else {
      app.log.error({ err }, '启动失败');
    }
    process.exit(1);
  }

  // 订阅者数量变化时唤醒引擎（避免无订阅时也持续广播）
  void ctx;
}

void main();
