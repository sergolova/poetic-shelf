'use strict';

/**
 * Чистые операции над данными библиотеки: поиск, теги, закладки,
 * нормализация текста, дубликаты и диагностика.
 *
 * Модуль не работает с файлами и не зависит от DOM: им пользуется
 * MCP-сервер, а тесты сверяют поведение с браузерными реализациями
 * (`isPostMatch` из assets/store.js и DuplicateDetector).
 */

/** Зарезервированное значение фильтра для произведений без тегов. */
const POST_TAG_FILTER_WITHOUT_TAGS = '__without_tags__';

/** Максимальная длина сниппета в результатах поиска. */
const SNIPPET_LENGTH = 160;

/** Имя автора без отчества — так оно показывается в старых ответах MCP. */
function authorName(author) {
    return `${author?.lastName || ''} ${author?.firstName || ''}`.trim();
}

/** Полное имя автора с отчеством — для сопоставления и поиска. */
function authorFullName(author) {
    return `${author?.lastName || ''} ${author?.firstName || ''} ${author?.surName || ''}`
        .trim()
        .replace(/\s+/g, ' ');
}

/** Совпадение ФИО автора с запросом. @see isAuthorMatch в assets/store.js */
function isAuthorMatch(author, query) {
    return authorFullName(author).toLowerCase().includes(String(query ?? '').toLowerCase());
}

/**
 * Совпадение произведения с запросом: название, текст, HTML, эпиграф и заметки.
 * @see isPostMatch в assets/store.js
 */
function isPostMatch(post, query) {
    const q = String(query ?? '').toLowerCase();
    if (!q) return true;
    const contentHtml = String(post?.contentHtml ?? '').toLowerCase();
    return String(post?.title ?? '').toLowerCase().includes(q)
        || String(post?.content ?? '').toLowerCase().includes(q)
        || contentHtml.includes(q)
        || String(post?.epigraph ?? '').toLowerCase().includes(q)
        || String(post?.note ?? '').toLowerCase().includes(q);
}

/** Перебирает все произведения библиотеки с их авторами. */
function* iteratePosts(library) {
    for (const author of library?.authors || []) {
        for (const post of author.posts || []) {
            yield { author, post };
        }
    }
}

/** Находит произведение по ID. */
function findPost(library, postId) {
    for (const entry of iteratePosts(library)) {
        if (entry.post?.id === postId) return entry;
    }
    return null;
}

/**
 * Ищет автора по ID или по фрагменту ФИО.
 * Возвращает всех совпавших, чтобы вызывающий код решил, что делать
 * с неоднозначностью (для записи это ошибка, для чтения — список).
 *
 * @returns {{matches: Array<object>, exact: object|null}}
 */
function resolveAuthors(library, { authorId, authorQuery } = {}) {
    const authors = library?.authors || [];

    if (authorId) {
        const exact = authors.find(author => author.id === authorId) || null;
        return { matches: exact ? [exact] : [], exact };
    }

    const query = String(authorQuery ?? '').trim();
    if (!query) return { matches: [], exact: null };

    // ID имеет приоритет над поиском по имени.
    const byId = authors.find(author => String(author.id ?? '') === query);
    if (byId) return { matches: [byId], exact: byId };

    const matches = authors.filter(author => isAuthorMatch(author, query));
    return { matches, exact: matches.length === 1 ? matches[0] : null };
}

/** Теги произведения с отбрасыванием мусора. */
function getPostTags(post) {
    return Array.isArray(post?.tags)
        ? post.tags.filter(tag => typeof tag === 'string' && tag.trim())
        : [];
}

/** Приводит тег к виду, который использует веб-приложение. */
function cleanTag(tag) {
    return String(tag ?? '')
        .trim()
        .replace(/^#+/, '')
        .trim()
        .slice(0, 40);
}

/**
 * Добавляет и удаляет теги, сохраняя регистр первого варианта.
 * @returns {{tags: string[], changed: boolean}}
 */
function applyTagChanges(post, { add = [], remove = [] } = {}) {
    const tags = [...getPostTags(post)];
    let changed = false;

    for (const rawTag of remove) {
        const tag = cleanTag(rawTag).toLowerCase();
        if (!tag) continue;
        const index = tags.findIndex(value => value.toLowerCase() === tag);
        if (index !== -1) {
            tags.splice(index, 1);
            changed = true;
        }
    }

    for (const rawTag of add) {
        const tag = cleanTag(rawTag);
        if (!tag) continue;
        if (!tags.some(value => value.toLowerCase() === tag.toLowerCase())) {
            tags.push(tag);
            changed = true;
        }
    }

    return { tags, changed };
}

/** Возвращает теги библиотеки с количеством произведений. */
function getPostTagCounts(library) {
    const counts = new Map();
    let withoutTags = 0;
    let totalPosts = 0;

    for (const { post } of iteratePosts(library)) {
        totalPosts += 1;
        const tags = getPostTags(post);
        if (tags.length === 0) withoutTags += 1;
        for (const tag of tags) counts.set(tag, (counts.get(tag) || 0) + 1);
    }

    const tags = [...counts.entries()]
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => a.tag.localeCompare(b.tag, 'ru'));

    return { tags, withoutTags, totalPosts };
}

