#!/usr/bin/env node
'use strict';

/**
 * MCP-сервер «Поэтической Полки».
 *
 * Реализует Model Context Protocol (JSON-RPC 2.0 по STDIN/STDOUT) и работает
 * с теми же файлами, что и server.js, через общий модуль lib/library.js.
 *
 * Важно: в STDOUT пишутся только JSON-RPC строки. Логи и предупреждения —
 * в mcp_server.log и STDERR, иначе MCP-клиент не сможет разобрать ответы.
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const {
    findLibrarySource,
    persistLibrary,
    createSnapshot
} = require('./lib/library');

const {
    POST_TAG_FILTER_WITHOUT_TAGS,
    authorName,
    authorFullName,
    findPost,
    resolveAuthors,
    getPostTags,
    applyTagChanges,
    getPostTagCounts,
    stripHtml,
    searchPosts,
    detectAuthorDuplicates,
    detectPostDuplicates,
    validateLibrary,
    clampInteger,
    toFiniteNumber,
    uniqueId
} = require('./lib/poems');

const PROJECT_ROOT = path.resolve(process.argv[2] || __dirname);
const LOG_PATH = path.join(PROJECT_ROOT, 'mcp_server.log');
const PROTOCOL_VERSION = '2024-11-05';

if (!isDirectory(PROJECT_ROOT)) {
    process.stderr.write(`Ошибка: директория проекта '${PROJECT_ROOT}' не найдена.\n`);
    process.exit(1);
}

/** Ошибка инструмента с кодом JSON-RPC, которую безопасно показать клиенту. */
class ToolError extends Error {
    constructor(message, code = -32602) {
        super(message);
        this.name = 'ToolError';
        this.code = code;
    }
}

function isDirectory(filePath) {
    try {
        return fs.statSync(filePath).isDirectory();
    } catch {
        return false;
    }
}

/* ==========================================================================
   Логирование
   ========================================================================== */

