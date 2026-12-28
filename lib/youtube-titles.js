/**
 * ==========================================================================
 * lib/youtube-titles.js
 * Получение названия видео и имени канала через YouTube oEmbed
 * с постоянным дисковым кешем.
 *
 * Используется локальным сервером server.js как прокси: браузер обращается
 * к /api/youtube-title, а запрос к YouTube уходит только с сервера.
 * Кеш не имеет срока действия: найденные данные остаются навсегда.
 * ==========================================================================
 */

'use strict';

const fs = require('node:fs/promises');

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const OEMBED_TIMEOUT_MS = 8000;
let cacheWriteQueue = Promise.resolve();

/** Проверяет, что строка похожа на 11-символьный идентификатор YouTube-видео. */
function isValidVideoId(videoId) {
    return VIDEO_ID_PATTERN.test(String(videoId || ''));
}

/** Приводит запись кеша к виду { title, author }, поддерживая старый строковый формат. */
function normalizeCacheEntry(value) {
    if (typeof value === 'string') return { title: value, author: '' };
    if (value && typeof value === 'object') {
        return {
            title: typeof value.title === 'string' ? value.title : '',
            author: typeof value.author === 'string' ? value.author : ''
        };
    }
    return { title: '', author: '' };
}

/** Читает кеш { [videoId]: { title, author } }; при повреждении файла отдаёт {}. */
async function readTitleCache(cachePath) {
    try {
        const value = JSON.parse(await fs.readFile(cachePath, 'utf8'));
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch {
        return {};
    }
}

/** Добавляет данные видео в кеш, сериализуя записи, чтобы не терять параллельные обновления. */
async function setCachedVideoInfo(cachePath, videoId, info) {
    const task = cacheWriteQueue.then(async () => {
        const cache = await readTitleCache(cachePath);
        cache[videoId] = info;
        try {
            await fs.writeFile(cachePath, JSON.stringify(cache, null, 2) + '\n', 'utf8');
        } catch (error) {
            console.warn(`[YouTubeTitle] Не удалось записать кеш: ${error.message}`);
        }
    });
    cacheWriteQueue = task.catch(() => {});
    await task;
}

/**
 * Возвращает название видео и имя канала из кеша или через YouTube oEmbed.
 * @param {string} videoId
 * @param {{ cachePath: string, fetchImpl?: Function }} options
 * @returns {Promise<{title?: string, author?: string, cached?: boolean, error?: string, status?: number}>}
 */
async function getYouTubeVideoInfo(videoId, { cachePath, fetchImpl = fetch } = {}) {
    if (!isValidVideoId(videoId)) {
        return { error: 'Некорректный идентификатор видео.', status: 400 };
    }

    const cache = await readTitleCache(cachePath);
    const rawEntry = cache[videoId];
    const cachedEntry = normalizeCacheEntry(rawEntry);
    // Старый кеш хранил только строку title: один раз дозапрашиваем канал,
    // а без сети отдаём накопленный title как есть.
    const needsAuthorBackfill = typeof rawEntry === 'string' && cachedEntry.title;
    if (cachedEntry.title && !needsAuthorBackfill) {
        return { ...cachedEntry, cached: true };
    }
    const offlineFallback = needsAuthorBackfill ? { ...cachedEntry, cached: true } : null;

    const oembedUrl = 'https://www.youtube.com/oembed?format=json&url='
        + encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`);

    let response;
    try {
        response = await fetchImpl(oembedUrl, {
            signal: AbortSignal.timeout(OEMBED_TIMEOUT_MS),
            headers: { Accept: 'application/json' }
        });
    } catch {
        return offlineFallback || { error: 'Не удалось обратиться к YouTube.', status: 502 };
    }

    if (!response.ok) {
        return offlineFallback || { error: 'YouTube не вернул данные о видео.', status: 502 };
    }

    let data;
    try {
        data = await response.json();
    } catch {
        return offlineFallback || { error: 'Некорректный ответ YouTube.', status: 502 };
    }

    const title = typeof data?.title === 'string' ? data.title.trim() : '';
    if (!title) {
        return offlineFallback || { error: 'В ответе YouTube нет названия видео.', status: 502 };
    }
    const author = typeof data?.author_name === 'string' ? data.author_name.trim() : '';

    await setCachedVideoInfo(cachePath, videoId, { title, author });
    return { title, author };
}

module.exports = { isValidVideoId, normalizeCacheEntry, readTitleCache, getYouTubeVideoInfo };