/**
 * Превращает HTML в простой текст — нужен, когда произведение
 * переводится из HTML-режима в обычный и для сниппетов.
 */
function stripHtml(html) {
    return String(html ?? '')
        .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6]|\/blockquote|\/tr)\s*\/?>/gi, '\n')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
        .replace(/[ \t]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/** Короткий фрагмент текста произведения для выдачи поиска. */
function postSnippet(post, length = SNIPPET_LENGTH) {
    const source = String(post?.content ?? '') || stripHtml(post?.contentHtml);
    const characters = Array.from(source.trim());
    if (characters.length <= length) return characters.join('');
    return characters.slice(0, length).join('').trimEnd() + '…';
}

/**
 * Поиск произведений с фильтрами.
 *
 * @param {object} library
 * @param {object} filters
 * @param {string} [filters.query] Подстрока по названию, тексту, HTML и заметке.
 * @param {string} [filters.author] Фрагмент ФИО или ID автора.
 * @param {string} [filters.tag] Точное имя тега или POST_TAG_FILTER_WITHOUT_TAGS.
 * @param {boolean} [filters.bookmarked] Только с закладкой / только без неё.
 * @param {number} [filters.yearFrom]
 * @param {number} [filters.yearTo]
 * @param {number} [filters.limit=50]
 * @param {number} [filters.offset=0]
 * @returns {{total: number, offset: number, limit: number, items: Array<object>}}
 */
function searchPosts(library, filters = {}) {
    const limit = clampInteger(filters.limit, 1, 200, 50);
    const offset = clampInteger(filters.offset, 0, Number.MAX_SAFE_INTEGER, 0);
    const query = String(filters.query ?? '').trim();
    const authorQuery = String(filters.author ?? '').trim();
    const tagFilter = filters.tag === undefined || filters.tag === null
        ? ''
        : String(filters.tag).trim();
    const hasBookmarkFilter = typeof filters.bookmarked === 'boolean';
    const yearFrom = toFiniteNumber(filters.yearFrom);
    const yearTo = toFiniteNumber(filters.yearTo);

    const matched = [];

    for (const { author, post } of iteratePosts(library)) {
        if (query && !isPostMatch(post, query)) continue;
        if (authorQuery) {
            const matchesAuthor = author.id === authorQuery || isAuthorMatch(author, authorQuery);
            if (!matchesAuthor) continue;
        }
        if (tagFilter) {
            const tags = getPostTags(post);
            if (tagFilter === POST_TAG_FILTER_WITHOUT_TAGS) {
                if (tags.length !== 0) continue;
            } else if (!tags.some(tag => tag.toLowerCase() === tagFilter.toLowerCase())) {
                continue;
            }
        }
        if (hasBookmarkFilter && Boolean(post.bookmarked) !== filters.bookmarked) continue;

        if (yearFrom !== null || yearTo !== null) {
            const year = toFiniteNumber(post.year);
            if (year === null) continue;
            if (yearFrom !== null && year < yearFrom) continue;
            if (yearTo !== null && year > yearTo) continue;
        }

        matched.push({
            post_id: post.id ?? null,
            author_id: author.id ?? null,
            author: authorName(author),
            title: post.title ?? '',
            year: post.year ?? null,
            tags: getPostTags(post),
            bookmarked: Boolean(post.bookmarked),
            has_note: Boolean(post.note),
            has_html: Boolean(post.contentHtml),
            snippet: postSnippet(post)
        });
    }

    return {
        total: matched.length,
        offset,
        limit,
        items: matched.slice(offset, offset + limit)
    };
}

/* ==========================================================================
   Дубликаты
   ========================================================================== */

/** Нормализация текста для сравнения. @see DuplicateDetector.normalizeText */
function normalizeText(str) {
    if (!str) return '';
    return String(str)
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^\w\sа-яа-щьюяїієґ]/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Расстояние Левенштейна в две строки по памяти. */
function levenshteinDistance(a, b) {
    if (a === b) return 0;
    if (a.length === 0) return b.length;
    if (b.length === 0) return a.length;

    let row0 = new Array(a.length + 1);
    let row1 = new Array(a.length + 1);

    for (let i = 0; i <= a.length; i += 1) row0[i] = i;

    for (let i = 0; i < b.length; i += 1) {
        row1[0] = i + 1;
        for (let j = 0; j < a.length; j += 1) {
            const cost = a[j] === b[i] ? 0 : 1;
            row1[j + 1] = Math.min(row1[j] + 1, row0[j + 1] + 1, row0[j] + cost);
        }
        for (let j = 0; j <= a.length; j += 1) row0[j] = row1[j];
    }

    return row1[a.length];
}

/**
 * Сходство двух строк 0..1.
 *
 * Порог участвует в дешёвом выходе: если длины слишком разные,
 * Левенштейн не считается. Формула повторяет DuplicateDetector,
 * чтобы MCP и интерфейс давали одинаковые проценты.
 */
function calculateSimilarity(str1, str2, threshold = 0.9) {
    const s1 = normalizeText(str1);
    const s2 = normalizeText(str2);

    if (!s1 || !s2) return 0;
    if (s1 === s2) return 1;

    const maxLength = Math.max(s1.length, s2.length);
    const minLength = Math.min(s1.length, s2.length);
    if (minLength / maxLength < (threshold - 0.15)) return 0;

    return 1 - (levenshteinDistance(s1, s2) / maxLength);
}

/** Пары авторов с почти одинаковым ФИО. */
function detectAuthorDuplicates(authors, { threshold = 0.9 } = {}) {
    const duplicates = [];
    for (let i = 0; i < authors.length; i += 1) {
        for (let j = i + 1; j < authors.length; j += 1) {
            const authorA = authors[i];
            const authorB = authors[j];
            const nameA = authorFullName(authorA);
            const nameB = authorFullName(authorB);
            const similarity = calculateSimilarity(nameA, nameB, threshold);
            if (similarity >= threshold) {
                duplicates.push({
                    similarity: Math.round(similarity * 100),
                    author_a: {
                        author_id: authorA.id ?? null,
                        name: nameA,
                        posts_count: (authorA.posts || []).length
                    },
                    author_b: {
                        author_id: authorB.id ?? null,
                        name: nameB,
                        posts_count: (authorB.posts || []).length
                    }
                });
            }
        }
    }
    return duplicates;
}

/** Наборы слов для дешёвого отсева заведомо разных текстов. */
function wordSet(text) {
    const words = normalizeText(text).split(' ').filter(word => word.length > 2);
    return new Set(words);
}

/** Пересечение размеров множеств (Жаккар). */
function jaccardSimilarity(setA, setB) {
    if (setA.size === 0 || setB.size === 0) return 0;
    const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
    let intersection = 0;
    for (const value of small) {
        if (large.has(value)) intersection += 1;
    }
    return intersection / (setA.size + setB.size - intersection);
}

/**
 * Пары произведений с почти одинаковым текстом.
 *
 * Полный перебор 220 произведений требует ~24 000 сравнений Левенштейна,
 * а на длинных текстах это минуты. Поэтому сначала считается дешёвое
 * сходство по набору слов: у настоящих дубликатов оно высокое, у разных
 * стихотворений — низкое. Точный процент затем уточняется Левенштейном.
 */
function detectPostDuplicates(authors, { threshold = 0.9 } = {}) {
    const entries = [];
    for (const author of authors) {
        for (const post of author.posts || []) {
            entries.push({
                post,
                author,
                // Сравнивается именно текст: название у копий может отличаться.
                words: wordSet(post.content || '')
            });
        }
    }

    // Дубликат с похожестью ≥ threshold по тексту почти всегда имеет
    // пересечение слов выше 0.5. Ниже этого значения точный расчёт
    // заведомо не даст нужного результата.
    const prefilter = Math.max(0.2, threshold * 0.55);
    const duplicates = [];

    for (let i = 0; i < entries.length; i += 1) {
        for (let j = i + 1; j < entries.length; j += 1) {
            const a = entries[i];
            const b = entries[j];
            if (jaccardSimilarity(a.words, b.words) < prefilter) continue;

            const similarity = calculateSimilarity(
                a.post.content || '',
                b.post.content || '',
                threshold
            );
            if (similarity < threshold) continue;

            duplicates.push({
                similarity: Math.round(similarity * 100),
                is_same_author: a.author.id === b.author.id,
                post_a: {
                    post_id: a.post.id ?? null,
                    title: a.post.title ?? '',
                    author_id: a.author.id ?? null,
                    author: authorName(a.author)
                },
                post_b: {
                    post_id: b.post.id ?? null,
                    title: b.post.title ?? '',
                    author_id: b.author.id ?? null,
                    author: authorName(b.author)
                }
            });
        }
    }

    return duplicates;
}

/* ==========================================================================
   Диагностика
   ========================================================================== */

/**
 * Проверяет структуру библиотеки и собирает проблемы.
 * Ничего не меняет: только читает.
 *
 * @param {object} library
 * @param {{limit?: number}} [options]
 * @returns {{ok: boolean, checked: object, problems: Array<object>, truncated: boolean}}
 */
function validateLibrary(library, { limit = 100 } = {}) {
    const problems = [];
    const authorIds = new Set();
    const postIds = new Set();
    let authorsCount = 0;
    let postsCount = 0;
    let truncated = false;

    const addProblem = problem => {
        if (problems.length >= limit) {
            truncated = true;
            return;
        }
        problems.push(problem);
    };

    for (const author of library?.authors || []) {
        authorsCount += 1;
        const authorId = author?.id;
        if (!authorId) {
            addProblem({ code: 'author_without_id', severity: 'error', author_name: authorFullName(author) });
        } else if (authorIds.has(authorId)) {
            addProblem({ code: 'duplicate_author_id', severity: 'error', author_id: authorId });
        } else {
            authorIds.add(authorId);
        }

        if (!author?.lastName) {
            addProblem({ code: 'author_without_last_name', severity: 'warning', author_id: authorId ?? null });
        }

        if (author?.posts !== undefined && !Array.isArray(author.posts)) {
            addProblem({ code: 'author_posts_not_array', severity: 'error', author_id: authorId ?? null });
            continue;
        }

        for (const post of author?.posts || []) {
            postsCount += 1;
            const postId = post?.id;
            const context = { author_id: authorId ?? null, post_id: postId ?? null };

            if (!postId) {
                addProblem({ code: 'post_without_id', severity: 'error', ...context });
            } else if (postIds.has(postId)) {
                addProblem({ code: 'duplicate_post_id', severity: 'error', ...context });
            } else {
                postIds.add(postId);
            }

            if (!String(post?.content ?? '').trim() && !String(post?.contentHtml ?? '').trim()) {
                addProblem({ code: 'empty_post_content', severity: 'warning', ...context });
            }

            if (post?.authorId && post.authorId !== authorId) {
                addProblem({
                    code: 'post_author_id_mismatch',
                    severity: 'warning',
                    ...context,
                    expected_author_id: authorId ?? null,
                    actual_author_id: post.authorId
                });
            }

            if (post?.tags !== undefined && !Array.isArray(post.tags)) {
                addProblem({ code: 'post_tags_not_array', severity: 'warning', ...context });
            } else if ((post?.tags || []).some(tag => typeof tag !== 'string')) {
                addProblem({ code: 'post_tags_not_strings', severity: 'warning', ...context });
            }

            if (post?.links !== undefined) {
                if (!Array.isArray(post.links)) {
                    addProblem({ code: 'post_links_not_array', severity: 'warning', ...context });
                } else if (post.links.some(link => !link || typeof link.url !== 'string' || !link.url.trim())) {
                    addProblem({ code: 'post_link_without_url', severity: 'warning', ...context });
                }
            }

            if (post?.year !== undefined && post?.year !== null && toFiniteNumber(post.year) === null) {
                addProblem({ code: 'post_year_invalid', severity: 'warning', ...context });
            }
        }
    }

    return {
        ok: problems.length === 0,
        checked: { authors: authorsCount, posts: postsCount },
        problems,
        truncated
    };
}

/* ==========================================================================
   Вспомогательные функции
   ========================================================================== */

function clampInteger(value, min, max, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(number)));
}

function toFiniteNumber(value) {
    if (value === undefined || value === null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

/** Подбирает свободный ID с заданным префиксом. */
function uniqueId(prefix, taken) {
    const base = `${prefix}${Date.now()}`;
    if (!taken.has(base)) return base;
    let counter = 1;
    while (taken.has(`${base}_${counter}`)) counter += 1;
    return `${base}_${counter}`;
}

module.exports = {
    POST_TAG_FILTER_WITHOUT_TAGS,
    SNIPPET_LENGTH,
    authorName,
    authorFullName,
    isAuthorMatch,
    isPostMatch,
    iteratePosts,
    findPost,
    resolveAuthors,
    getPostTags,
    cleanTag,
    applyTagChanges,
    getPostTagCounts,
    stripHtml,
    postSnippet,
    searchPosts,
    normalizeText,
    levenshteinDistance,
    calculateSimilarity,
    detectAuthorDuplicates,
    detectPostDuplicates,
    validateLibrary,
    clampInteger,
    toFiniteNumber,
    uniqueId
};
