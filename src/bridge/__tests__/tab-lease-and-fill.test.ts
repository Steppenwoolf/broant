import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { BridgeToolSessionManager } from '../tool-sessions';
import { splitTextChunks } from '@src/browser-control/core/tools/text';
import { BridgeHub } from '../../../packages/mcp/src/bridge-hub';

describe('BroAnt Tab Lease & Reliable Fill', () => {
  it('preserves session -> tab binding after idle close and throws PINNED_TAB_CLOSED when tab is gone', async () => {
    const tabsGet = vi.fn(async (id: number) => ({ id, url: 'https://example.com' }));
    vi.stubGlobal('chrome', {
      tabs: {
        get: tabsGet,
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      storage: {
        local: { get: vi.fn(async () => ({})), set: vi.fn(async () => ({})) },
        session: { get: vi.fn(async () => ({})), set: vi.fn(async () => ({})) },
      },
    });

    let seq = 1;
    const mockController = {
      createSession: vi.fn(() => ({
        id: `s-${seq++}`,
        shareTab: vi.fn(),
        setCapabilities: vi.fn(),
      })),
      closeSession: vi.fn(async () => undefined),
    };

    const mgr = new BridgeToolSessionManager(60_000, async () => mockController as never, 7_200_000);
    const resolveTab = vi.fn(async () => 555);

    const first = await mgr.acquire(undefined, resolveTab);
    expect(first.tabId).toBe(555);
    expect(resolveTab).toHaveBeenCalledTimes(1);

    // Simulate idle TTL eviction (preserveBinding = true)
    await mgr.close(first.sessionId, true);
    expect(mgr.getBinding(first.sessionId)?.tabId).toBe(555);

    // Re-acquire with old sessionId must NOT call resolveTab (no activeTab hijack)
    const fallbackTab = vi.fn(async () => 999);
    const second = await mgr.acquire(first.sessionId, fallbackTab);
    expect(second.tabId).toBe(555);
    expect(fallbackTab).not.toHaveBeenCalled();

    // If user closes pinned tab 555, next acquire after eviction throws PINNED_TAB_CLOSED
    await mgr.close(second.sessionId, true);
    tabsGet.mockRejectedValueOnce(new Error('No tab with id: 555'));
    await expect(mgr.acquire(second.sessionId, fallbackTab)).rejects.toMatchObject({
      code: 'PINNED_TAB_CLOSED',
    });

    mgr.dispose();
  });

  it('splits large text into surrogate-safe chunks without breaking emoji pairs', () => {
    const prefix = 'a'.repeat(1999);
    const emoji = '🚀'; // 2 UTF-16 code units (surrogate pair)
    const suffix = 'b'.repeat(600);
    const text = prefix + emoji + suffix;

    const chunks = splitTextChunks(text, 2000);
    expect(chunks.length).toBe(2);
    expect(chunks[0].length).toBe(1999);
    expect(chunks[1].startsWith(emoji)).toBe(true);
    expect(chunks.join('')).toBe(text);
  });

  it('serves GET /health on Leader BridgeHub', async () => {
    const hub = new BridgeHub({
      port: 0,
      host: '127.0.0.1',
      authToken: 'test-token',
      connectGraceMs: 100,
    });
    await hub.start();
    const server = (hub as unknown as { httpServer: http.Server }).httpServer;
    const addr = server.address() as { port: number };

    const health = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${addr.port}/health`, res => {
          let raw = '';
          res.on('data', chunk => (raw += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) }));
        })
        .on('error', reject);
    });

    expect(health.status).toBe(200);
    expect(health.body).toEqual({
      ok: true,
      role: 'leader',
      extensionConnected: false,
      activeSessions: 0,
    });

    await hub.shutdown();
  });
});
