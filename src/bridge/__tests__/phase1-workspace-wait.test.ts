import { describe, expect, it, vi } from 'vitest';
import { compactUrl, compactUrlsInText } from '../url-compact';
import { clampWaitIdleOptions, runWaitIdle } from '../wait-idle';
import type { DomProbeSample } from '../wait-idle';
import { BridgeHub } from '../../../packages/mcp/src/bridge-hub';

describe('BroAnt Phase 1: URL Compaction', () => {
  it('leaves short URLs untouched', () => {
    const short = 'https://github.com/Steppenwoolf/broant';
    expect(compactUrl(short)).toBe(short);
  });

  it('compacts massive Google Search URLs to origin + path + query length marker', () => {
    const huge =
      'https://www.google.com/search?newwindow=1&q=' +
      'a'.repeat(5200) +
      '&mtid=Zvcma8KJOdqHxc8P-4WQ6A8#section-1';
    const out = compactUrl(huge, 160);
    expect(out.startsWith('https://www.google.com/search?…[+')).toBe(true);
    expect(out).toContain('#…[+');
    expect(out.length).toBeLessThan(120);
  });

  it('compacts inline URLs in markdown text while keeping prose and trailing punctuation', () => {
    const longUrl = 'https://www.google.com/search?q=' + 'x'.repeat(400);
    const md = `See [Previous](${longUrl}) or visit ${longUrl}. Done!`;
    const compacted = compactUrlsInText(md, 160);
    expect(compacted).not.toContain('x'.repeat(50));
    expect(compacted).toContain('?…[+');
    expect(compacted).toContain('. Done!');
  });
});

