import { describe, expect, it } from 'vitest';
import { parseSkillMd, toSkillMd } from '@src/store/shortcuts';
import type { Shortcut } from '@src/store/shortcuts';
import { BUILTIN_BRIDGE_SKILLS, domainMatches } from '../shortcut-runner';

describe('BroAnt Phase 2: Declarative SKILL.md Shortcuts', () => {
  it('round-trips domains, semantic locators, and waitPolicy through SKILL.md YAML', () => {
    const shortcut: Shortcut = {
      name: 'ci-watch',
      description: 'Wait for a CI run to finish and extract the final status',
      text: 'Watch the CI page and report final status.',
      kind: 'recipe',
      zeroTool: true,
      domains: ['github.com'],
      locators: {
        composer: [{ role: 'textbox', name: 'comment|message' }, { css: 'textarea' }],
      },
      waitPolicy: {
        pollMs: 7_000,
        stabilityMs: 15_000,
        maxWaitMs: 300_000,
        requireNotBusy: true,
      },
    };

    const md = toSkillMd(shortcut);
    const parsed = parseSkillMd(md);
    expect(parsed).not.toBeNull();
    expect(parsed!.name).toBe('ci-watch');
    expect(parsed!.domains).toEqual(['github.com']);
    expect(parsed!.locators?.composer).toHaveLength(2);
    expect(parsed!.locators?.composer?.[0]).toEqual({ role: 'textbox', name: 'comment|message' });
    expect(parsed!.waitPolicy?.pollMs).toBe(7_000);
    expect(parsed!.waitPolicy?.maxWaitMs).toBe(300_000);
  });

  it('matches domains cleanly including subdomains and protocol-prefixed patterns', () => {
    expect(domainMatches('www.google.com', ['google.com'])).toBe(true);
    expect(domainMatches('gemini.google.com', ['https://google.com'])).toBe(true);
    expect(domainMatches('example.org', ['google.com', 'claude.ai'])).toBe(false);
    expect(domainMatches('anything.local', undefined)).toBe(true);
  });

  it('ships web-reasoning-relay as a built-in declarative bridge skill', () => {
    const skill = BUILTIN_BRIDGE_SKILLS.find(s => s.name === 'web-reasoning-relay');
    expect(skill).toBeDefined();
    expect(skill?.locators?.composer?.[0].role).toBe('textbox');
    expect(skill?.waitPolicy?.pollMs).toBe(7_000);
    expect(skill?.waitPolicy?.maxWaitMs).toBe(420_000);
  });
});
