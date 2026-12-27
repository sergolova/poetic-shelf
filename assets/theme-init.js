/**
 * ==========================================================================
 * assets/theme-init.js
 * Раннее применение темы до первой отрисовки страницы.
 * Подключается в <head> сразу после storage-keys.js и до таблиц стилей,
 * чтобы при перезагрузке не мелькала светлая палитра.
 * ==========================================================================
 */

/**
 * Приводит настройку темы к конкретной палитре (разрешает режим «Авто»).
 * @param {string} theme - Значение из STORAGE_KEYS.THEME.
 * @returns {string} THEME.LIGHT / THEME.DARK / THEME.DARK_2.
 */
function resolveTheme(theme) {
    if (theme !== THEME.AUTO) return theme;
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? THEME.DARK_2 : THEME.LIGHT;
}

/**
 * Читает сохранённую тему и ставит data-theme на <html> до отрисовки.
 * @param {Storage} [storage] - Хранилище настроек (по умолчанию localStorage).
 * @param {Document} [doc] - Документ (по умолчанию document).
 */
function initThemeEarly(storage = localStorage, doc = document) {
    try {
        const saved = storage.getItem(STORAGE_KEYS.THEME) || THEME.AUTO;
        const resolved = resolveTheme(saved);
        if (resolved === THEME.DARK || resolved === THEME.DARK_2) {
            doc.documentElement.setAttribute('data-theme', resolved);
        } else {
            doc.documentElement.removeAttribute('data-theme');
        }
    } catch {
        // Без доступа к localStorage остаётся светлая тема по умолчанию.
    }
}

initThemeEarly();
