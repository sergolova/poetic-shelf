/**
 * ==========================================================================
 * tests/theme_init_test.js
 * Тесты раннего применения темы из assets/theme-init.js.
 *
 * Проверяют, что до первой отрисовки на <html> выставляется сохранённая
 * тёмная палитра (либо «Авто» по системной настройке), а при светлой —
 * атрибут отсутствует. Исходники загружаются в node:vm без копирования кода.
 *
 * Запуск:  npm test
 * ==========================================================================
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const KEYS_PATH = path.join(__dirname, '..', 'assets', 'storage-keys.js');
const THEME_INIT_PATH = path.join(__dirname, '..', 'assets', 'theme-init.js');
const source = [
    fs.readFileSync(KEYS_PATH, 'utf8'),
    fs.readFileSync(THEME_INIT_PATH, 'utf8')
].join('\n');

/** Загружает реальные файлы в изолированный контекст с подставным DOM. */
function loadThemeInit({ saved = null, prefersDark = false, storageError = false } = {}) {
    const attrs = {};
    const root = {
        setAttribute(name, value) { attrs[name] = value; },
        removeAttribute(name) { delete attrs[name]; },
        getAttribute(name) { return attrs[name] ?? null; }
    };
    const sandbox = {
        window: { matchMedia: () => ({ matches: prefersDark }) },
        document: { documentElement: root },
        localStorage: {
            getItem(key) {
                if (storageError) throw new Error('localStorage недоступен');
                return key === 'appTheme' ? saved : null;
            }
        }
    };
    vm.createContext(sandbox);
    const exports = vm.runInContext(source + '\n;({ resolveTheme, initThemeEarly });', sandbox, {
        filename: THEME_INIT_PATH
    });
    return { ...exports, root, attrs };
}

test('ставят сохранённую тёмную тему на <html> при загрузке', () => {
    assert.strictEqual(loadThemeInit({ saved: 'dark' }).root.getAttribute('data-theme'), 'dark');
    assert.strictEqual(loadThemeInit({ saved: 'dark-2' }).root.getAttribute('data-theme'), 'dark-2');
});

test('не ставят атрибут для светлой темы', () => {
    assert.strictEqual(loadThemeInit({ saved: 'light' }).root.getAttribute('data-theme'), null);
});

test('разрешают «Авто» по системной теме', () => {
    assert.strictEqual(loadThemeInit({ saved: 'auto', prefersDark: true }).root.getAttribute('data-theme'), 'dark-2');
    assert.strictEqual(loadThemeInit({ saved: 'auto', prefersDark: false }).root.getAttribute('data-theme'), null);
    assert.strictEqual(loadThemeInit({ prefersDark: true }).root.getAttribute('data-theme'), 'dark-2');
});

test('resolveTheme возвращает конкретную палитру', () => {
    const { resolveTheme } = loadThemeInit({ prefersDark: true });
    assert.strictEqual(resolveTheme('auto'), 'dark-2');
    assert.strictEqual(resolveTheme('dark'), 'dark');
    assert.strictEqual(resolveTheme('light'), 'light');
});

test('не падают без доступа к localStorage', () => {
    const { root } = loadThemeInit({ storageError: true });
    assert.strictEqual(root.getAttribute('data-theme'), null);
});
