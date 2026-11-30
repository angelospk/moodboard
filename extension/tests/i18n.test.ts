// Extension i18n: locale choice, placeholder fill, stored language.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fmt, getLocale, initLocale, pickLocale, t } from '../src/lib/i18n';

describe('pickLocale', () => {
	it('prefers a supported stored choice, then browser languages, then Greek', () => {
		expect(pickLocale('en', ['el-GR'])).toBe('en');
		expect(pickLocale('xx', ['fr-FR', 'EN-gb'])).toBe('en');
		expect(pickLocale(null, ['de-DE'])).toBe('el');
		expect(pickLocale(undefined)).toBe('el');
	});
});

describe('fmt', () => {
	it('fills known placeholders, keeps unknown ones, ignores $ patterns in values', () => {
		expect(fmt('{a} {n} {x}', { a: 'Ann', n: 3 })).toBe('Ann 3 {x}');
		expect(fmt('{a}', { a: '$& {b}' })).toBe('$& {b}');
		expect(fmt('{a}')).toBe('{a}');
	});
});

describe('initLocale', () => {
	beforeEach(() => {
		vi.stubGlobal('navigator', { languages: ['fr-FR'] });
	});
	afterEach(() => vi.unstubAllGlobals());

	function stubBrowser(get: () => Promise<Record<string, unknown>>, ui = 'de') {
		vi.stubGlobal('browser', { storage: { local: { get } }, i18n: { getUILanguage: () => ui } });
	}

	it('uses the stored language', async () => {
		stubBrowser(async () => ({ moodboard_lang: 'en' }));
		expect(await initLocale()).toBe('en');
		expect(getLocale()).toBe('en');
		expect(t('common.cancel')).not.toBe('common.cancel');
	});

	it('ignores a non-string stored value and falls back to the UI language', async () => {
		stubBrowser(async () => ({ moodboard_lang: 42 }), 'en-US');
		expect(await initLocale()).toBe('en');
	});

	it('survives a storage error and ends on Greek when nothing matches', async () => {
		stubBrowser(async () => {
			throw new Error('no storage');
		});
		expect(await initLocale()).toBe('el');
	});
});