/** Форматирует локальное время для лога. */
function timestamp(date = new Date()) {
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
        + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Пишет сообщение в лог-файл операций. */
function logMessage(message) {
    try {
        fs.appendFileSync(LOG_PATH, `[${timestamp()}] ${message}\n`);
    } catch {
        // Если лог недоступен, работа сервера не должна из-за этого падать.
    }
}

/**
 * Описывает аргументы вызова инструмента для лога БЕЗ их содержимого.
 * Текст произведений и переводов в лог не попадает.
 */
function describeArgs(args) {
    const entries = Object.entries(args || {});
    if (entries.length === 0) return '[]';

    const parts = entries.map(([key, value]) => {
        if (typeof value === 'string') {
            return `${key}: ${Array.from(value).length} симв.`;
        }
        if (value === null || typeof value !== 'object') {
            return `${key}: ${JSON.stringify(value)}`;
        }
        if (Array.isArray(value)) {
            return `${key}: ${value.length} эл.`;
        }
        return `${key}: (${typeof value})`;
    });
    return `{${parts.join(', ')}}`;
}

/* ==========================================================================
   JSON-RPC
   ========================================================================== */

function writeLine(value) {
    process.stdout.write(JSON.stringify(value) + '\n');
}

function sendResponse(id, result) {
    writeLine({ jsonrpc: '2.0', id, result });
}

function sendToolResult(id, data) {
    sendResponse(id, {
        content: [
            {
                type: 'text',
                text: typeof data === 'string'
                    ? data
                    : JSON.stringify(data, null, 2)
            }
        ]
    });
}

function sendError(id, code, message) {
    writeLine({ jsonrpc: '2.0', id, error: { code, message } });
}

/* ==========================================================================
   Схемы инструментов
   ========================================================================== */

const AUTHOR_REFERENCE_PROPERTIES = {
    author_id: { type: 'string', description: 'ID автора (предпочтительно)' },
    author_query: { type: 'string', description: 'Фамилия или фрагмент ФИО, если ID неизвестен' }
};

const TOOLS = [
    {
        name: 'get_library_stats',
        description: 'Статистика библиотеки: meta, количество авторов и произведений, теги, закладки, годы.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'list_authors',
        description: 'Список всех авторов с количеством произведений.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'get_author',
        description: 'Профиль автора по ID или фамилии. Возвращает годы жизни и список произведений.',
        inputSchema: {
            type: 'object',
            properties: {
                ...AUTHOR_REFERENCE_PROPERTIES,
                include_posts: { type: 'boolean', description: 'Включить список произведений (по умолчанию true)' }
            }
        }
    },
    {
        name: 'search_poems',
        description: 'Поиск произведений с фильтрами по тексту, автору, тегу, закладке и годам.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Подстрока: название, текст, HTML или заметка' },
                author: { type: 'string', description: 'Фрагмент ФИО или ID автора' },
                tag: { type: 'string', description: `Точное имя тега или ${POST_TAG_FILTER_WITHOUT_TAGS} для произведений без тегов` },
                bookmarked: { type: 'boolean', description: 'Только с закладкой (true) или только без неё (false)' },
                year_from: { type: 'integer', description: 'Нижняя граница года' },
                year_to: { type: 'integer', description: 'Верхняя граница года' },
                limit: { type: 'integer', description: 'Размер страницы, 1..200 (по умолчанию 50)' },
                offset: { type: 'integer', description: 'Смещение от начала выдачи' }
            }
        }
    },
    {
        name: 'get_poem',
        description: 'Полное произведение по ID вместе с именем автора.',
        inputSchema: {
            type: 'object',
            properties: {
                post_id: { type: 'string', description: 'ID произведения' }
            },
            required: ['post_id']
        }
    },
    {
        name: 'list_tags',
        description: 'Все теги библиотеки с количеством произведений и число произведений без тегов.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'list_bookmarked',
        description: 'Произведения с закладками.',
        inputSchema: {
            type: 'object',
            properties: {
                limit: { type: 'integer', description: 'Размер страницы, 1..200 (по умолчанию 50)' },
                offset: { type: 'integer', description: 'Смещение от начала выдачи' }
            }
        }
    },
    {
        name: 'find_duplicates',
        description: 'Поиск дубликатов авторов и произведений по сходству текста.',
        inputSchema: {
            type: 'object',
            properties: {
                type: {
                    type: 'string',
                    enum: ['authors', 'posts', 'all'],
                    description: 'Что искать (по умолчанию all)'
                },
                threshold: { type: 'number', description: 'Порог сходства 0.5..1 (по умолчанию 0.9)' },
                limit: { type: 'integer', description: 'Максимум пар каждого вида, 1..200 (по умолчанию 50)' }
            }
        }
    },
    {
        name: 'add_author',
        description: 'Добавляет нового автора в библиотеку.',
        inputSchema: {
            type: 'object',
            properties: {
                lastName: { type: 'string' },
                firstName: { type: 'string' },
                surName: { type: 'string' },
                birthYear: { type: 'integer' },
                deathYear: { type: 'integer' }
            },
            required: ['lastName']
        }
    },
    {
        name: 'add_poem',
        description: 'Добавляет произведение существующему автору.',
        inputSchema: {
            type: 'object',
            properties: {
                ...AUTHOR_REFERENCE_PROPERTIES,
                title: { type: 'string' },
                content: { type: 'string', description: 'Простой текст произведения' },
                content_html: { type: 'string', description: 'HTML-разметка, если произведение в HTML-режиме' },
                year: { type: 'integer' },
                epigraph: { type: 'string', description: 'Необязательный эпиграф перед текстом произведения' },
                note: { type: 'string', description: 'Заметка или контекст' },
                tags: { type: 'array', items: { type: 'string' } },
                links: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            title: { type: 'string' },
                            url: { type: 'string' }
                        },
                        required: ['url']
                    }
                }
            },
            required: ['title']
        }
    },
    {
        name: 'update_author',
        description: 'Обновляет поля существующего автора.',
        inputSchema: {
            type: 'object',
            properties: {
                ...AUTHOR_REFERENCE_PROPERTIES,
                lastName: { type: 'string' },
                firstName: { type: 'string' },
                surName: { type: 'string' },
                birthYear: { type: ['integer', 'null'] },
                deathYear: { type: ['integer', 'null'] }
            }
        }
    },
    {
        name: 'update_poem',
        description: 'Обновляет произведение: текст, HTML, название, год, эпиграф, заметки, ссылки и теги. '
            + 'Передача content без content_html переводит произведение в простой текст.',
        inputSchema: {
            type: 'object',
            properties: {
                post_id: { type: 'string' },
                title: { type: 'string' },
                content: { type: 'string', description: 'Простой текст; очищает content_html' },
                content_html: { type: 'string', description: 'HTML-разметка; пустая строка очищает её' },
                year: { type: ['integer', 'null'] },
                epigraph: { type: 'string' },
                note: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' }, description: 'Полный новый список тегов' },
                links: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            title: { type: 'string' },
                            url: { type: 'string' }
                        },
                        required: ['url']
                    }
                }
            },
            required: ['post_id']
        }
    },
    {
        name: 'delete_poem',
        description: 'Удаляет произведение по ID. Возвращает удалённые данные.',
        inputSchema: {
            type: 'object',
            properties: {
                post_id: { type: 'string' }
            },
            required: ['post_id']
        }
    },
    {
        name: 'delete_author',
        description: 'Удаляет автора. Если у него есть произведения, требуется confirm: true.',
        inputSchema: {
            type: 'object',
            properties: {
                ...AUTHOR_REFERENCE_PROPERTIES,
                confirm: { type: 'boolean', description: 'Подтверждение каскадного удаления произведений' }
            }
        }
    },
    {
        name: 'update_tags',
        description: 'Добавляет и удаляет теги произведения, не трогая остальные.',
        inputSchema: {
            type: 'object',
            properties: {
                post_id: { type: 'string' },
                add: { type: 'array', items: { type: 'string' } },
                remove: { type: 'array', items: { type: 'string' } }
            },
            required: ['post_id']
        }
    },
    {
        name: 'set_bookmark',
        description: 'Ставит или снимает закладку произведения.',
        inputSchema: {
            type: 'object',
            properties: {
                post_id: { type: 'string' },
                bookmarked: { type: 'boolean' }
            },
            required: ['post_id', 'bookmarked']
        }
    },
    {
        name: 'append_translation',
        description: 'Дописывает перевод к простому тексту произведения через пустую строку. '
            + 'Для произведений с HTML вернёт ошибку.',
        inputSchema: {
            type: 'object',
            properties: {
                post_id: { type: 'string' },
                text: { type: 'string', description: 'Текст перевода' },
                separator: { type: 'string', description: 'Разделитель, по умолчанию два перевода строки' }
            },
            required: ['post_id', 'text']
        }
    },
    {
        name: 'validate_library',
        description: 'Проверяет структуру библиотеки и возвращает список проблем. Только чтение.',
        inputSchema: {
            type: 'object',
            properties: {
                limit: { type: 'integer', description: 'Максимум проблем в ответе (по умолчанию 100)' }
            }
        }
    },
    {
        name: 'create_backup',
        description: 'Создаёт внеплановый снимок основного файла с временем в имени.',
        inputSchema: { type: 'object', properties: {} }
    }
];

