import { describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_BRIDGE_SKILLS,
  MAX_ATTACHMENT_COUNT,
  executeBridgeShortcut,
  sanitizeAttachmentName,
  validateAttachments,
} from '../shortcut-runner';
import { BridgeDispatcher } from '../dispatcher';
import type { BridgeClient } from '../client';
import type { RunManager } from '@src/extension/run-manager';

describe('attachment validation & sanitization', () => {
  it('strips directory paths and control characters and rejects invalid names', () => {
    expect(sanitizeAttachmentName('foo/bar\\relay_payload.md')).toBe('relay_payload.md');
    expect(sanitizeAttachmentName('bad\x00name.txt')).toBe('badname.txt');
    expect(() => sanitizeAttachmentName('..')).toThrow();
    expect(() => sanitizeAttachmentName('   ')).toThrow();
    expect(() => sanitizeAttachmentName('a'.repeat(181))).toThrow();
  });

  it('accepts valid base64 attachments and rejects bad counts or invalid base64', () => {
    const valid = validateAttachments([
      { name: 'dir/part1.md', mimeType: 'text/markdown', base64: Buffer.from('hello').toString('base64') },
    ]);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.attachments[0].name).toBe('part1.md');
    }

    const tooMany = Array.from({ length: MAX_ATTACHMENT_COUNT + 1 }, (_, i) => ({
      name: `f${i}.md`,
      mimeType: 'text/markdown',
      base64: Buffer.from('x').toString('base64'),
    }));
    expect(validateAttachments(tooMany).ok).toBe(false);

    expect(validateAttachments([{ name: 'bad.md', mimeType: 'text/markdown', base64: '!!!not-base64!!!' }]).ok).toBe(
      false,
    );
  });
});

describe('dispatcher run_shortcut file_uploads_disabled gate', () => {
  it('rejects run_shortcut attachments when bridgeAllowFileUploads is false', async () => {
    vi.stubGlobal('chrome', {
      tabs: {
        get: vi.fn(async (id: number) => ({ id, url: 'https://gemini.google.com/app/test' })),
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      storage: {
        local: { get: vi.fn(async () => ({})) },
        session: { get: vi.fn(async () => ({})) },
      },
    });

    let listener: ((msg: unknown) => void) | null = null;
    const sent: Array<Record<string, unknown>> = [];
    const client = {
      onMessage: (cb: (msg: unknown) => void) => {
        listener = cb;
      },
      send: (msg: Record<string, unknown>) => sent.push(msg),
    } as unknown as BridgeClient;

    const dispatcher = new BridgeDispatcher(client, {} as RunManager);
    expect(dispatcher).toBeDefined();
    expect(listener).not.toBeNull();

    listener!({
      type: 'run_shortcut',
      auth_token: 'tok',
      request_id: 'r-attach-1',
      shortcut_id: 'web-reasoning-relay',
      tab_id: 42,
      args: {
        payload: 'Attached: test.md',
        attachments: [{ name: 'test.md', mimeType: 'text/markdown', base64: Buffer.from('hi').toString('base64') }],
      },
    });

    await new Promise(resolve => setTimeout(resolve, 25));

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: 'tool_result',
      request_id: 'r-attach-1',
      ok: false,
      error: { code: 'file_uploads_disabled' },
    });
    vi.unstubAllGlobals();
  });
});

describe('executeBridgeShortcut attachment order & fail-closed behavior', () => {
  it('uploads attachments before fill and fails closed without submitting on upload failure', async () => {
    const order: string[] = [];
    const executeScript = vi.fn(async (opts: { func?: { name?: string } }) => {
      if (opts?.func?.name === 'pageDomProbe') {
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
      order.push('fill');
      return [{ result: { ok: false, error: 'stop_after_fill' } }];
    });
    vi.stubGlobal('chrome', { scripting: { executeScript } });

    const skill = BUILTIN_BRIDGE_SKILLS[0];
    const att = [{ name: 'part1.md', mimeType: 'text/markdown', base64: Buffer.from('abc').toString('base64') }];

    // Case 1: upload fails -> fail closed, fill never called
    const failRes = await executeBridgeShortcut(123, skill, { payload: 'cue', attachments: att }, undefined, {
      uploadAttachments: async () => {
        order.push('upload_fail');
        return { ok: false, error: 'no_file_input_found' };
      },
      attachSettleMs: 0,
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain('attachment_upload_failed');
    expect(order).toEqual(['upload_fail']);

    // Case 2: upload succeeds -> fill runs strictly after upload
    const okFillRes = await executeBridgeShortcut(123, skill, { payload: 'cue', attachments: att }, undefined, {
      uploadAttachments: async () => {
        order.push('upload_ok');
        return { ok: true };
      },
      attachSettleMs: 0,
    });
    expect(order).toEqual(['upload_fail', 'upload_ok', 'fill']);
    expect(okFillRes.ok).toBe(false); // stopped at mocked fill
    vi.unstubAllGlobals();
  });
});
