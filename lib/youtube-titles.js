/**
 * ==========================================================================
 * lib/youtube-titles.js
 * Получение названия видео и имени канала через YouTube oEmbed.
 *
 * Используется локальным сервером server.js как прокси: браузер обращается
 * к /api/youtube-title, а запрос к YouTube уходит только с сервера.
 * Постоянный кеш хранится в браузере в localStorage.
 * ==========================================================================
 */

'use strict';

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const OEMBED_TIMEOUT_MS = 8000;

/** Проверяет, что строка похожа на 11-символьный идентификатор YouTube-видео. */
function isValidVideoId(videoId) {
    return VIDEO_ID_PATTERN.test(String(videoId || ''));
}

/**
 * Возвращает название видео и имя канала через YouTube oEmbed.
 * @param {string} videoId
 * @returns {Promise<{title?: string, author?: string, cached?: boolean, error?: string, status?: number}>}
 */
async function getYouTubeVideoInfo(videoId, { fetchImpl = fetch } = {}) {
    if (!isValidVideoId(videoId)) {
        return { error: 'Некорректный идентификатор видео.', status: 400 };
    }

    const oembedUrl = 'https://www.youtube.com/oembed?format=json&url='
        + encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`);

    let response;
    try {
        response = await fetchImpl(oembedUrl, {
            signal: AbortSignal.timeout(OEMBED_TIMEOUT_MS),
            headers: { Accept: 'application/json' }
        });
    } catch {
        return { error: 'Не удалось обратиться к YouTube.', status: 502 };
    }

    if (!response.ok) {
        return { error: 'YouTube не вернул данные о видео.', status: 502 };
    }

    let data;
    try {
        data = await response.json();
    } catch {
        return { error: 'Некорректный ответ YouTube.', status: 502 };
    }

    const title = typeof data?.title === 'string' ? data.title.trim() : '';
    if (!title) {
        return { error: 'В ответе YouTube нет названия видео.', status: 502 };
    }
    const author = typeof data?.author_name === 'string' ? data.author_name.trim() : '';

    return { title, author };
}

module.exports = { isValidVideoId, getYouTubeVideoInfo };