/* ==========================================================================
   Вспомогательные функции инструментов
   ========================================================================== */

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

/** Сохраняет библиотеку или выбрасывает ToolError. */
async function saveOrThrow(library, context) {
    try {
        await persistLibrary(PROJECT_ROOT, library, { modifiedBy: 'agent' });
    } catch (error) {
        logMessage(`${context}: ошибка сохранения библиотеки: ${error.message}`);
        throw new ToolError('Не удалось сохранить библиотеку.', 500);
    }
}

/** Находит ровно одного автора или объясняет, что именно не так. */
function requireAuthor(library, args) {
    if (!args.author_id && !args.author_query) {
        throw new ToolError('Укажите author_id или author_query.');
    }

    const { matches, exact } = resolveAuthors(library, {
        authorId: args.author_id,
        authorQuery: args.author_query
    });

    if (exact) return exact;
    if (matches.length === 0) {
        throw new ToolError('Автор не найден.', 404);
    }

    const candidates = matches
        .slice(0, 10)
        .map(author => `${author.id} — ${authorFullName(author) || '(без имени)'}`)
        .join('; ');
    throw new ToolError(`Найдено несколько авторов: ${candidates}. Уточните author_id.`, 409);
}

/** Находит произведение или выбрасывает 404. */
function requirePost(library, postId) {
    const found = postId ? findPost(library, String(postId)) : null;
    if (!found) {
        throw new ToolError('Произведение не найдено.', 404);
    }
    return found;
}