describe('BroAnt Phase 1: Pause-Safe 3-Gate waitIdle', () => {
  it('clamps poll_interval_ms into 5000..15000 range', () => {
    expect(clampWaitIdleOptions({ poll_interval_ms: 500 }).pollIntervalMs).toBe(5_000);
    expect(clampWaitIdleOptions({ poll_interval_ms: 60_000 }).pollIntervalMs).toBe(15_000);
    expect(clampWaitIdleOptions({}).pollIntervalMs).toBe(7_000);
  });

  it('does NOT fire premature done during a 35s reasoning pause while Stop button is visible', async () => {
    let now = 0;
    const samples: DomProbeSample[] = [
      { url: 'https://google.com', textLen: 120, childCount: 5, hash: 'aaa1', busyReasons: ['button:Stop'], sentinelCount: 0, textMatched: false, textGoneMatched: false },
      { url: 'https://google.com', textLen: 120, childCount: 5, hash: 'aaa1', busyReasons: ['button:Stop'], sentinelCount: 0, textMatched: false, textGoneMatched: false },
      { url: 'https://google.com', textLen: 120, childCount: 5, hash: 'aaa1', busyReasons: ['button:Stop'], sentinelCount: 0, textMatched: false, textGoneMatched: false },
      { url: 'https://google.com', textLen: 120, childCount: 5, hash: 'aaa1', busyReasons: ['button:Stop'], sentinelCount: 0, textMatched: false, textGoneMatched: false },
      { url: 'https://google.com', textLen: 120, childCount: 5, hash: 'aaa1', busyReasons: ['button:Stop'], sentinelCount: 0, textMatched: false, textGoneMatched: false },
      { url: 'https://google.com', textLen: 120, childCount: 5, hash: 'aaa1', busyReasons: ['button:Stop'], sentinelCount: 0, textMatched: false, textGoneMatched: false },
    ];
    let idx = 0;
    const res = await runWaitIdle(
      1,
      { mode: 'idle', poll_interval_ms: 7_000, stability_ms: 15_000, timeout_ms: 35_000 },
      async () => samples[Math.min(idx++, samples.length - 1)],
      undefined,
      () => now,
      async ms => {
        now += ms;
      },
    );
    expect(res.status).toBe('still_generating');
    expect(res.reason).toBe('busy_at_deadline');
    expect(res.ticks).toBe(6);
  });

  it('exits immediately on Gate B sentinel once busy indicator clears', async () => {
    let now = 0;
    let tick = 0;
    const res = await runWaitIdle(
      1,
      { mode: 'idle', until_text: 'BROANT_DISPATCH_END', poll_interval_ms: 7_000, stability_ms: 15_000, timeout_ms: 60_000 },
      async () => {
        tick++;
        return {
          url: 'https://google.com',
          textLen: tick === 1 ? 100 : 250,
          childCount: tick === 1 ? 2 : 3,
          hash: tick === 1 ? 'h1' : 'h2',
          busyReasons: tick === 1 ? ['button:Stop'] : [],
          sentinelCount: tick >= 2 ? 2 : 1,
          textMatched: false,
          textGoneMatched: false,
        };
      },
      undefined,
      () => now,
      async ms => {
        now += ms;
      },
    );
    expect(res.status).toBe('done');
    expect(res.reason).toBe('sentinel_matched');
    expect(res.ticks).toBe(2);
    expect(res.elapsed_ms).toBe(7_000);
  });

  it('ignores sentinel occurrences already present in the sent prompt when require_change is true', async () => {
    let now = 0;
    let tick = 0;
    const res = await runWaitIdle(
      1,
      {
        mode: 'idle',
        until_text: 'DEEPSEEK_OK',
        require_change: true,
        poll_interval_ms: 5_000,
        stability_ms: 10_000,
        timeout_ms: 30_000,
      },
      async () => {
        tick++;
        return {
          url: 'https://chat.deepseek.com/',
          textLen: tick === 1 ? 300 : 420,
          childCount: tick === 1 ? 3 : 4,
          hash: tick === 1 ? 'h1' : 'h2',
          busyReasons: [],
          sentinelCount: tick >= 2 ? 2 : 1,
          textMatched: false,
          textGoneMatched: false,
        };
      },
      undefined,
      () => now,
      async ms => {
        now += ms;
      },
    );
    expect(res.status).toBe('done');
    expect(res.reason).toBe('sentinel_matched');
    expect(res.ticks).toBe(2);
    expect(res.elapsed_ms).toBe(5_000);
  });

  it('exits on Gate C quiescence only after stability_ms with no busy signal', async () => {
    let now = 0;
    let tick = 0;
    const res = await runWaitIdle(
      1,
      { mode: 'idle', poll_interval_ms: 7_000, stability_ms: 14_000, min_initial_grace_ms: 2_500, timeout_ms: 60_000 },
      async () => {
        tick++;
        return {
          url: 'https://example.com',
          textLen: tick <= 2 ? 100 + tick * 50 : 200,
          childCount: tick <= 2 ? tick : 2,
          hash: tick <= 2 ? `h${tick}` : 'h-final',
          busyReasons: [],
          sentinelCount: 0,
          textMatched: false,
          textGoneMatched: false,
        };
      },
      undefined,
      () => now,
      async ms => {
        now += ms;
      },
    );
    expect(res.status).toBe('done');
    expect(res.reason).toBe('quiescent');
    expect(res.changed_since_start).toBe(true);
    expect(res.elapsed_ms).toBeGreaterThanOrEqual(21_000);
  });

  it('returns no_change when require_change is true and nothing ever mutates or goes busy', async () => {
    let now = 0;
    const res = await runWaitIdle(
      1,
      {
        mode: 'idle',
        require_change: true,
        initial_change_timeout_ms: 15_000,
        poll_interval_ms: 5_000,
        stability_ms: 5_000,
        timeout_ms: 60_000,
      },
      async () => ({
        url: 'https://example.com',
        textLen: 500,
        childCount: 4,
        hash: 'same',
        busyReasons: [],
        sentinelCount: 0,
        textMatched: false,
        textGoneMatched: false,
      }),
      undefined,
      () => now,
      async ms => {
        now += ms;
      },
    );
    expect(res.status).toBe('no_change');
    expect(res.reason).toBe('no_mutation_or_busy_signal');
    expect(res.ever_saw_busy).toBe(false);
  });
});

describe('BroAnt Phase 1: WorkspaceLease', () => {
  it('binds primary tab explicitly, tracks member tabs, and clears cleanly', () => {
    const hub = new BridgeHub({ host: '127.0.0.1', port: 0, authToken: 't', connectGraceMs: 0 });
    expect(hub.workspace).toBeNull();

    // Does not auto-create lease before explicit bind
    hub.addWorkspaceMemberTab(999, { url: 'https://example.com', title: 'Other' });
    expect(hub.workspace).toBeNull();

    const lease = hub.bindWorkspaceTab(101, { url: 'https://www.google.com/search?q=carbon', title: 'Carbon Chat' });
    expect(lease.primaryTabId).toBe(101);
    expect(Array.from(lease.memberTabIds)).toEqual([101]);
    expect(lease.fingerprints.get(101)?.origin).toBe('https://www.google.com');

    hub.addWorkspaceMemberTab(202, { url: 'https://github.com/Steppenwoolf/broant', title: 'BroAnt Repo' });
    expect(Array.from(hub.workspace!.memberTabIds)).toEqual([101, 202]);

    hub.clearWorkspace();
    expect(hub.workspace).toBeNull();
  });
});
