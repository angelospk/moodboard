// Chat links: the prefilled message stays under the limit and never leaks private image addresses.
import { describe, expect, it } from 'vitest';
import { CHAT_PROMPT_MAX, buildChatPrompt, chatLinks } from '../src/lib/chatlinks';
import { t } from '../src/lib/i18n';

describe('chatLinks', () => {
	it('encodes the prompt into both addresses', () => {
		const l = chatLinks('a b&c=d?é');
		const q = encodeURIComponent('a b&c=d?é');
		expect(l.chatgpt).toBe(`https://chatgpt.com/?q=${q}`);
		expect(l.claude).toBe(`https://claude.ai/new?q=${q}`);
	});
	it('cuts a long prompt to the limit with an ellipsis, by code point', () => {
		const l = chatLinks('😀'.repeat(CHAT_PROMPT_MAX + 50));
		const text = decodeURIComponent(l.claude.split('?q=')[1]);
		expect([...text]).toHaveLength(CHAT_PROMPT_MAX);
		expect(text.endsWith('…')).toBe(true);
		expect(text.includes('�')).toBe(false);
	});
	it('leaves a short prompt alone', () => {
		expect(decodeURIComponent(chatLinks('hi').chatgpt.split('?q=')[1])).toBe('hi');
	});
});

describe('buildChatPrompt', () => {
	it('lists only the fields that are set, then the wish', () => {
		const out = buildChatPrompt({ levelName: 'Κτίριο', tags: ['brick', 'light'], want: '  more like this  ' });
		const lines = out.split('\n');
		expect(lines[0]).toBe(t('chat.intro'));
		expect(out).toContain(`${t('chat.pLevel')}: Κτίριο`);
		expect(out).toContain(`${t('chat.pTags')}: brick, light`);
		expect(out).not.toContain(t('chat.pProject'));
		expect(out).not.toContain(t('chat.pNote'));
		expect(out.endsWith('\n\nmore like this')).toBe(true);
	});
	it('shows an http(s) source and drops any other scheme', () => {
		expect(buildChatPrompt({ sourceUrl: 'https://x.gr/a' })).toContain('https://x.gr/a');
		expect(buildChatPrompt({ sourceUrl: 'javascript:alert(1)' })).not.toContain('javascript:');
		expect(buildChatPrompt({ sourceUrl: 'data:text/html,x' })).not.toContain('data:');
	});
	it('collapses whitespace in the note', () => {
		expect(buildChatPrompt({ note: 'a\n\n  b\tc' })).toContain(`${t('chat.pNote')}: a b c`);
	});
	it('shortens the note first when the message is too long, and keeps the wish', () => {
		const out = buildChatPrompt({ note: 'n'.repeat(5000), tags: ['x'], want: 'find more' });
		expect(out.length).toBeLessThanOrEqual(CHAT_PROMPT_MAX);
		expect(out).toContain('…');
		expect(out.endsWith('find more')).toBe(true);
		expect(out).toContain(`${t('chat.pTags')}: x`);
	});
	it('drops the note entirely when the other fields already fill the limit, and never exceeds it', () => {
		const out = buildChatPrompt({ note: 'note text', tags: ['t'.repeat(1700)], want: 'w' });
		expect(out.length).toBeLessThanOrEqual(CHAT_PROMPT_MAX);
		expect(out).not.toContain('note text');
	});
	it('cuts a very long wish to 600 characters', () => {
		const out = buildChatPrompt({ want: 'w'.repeat(2000) });
		expect(out.endsWith('…')).toBe(true);
		expect(out.length).toBeLessThanOrEqual(CHAT_PROMPT_MAX);
	});
});