/** Приводит год к целому числу или null. */
function normalizeYear(value, fieldName) {
    if (value === null) return null;
    if (typeof value === 'string' && value.trim() === '') return null;
    const number = Number(value);
    if (!Number.isFinite(number) || !Number.isInteger(number)) {
        throw new ToolError(`${fieldName} должен быть целым числом или null.`);
    }
    if (number < 0 || number > 3000) {
        throw new ToolError(`${fieldName} вне допустимого диапазона.`);
    }
    return number;
}

/** Проверяет и нормализует массив ссылок. */
function normalizeLinks(value) {
    if (!Array.isArray(value)) {
        throw new ToolError('links должен быть массивом объектов { title, url }.');
    }
    if (value.length > 100) {
        throw new ToolError('Слишком много ссылок: максимум 100.');
    }
    return value.map(item => {
        const url = String(item?.url ?? '').trim();
        if (!url) {
            throw new ToolError('У каждой ссылки должен быть непустой url.');
        }
        return { title: String(item?.title ?? '').trim(), url };
    });
}

/** Проверяет массив тегов. */
function normalizeTagList(value, fieldName) {
    if (!Array.isArray(value)) {
        throw new ToolError(`${fieldName} должен быть массивом строк.`);
    }
    if (value.length > 100) {
        throw new ToolError('Слишком много тегов: максимум 100.');
    }
    return value;
}

/** Уникальный ID с учётом уже занятых во всей библиотеке. */
function collectTakenIds(library) {
    const taken = new Set();
    for (const author of library.authors || []) {
        if (author.id) taken.add(author.id);
        for (const post of author.posts || []) {
            if (post.id) taken.add(post.id);
        }
    }
    return taken;
}

/** Короткая карточка произведения для списков. */
function postSummary(author, post) {
    return {
        post_id: post.id ?? null,
        author_id: author.id ?? null,
        author: authorName(author),
        title: post.title ?? '',
        year: post.year ?? null,
        tags: getPostTags(post),
        bookmarked: Boolean(post.bookmarked)
    };
}

function authorProfile(author, { includePosts = true } = {}) {
    const posts = author.posts || [];
    const profile = {
        author_id: author.id ?? null,
        name: authorName(author),
        full_name: authorFullName(author),
        last_name: author.lastName ?? '',
        first_name: author.firstName ?? '',
        sur_name: author.surName ?? '',
        birth_year: author.birthYear ?? null,
        death_year: author.deathYear ?? null,
        has_photo: Boolean(author.photo),
        posts_count: posts.length,
        bookmarked_count: posts.filter(post => post.bookmarked).length
    };
    if (includePosts) {
        profile.posts = posts.map(post => postSummary(author, post));
    }
    return profile;
}

/* ==========================================================================
   Обработчики инструментов
   ========================================================================== */

async function toolGetLibraryStats({ library, source }) {
    let postsCount = 0;
    let taggedPosts = 0;
    let bookmarkedPosts = 0;
    let postsWithNote = 0;
    let postsWithLinks = 0;
    let postsWithHtml = 0;
    let yearFrom = null;
    let yearTo = null;

    for (const author of library.authors || []) {
        for (const post of author.posts || []) {
            postsCount += 1;
            if (getPostTags(post).length > 0) taggedPosts += 1;
            if (post.bookmarked) bookmarkedPosts += 1;
            if (post.note) postsWithNote += 1;
            if (Array.isArray(post.links) && post.links.length > 0) postsWithLinks += 1;
            if (post.contentHtml) postsWithHtml += 1;

            const year = toFiniteNumber(post.year);
            if (year !== null) {
                yearFrom = yearFrom === null ? year : Math.min(yearFrom, year);
                yearTo = yearTo === null ? year : Math.max(yearTo, year);
            }
        }
    }

    const tagCounts = getPostTagCounts(library);

    return {
        current_file: source.filePath || 'Файлы не найдены (будет создан новый)',
        source: source.source,
        meta: library.meta || {},
        counts: {
            authors: (library.authors || []).length,
            posts: postsCount,
            unique_tags: tagCounts.tags.length,
            tagged_posts: taggedPosts,
            untagged_posts: tagCounts.withoutTags,
            bookmarked_posts: bookmarkedPosts,
            posts_with_note: postsWithNote,
            posts_with_links: postsWithLinks,
            posts_with_html: postsWithHtml
        },
        years: { from: yearFrom, to: yearTo },
        top_tags: [...tagCounts.tags].sort((a, b) => b.count - a.count).slice(0, 10)
    };
}

