import { describe, expect, it, vi } from 'vitest';
import { verifyInsertedText } from '../text-integrity';
import { BUILTIN_BRIDGE_SKILLS, executeBridgeShortcut } from '../shortcut-runner';
import { BridgeHub } from '../../../packages/mcp/src/bridge-hub';

describe('text-integrity verification', () => {
  it('passes strict equality after CRLF/NBSP/ZWSP normalization', () => {
    const expected = 'Hello world\nSecond line\nThird line';
    const actual = '  Hello\u00a0world\r\nSecond\u200b line\rThird line  ';
    const res = verifyInsertedText(expected, actual);
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('strict');
    expect(res.firstDiffIndex).toBe(-1);
    expect(res.expectedHash).toBe(res.actualHash);
  });

  it('passes ProseMirror newline-collapsed equivalence', () => {
    const res = verifyInsertedText('Paragraph A\n\nParagraph B', 'Paragraph A\nParagraph B');
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('collapsed_newlines');
    expect(res.firstDiffIndex).toBe(-1);
  });

  it('rejects a same-length transposed slice (old len >= 95% bug)', () => {
    const slice = 'privacy_mode=strict';
    const expected = `Prefix line one. ${slice} Middle paragraph stays here. Tail end.`;
    const scrambled = `Prefix line one. Middle paragraph stays here. Tail end. ${slice}`;
    expect(scrambled.length).toBe(expected.length);
    expect(scrambled.trim().length).toBe(expected.trim().length);
    const res = verifyInsertedText(expected, scrambled);
    expect(res.ok).toBe(false);
    expect(res.mode).toBe('mismatch');
    expect(res.firstDiffIndex).toBe(expected.indexOf(slice));
    expect(res.expectedHash).not.toBe(res.actualHash);
  });
});

describe('executeBridgeShortcut integrity gate', () => {
  it('fails closed without waiting or submitting on payload_integrity_mismatch', async () => {
    const mismatch = verifyInsertedText('alpha privacy_mode beta', 'alpha beta privacy_mode');
    const calledFuncs: string[] = [];
    const executeScript = vi.fn(async (opts: { func?: { name?: string } }) => {
      const fnName = opts?.func?.name ?? 'unknown';
      calledFuncs.push(fnName);
      if (fnName === 'pageDomProbe') {
        return [
          {
            result: {
              url: 'https://gemini.google.com/app/t',
              textLen: 10,
              childCount: 1,
              hash: 'h',
              busyReasons: [],
              strongBusyReasons: [],
              ariaBusyReasons: [],
              ariaBusyCount: 0,
              sentinelCount: 0,
              textMatched: false,
              textGoneMatched: false,
            },
          },
        ];
      }
      return [
        {
          result: {
            ok: false,
            matched_via: 'css(textarea)',
            method: 'paste',
            verification: mismatch,
            error: `payload_integrity_mismatch: method=paste expectedHash=${mismatch.expectedHash} actualHash=${mismatch.actualHash} firstDiffIndex=${mismatch.firstDiffIndex}`,
          },
        },
      ];
    });
    vi.stubGlobal('chrome', { scripting: { executeScript } });

    const skill = BUILTIN_BRIDGE_SKILLS[0];
    const res = await executeBridgeShortcut(123, skill, { payload: 'alpha privacy_mode beta' });

    expect(res.ok).toBe(false);
    expect(res.method).toBe('paste');
    expect(res.verification?.mode).toBe('mismatch');
    expect(res.error).toContain('payload_integrity_mismatch');
    // Only pre-submit baseline probe and fill ran; post-fill wait-idle probe and extraction never fired
    expect(calledFuncs).toEqual(['pageDomProbe', 'pageFillByLocatorAndSubmit']);
    vi.unstubAllGlobals();
  });
});

describe('BridgeHub pendingRelay timeout notification', () => {
  it('emits an explicit error frame to open relay WS before deleting pending entry', async () => {
    vi.useFakeTimers();
    try {
      const hub = new BridgeHub({
        port: 0,
        host: '127.0.0.1',
        authToken: 'test-token',
        connectGraceMs: 100,
      });

      const sent: Array<Record<string, unknown>> = [];
      const mockRelayWs = {
        readyState: 1, // WebSocket.OPEN
        send: vi.fn((data: string) => sent.push(JSON.parse(data) as Record<string, unknown>)),
        on: vi.fn((event: string, cb: (raw: Buffer) => void) => {
          if (event === 'message') {
            cb(
              Buffer.from(
                JSON.stringify({
                  __relay: true,
                  correlation_id: 'relay-req-42',
                  expect_terminal: 'tool_result',
                  timeout_ms: 10_000,
                  payload: { type: 'get_status', request_id: 'relay-req-42' },
                }),
              ),
            );
          }
        }),
      };

      const mockExtWs = {
        readyState: 1,
        send: vi.fn(),
      };

      const hubAny = hub as unknown as {
        mode: string;
        extensionWs: unknown;
        extensionAuthed: boolean;
        pendingRelay: Map<string, unknown>;
        handleRelayClient: (ws: unknown) => void;
      };
      hubAny.mode = 'leader';
      hubAny.extensionWs = mockExtWs;
      hubAny.extensionAuthed = true;

      hubAny.handleRelayClient(mockRelayWs);
      expect(hubAny.pendingRelay.has('relay-req-42')).toBe(true);

      vi.advanceTimersByTime(10_000);

      expect(hubAny.pendingRelay.has('relay-req-42')).toBe(false);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        type: 'error',
        ok: false,
        correlation_id: 'relay-req-42',
        request_id: 'relay-req-42',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
