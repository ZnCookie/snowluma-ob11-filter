import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { ReverseWsProxyServer } from '../src/proxy.js';
import { Logger } from '../src/logger.js';
import { AppConfig } from '../src/config.js';

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) return resolve();
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
}

function waitForMessage(ws: WebSocket, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS message')), timeoutMs);
    ws.once('message', (data) => {
      clearTimeout(timer);
      resolve(data.toString('utf-8'));
    });
  });
}

describe('ReverseWsProxyServer integration', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('filters upstream events, passes API responses, forwards downstream actions, and routes by X-Self-ID', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snowluma-filter-test-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const filterPath = path.join(tmpDir, 'bot1.json');
    fs.writeFileSync(
      filterPath,
      JSON.stringify({
        '.or': [
          { post_type: 'meta_event' },
          {
            post_type: 'message',
            raw_message: { '.regex': '^/cmd' },
          },
        ],
      })
    );

    // Start mock remote OneBot 11 server
    const receivedByUpstream: Array<{ headers: Record<string, unknown>; messages: string[] }> = [];
    const upstreamSockets: WebSocket[] = [];
    const upstreamWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanups.push(() => new Promise<void>((res) => upstreamWss.close(() => res())));

    await new Promise<void>((res) => upstreamWss.once('listening', () => res()));
    const upstreamAddr = upstreamWss.address();
    assert.ok(typeof upstreamAddr === 'object' && upstreamAddr);

    upstreamWss.on('connection', (ws, req) => {
      const record = { headers: { ...req.headers }, messages: [] as string[] };
      receivedByUpstream.push(record);
      upstreamSockets.push(ws);
      ws.on('message', (data) => {
        record.messages.push(data.toString('utf-8'));
      });
    });

    const config: AppConfig = {
      listen: { host: '127.0.0.1', port: 0 },
      logLevel: 'error',
      routes: [
        {
          name: 'bot-1',
          path: '/onebot/v11',
          selfId: '10001',
          upstream: `ws://127.0.0.1:${upstreamAddr.port}/ws`,
          accessToken: 'secret-token',
          filterFile: filterPath,
          passThroughMetaEvent: false,
        },
      ],
    };

    const proxy = new ReverseWsProxyServer(config, new Logger('error'));
    const bound = await proxy.start();
    cleanups.push(() => proxy.stop());

    // Connect mock SnowLuma client
    const snowlumaWs = new WebSocket(`ws://127.0.0.1:${bound.port}/onebot/v11`, {
      headers: {
        'X-Self-ID': '10001',
        'X-Client-Role': 'Universal',
      },
    });
    cleanups.push(() => {
      snowlumaWs.close();
    });
    await waitForOpen(snowlumaWs);

    // Send 4 upstream frames:
    // 1. meta_event (should pass)
    // 2. message not matching regex (should be dropped)
    // 3. message matching regex (should pass)
    // 4. API response without post_type (should ALWAYS pass)
    snowlumaWs.send(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'lifecycle' }));
    snowlumaWs.send(
      JSON.stringify({ post_type: 'message', message_type: 'group', raw_message: 'normal chat' })
    );
    snowlumaWs.send(
      JSON.stringify({ post_type: 'message', message_type: 'group', raw_message: '/cmd ping' })
    );
    snowlumaWs.send(
      JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 99 }, echo: 'req-1' })
    );

    // Wait briefly for frames to flush to upstream
    await new Promise((res) => setTimeout(res, 150));

    assert.equal(receivedByUpstream.length, 1);
    assert.equal(receivedByUpstream[0].headers['x-self-id'], '10001');
    assert.equal(receivedByUpstream[0].headers['authorization'], 'Bearer secret-token');
    assert.equal(receivedByUpstream[0].messages.length, 3);

    const parsedUpstream = receivedByUpstream[0].messages.map((m) => JSON.parse(m));
    assert.equal(parsedUpstream[0].post_type, 'meta_event');
    assert.equal(parsedUpstream[1].raw_message, '/cmd ping');
    assert.equal(parsedUpstream[2].echo, 'req-1');

    // Downstream API call from remote server -> SnowLuma
    const downstreamPromise = waitForMessage(snowlumaWs);
    upstreamSockets[0].send(
      JSON.stringify({ action: 'send_group_msg', params: { group_id: 1, message: 'hi' }, echo: '2' })
    );
    const receivedBySnowluma = JSON.parse(await downstreamPromise);
    assert.equal(receivedBySnowluma.action, 'send_group_msg');
  });
});