async function toolListAuthors({ library }) {
    return (library.authors || []).map(author => ({
        id: author.id || '',
        name: authorName(author),
        posts_count: (author.posts || []).length
    }));
}

async function toolGetAuthor({ library, args }) {
    const author = requireAuthor(library, args);
    return authorProfile(author, { includePosts: args.include_posts !== false });
}

async function toolSearchPoems({ library, args }) {
    return searchPosts(library, {
        query: args.query,
        author: args.author,
        tag: args.tag,
        bookmarked: args.bookmarked,
        yearFrom: args.year_from,
        yearTo: args.year_to,
        limit: args.limit,
        offset: args.offset
    });
}

async function toolGetPoem({ library, args }) {
    const { author, post } = requirePost(library, args.post_id);
    return {
        ...post,
        author_id: author.id ?? null,
        author_name: authorName(author)
    };
}

async function toolListTags({ library }) {
    const { tags, withoutTags, totalPosts } = getPostTagCounts(library);
    return { tags, without_tags: withoutTags, total_posts: totalPosts };
}

async function toolListBookmarked({ library, args }) {
    const limit = clampInteger(args.limit, 1, 200, 50);
    const offset = clampInteger(args.offset, 0, Number.MAX_SAFE_INTEGER, 0);
    const items = [];

    for (const author of library.authors || []) {
        for (const post of author.posts || []) {
            if (post.bookmarked) items.push(postSummary(author, post));
        }
    }

    return {
        total: items.length,
        offset,
        limit,
        items: items.slice(offset, offset + limit)
    };
}

async function toolFindDuplicates({ library, args }) {
    const type = args.type || 'all';
    if (!['authors', 'posts', 'all'].includes(type)) {
        throw new ToolError('type должен быть authors, posts или all.');
    }

    const threshold = Number.isFinite(Number(args.threshold))
        ? Math.min(1, Math.max(0.5, Number(args.threshold)))
        : 0.9;
    const limit = clampInteger(args.limit, 1, 200, 50);
    const authors = library.authors || [];

    const result = { threshold };
    if (type === 'authors' || type === 'all') {
        const pairs = detectAuthorDuplicates(authors, { threshold });
        result.authors = { total: pairs.length, pairs: pairs.slice(0, limit) };
    }
    if (type === 'posts' || type === 'all') {
        const pairs = detectPostDuplicates(authors, { threshold });
        result.posts = { total: pairs.length, pairs: pairs.slice(0, limit) };
    }
    return result;
}

async function toolAddAuthor({ library, args }) {
    const lastName = String(args.lastName ?? '').trim();
    if (!lastName) throw new ToolError('lastName обязателен.');

    const newAuthor = {
        id: uniqueId('author_', collectTakenIds(library)),
        lastName,
        firstName: String(args.firstName ?? '').trim(),
        surName: String(args.surName ?? '').trim(),
        birthYear: hasOwn(args, 'birthYear') ? normalizeYear(args.birthYear, 'birthYear') : null,
        deathYear: hasOwn(args, 'deathYear') ? normalizeYear(args.deathYear, 'deathYear') : null,
        photo: '',
        posts: []
    };

    library.authors = library.authors || [];
    library.authors.push(newAuthor);
    await saveOrThrow(library, 'add_author');

    logMessage(`add_author: Добавлен автор '${authorFullName(newAuthor)}' (ID: ${newAuthor.id})`);
    return { status: 'success', author_id: newAuthor.id };
}

async function toolAddPoem({ library, args }) {
    const author = requireAuthor(library, args);
    const title = String(args.title ?? '').trim();
    if (!title) throw new ToolError('title обязателен.');
    if (typeof args.content !== 'string' && typeof args.content_html !== 'string') {
        throw new ToolError('Нужен content или content_html.');
    }

    const newPost = {
        id: uniqueId('post_', collectTakenIds(library)),
        authorId: author.id ?? null,
        title,
        content: '',
        year: hasOwn(args, 'year') ? normalizeYear(args.year, 'year') : null,
        epigraph: String(args.epigraph ?? ''),
        note: String(args.note ?? ''),
        links: hasOwn(args, 'links') ? normalizeLinks(args.links) : []
    };

    if (typeof args.content_html === 'string' && args.content_html.trim()) {
        newPost.contentHtml = args.content_html;
        newPost.content = typeof args.content === 'string'
            ? args.content
            : stripHtml(args.content_html);
    } else {
        newPost.content = String(args.content ?? '');
    }

    if (hasOwn(args, 'tags')) {
        const tags = applyTagChanges(newPost, { add: normalizeTagList(args.tags, 'tags') });
        if (tags.tags.length > 0) newPost.tags = tags.tags;
    }

    author.posts = author.posts || [];
    author.posts.push(newPost);
    await saveOrThrow(library, 'add_poem');

    logMessage(`add_poem: Добавлено произведение '${newPost.title}' автору '${authorFullName(author)}' (ID: ${newPost.id})`);
    return { status: 'success', post_id: newPost.id, author_id: author.id ?? null };
}

async function toolUpdateAuthor({ library, args }) {
    const author = requireAuthor(library, args);
    const fields = ['lastName', 'firstName', 'surName', 'birthYear', 'deathYear'];
    const updated = fields.filter(field => hasOwn(args, field));

    if (updated.length === 0) {
        throw new ToolError(`Укажите хотя бы одно поле: ${fields.join(', ')}.`);
    }

    if (hasOwn(args, 'lastName')) {
        const lastName = String(args.lastName ?? '').trim();
        if (!lastName) throw new ToolError('lastName не может быть пустым.');
        author.lastName = lastName;
    }
    if (hasOwn(args, 'firstName')) author.firstName = String(args.firstName ?? '').trim();
    if (hasOwn(args, 'surName')) author.surName = String(args.surName ?? '').trim();
    if (hasOwn(args, 'birthYear')) author.birthYear = normalizeYear(args.birthYear, 'birthYear');
    if (hasOwn(args, 'deathYear')) author.deathYear = normalizeYear(args.deathYear, 'deathYear');

    await saveOrThrow(library, 'update_author');
    logMessage(`update_author: Обновлён автор '${authorFullName(author)}' (ID: ${author.id})`);
    return { status: 'success', ...authorProfile(author, { includePosts: false }), updated_fields: updated };
}

async function toolUpdatePoem({ library, args }) {
    const { author, post } = requirePost(library, args.post_id);
    const fields = ['title', 'content', 'content_html', 'year', 'epigraph', 'note', 'links', 'tags'];
    const updated = fields.filter(field => hasOwn(args, field));

    if (updated.length === 0) {
        throw new ToolError(`Укажите хотя бы одно поле: ${fields.join(', ')}.`);
    }

    const hasContent = hasOwn(args, 'content');
    const hasHtml = hasOwn(args, 'content_html');

    if (hasHtml) {
        const html = args.content_html === null ? '' : String(args.content_html).trim();
        if (html) {
            post.contentHtml = html;
            // Текстовая версия должна соответствовать HTML: её читают поиск и EPUB.
            if (!hasContent) post.content = stripHtml(html);
        } else {
            delete post.contentHtml;
        }
    }

    if (hasContent) {
        post.content = String(args.content ?? '');
        // Если задан только простой текст, старая HTML-разметка становится неактуальной:
        // интерфейс показывает contentHtml раньше content.
        if (!hasHtml) delete post.contentHtml;
    }

    if (hasOwn(args, 'title')) post.title = String(args.title ?? '');
    if (hasOwn(args, 'year')) post.year = normalizeYear(args.year, 'year');
    if (hasOwn(args, 'epigraph')) post.epigraph = String(args.epigraph ?? '');
    if (hasOwn(args, 'note')) post.note = String(args.note ?? '');
    if (hasOwn(args, 'links')) post.links = normalizeLinks(args.links);
    if (hasOwn(args, 'tags')) {
        const tags = applyTagChanges(post, {
            add: normalizeTagList(args.tags, 'tags'),
            remove: getPostTags(post).filter(tag => !args.tags.some(
                next => String(next).trim().replace(/^#+/, '').toLowerCase() === tag.toLowerCase()
            ))
        });
        if (tags.tags.length > 0) post.tags = tags.tags;
        else delete post.tags;
    }

    await saveOrThrow(library, 'update_poem');
    logMessage(`update_poem: Обновлено произведение '${post.title}' автора '${authorFullName(author)}' (ID: ${post.id})`);
    return {
        status: 'success',
        post_id: post.id ?? null,
        updated_fields: updated,
        has_html: Boolean(post.contentHtml)
    };
}

async function toolDeletePoem({ library, args }) {
    const { author, post } = requirePost(library, args.post_id);
    const deleted = {
        post_id: post.id ?? null,
        title: post.title ?? '',
        author_id: author.id ?? null,
        author: authorFullName(author)
    };

    author.posts = (author.posts || []).filter(item => item !== post);
    await saveOrThrow(library, 'delete_poem');

    logMessage(`delete_poem: Удалено произведение '${deleted.title}' (ID: ${deleted.post_id}) автора '${deleted.author}'`);
    return { status: 'success', deleted };
}

async function toolDeleteAuthor({ library, args }) {
    const author = requireAuthor(library, args);
    const postsCount = (author.posts || []).length;

    if (postsCount > 0 && args.confirm !== true) {
        throw new ToolError(
            `У автора ${postsCount} произведени(й). Передайте confirm: true для удаления вместе с ними.`,
            409
        );
    }

    const deleted = {
        author_id: author.id ?? null,
        name: authorFullName(author),
        posts_count: postsCount
    };

    library.authors = (library.authors || []).filter(item => item !== author);
    await saveOrThrow(library, 'delete_author');

    logMessage(`delete_author: Удалён автор '${deleted.name}' (ID: ${deleted.author_id}), произведений: ${postsCount}`);
    return { status: 'success', deleted };
}

async function toolUpdateTags({ library, args }) {
    const { post } = requirePost(library, args.post_id);
    const add = hasOwn(args, 'add') ? normalizeTagList(args.add, 'add') : [];
    const remove = hasOwn(args, 'remove') ? normalizeTagList(args.remove, 'remove') : [];
    if (add.length === 0 && remove.length === 0) {
        throw new ToolError('Укажите add и/или remove.');
    }

    const result = applyTagChanges(post, { add, remove });
    if (result.changed) {
        if (result.tags.length > 0) post.tags = result.tags;
        else delete post.tags;
        await saveOrThrow(library, 'update_tags');
    }

    logMessage(`update_tags: ${result.changed ? 'Обновлены' : 'Без изменений'} теги произведения (ID: ${post.id})`);
    return {
        status: 'success',
        post_id: post.id ?? null,
        tags: result.tags,
        changed: result.changed
    };
}

async function toolSetBookmark({ library, args }) {
    const { post } = requirePost(library, args.post_id);
    if (typeof args.bookmarked !== 'boolean') {
        throw new ToolError('bookmarked должен быть boolean.');
    }

    if (args.bookmarked) post.bookmarked = true;
    else delete post.bookmarked;

    await saveOrThrow(library, 'set_bookmark');
    logMessage(`set_bookmark: Закладка ${args.bookmarked ? 'поставлена' : 'снята'} (ID: ${post.id})`);
    return { status: 'success', post_id: post.id ?? null, bookmarked: args.bookmarked };
}

async function toolAppendTranslation({ library, args }) {
    const { post } = requirePost(library, args.post_id);
    const text = String(args.text ?? '').trim();
    if (!text) throw new ToolError('text обязателен.');
    if (post.contentHtml && String(post.contentHtml).trim()) {
        throw new ToolError(
            'У произведения есть HTML-разметка. Добавьте перевод через update_poem с content_html, '
            + 'иначе он не отобразится в интерфейсе.',
            409
        );
    }

    const separator = hasOwn(args, 'separator') ? String(args.separator) : '\n\n';
    const current = String(post.content ?? '').trimEnd();
    if (current.endsWith(text)) {
        return { status: 'unchanged', post_id: post.id ?? null, reason: 'Перевод уже добавлен.' };
    }

    post.content = current ? `${current}${separator}${text}` : text;
    await saveOrThrow(library, 'append_translation');

    logMessage(`append_translation: Добавлен перевод к произведению '${post.title ?? ''}' (ID: ${post.id})`);
    return {
        status: 'success',
        post_id: post.id ?? null,
        content_length: Array.from(post.content).length
    };
}

async function toolValidateLibrary({ library, source, args }) {
    const limit = clampInteger(args.limit, 1, 500, 100);
    const report = validateLibrary(library, { limit });
    return {
        ...report,
        current_file: source.filePath || null,
        source: source.source
    };
}

async function toolCreateBackup() {
    try {
        const { fileName } = await createSnapshot(PROJECT_ROOT);
        logMessage(`create_backup: Создан снимок ${fileName}`);
        return { status: 'success', file: fileName };
    } catch (error) {
        logMessage(`create_backup: Ошибка - ${error.message}`);
        throw new ToolError(`Не удалось создать снимок: ${error.message}`, 409);
    }
}

const HANDLERS = {
    get_library_stats: toolGetLibraryStats,
    list_authors: toolListAuthors,
    get_author: toolGetAuthor,
    search_poems: toolSearchPoems,
    get_poem: toolGetPoem,
    list_tags: toolListTags,
    list_bookmarked: toolListBookmarked,
    find_duplicates: toolFindDuplicates,
    add_author: toolAddAuthor,
    add_poem: toolAddPoem,
    update_author: toolUpdateAuthor,
    update_poem: toolUpdatePoem,
    delete_poem: toolDeletePoem,
    delete_author: toolDeleteAuthor,
    update_tags: toolUpdateTags,
    set_bookmark: toolSetBookmark,
    append_translation: toolAppendTranslation,
    validate_library: toolValidateLibrary,
    create_backup: toolCreateBackup
};

/* ==========================================================================
   Обработка запросов
   ========================================================================== */

async function handleToolCall(id, params) {
    const toolName = params?.name || '';
    const args = params?.arguments || {};
    logMessage(`JSON-RPC: Вызов инструмента '${toolName}' | Аргументы: ${describeArgs(args)}`);

    const handler = HANDLERS[toolName];
    if (!handler) {
        logMessage(`tools/call: Неизвестный инструмент '${toolName}'`);
        sendError(id, -32601, 'Инструмент не найден');
        return;
    }

    try {
        const source = await findLibrarySource(PROJECT_ROOT);
        const result = await handler({ id, args, library: source.data, source });
        if (result !== undefined) sendToolResult(id, result);
    } catch (error) {
        if (error instanceof ToolError) {
            logMessage(`${toolName}: ${error.message}`);
            sendError(id, error.code, error.message);
            return;
        }
        logMessage(`${toolName}: внутренняя ошибка: ${error.message}`);
        sendError(id, -32603, `Внутренняя ошибка: ${error.message}`);
    }
}

async function handleMessage(line) {
    let request;
    try {
        request = JSON.parse(line);
    } catch {
        logMessage('JSON-RPC: Получена строка, которая не является корректным JSON');
        return;
    }

    if (!request || typeof request !== 'object' || typeof request.method !== 'string') {
        return;
    }

    const id = request.id ?? null;
    const method = request.method;

    switch (method) {
        case 'initialize':
            logMessage('JSON-RPC: Получен запрос initialize');
            sendResponse(id, {
                protocolVersion: PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: 'poetic-shelf-mcp-server', version: '1.1.0' }
            });
            return;

        case 'notifications/initialized':
            return;

        case 'ping':
            if (id !== null) sendResponse(id, {});
            return;

        case 'tools/list':
            logMessage('JSON-RPC: Получен запрос tools/list');
            sendResponse(id, { tools: TOOLS });
            return;

        case 'tools/call':
            await handleToolCall(id, request.params || {});
            return;

        default:
            logMessage(`JSON-RPC: Неизвестный метод '${method}'`);
            if (id !== null) sendError(id, -32601, 'Метод не найден');
    }
}

async function main() {
    const input = readline.createInterface({
        input: process.stdin,
        crlfDelay: Infinity,
        terminal: false
    });

    for await (const line of input) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
            await handleMessage(trimmed);
        } catch (error) {
            // Один неудачный запрос не должен останавливать MCP-сервер.
            logMessage(`Ошибка обработки запроса: ${error.message}`);
            process.stderr.write(`Ошибка обработки запроса: ${error.message}\n`);
        }
    }
}

main().catch(error => {
    logMessage(`Критическая ошибка MCP-сервера: ${error.message}`);
    process.stderr.write(`Критическая ошибка MCP-сервера: ${error.message}\n`);
    process.exitCode = 1;
});
