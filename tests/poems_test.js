'use strict';

/**
 * Тесты чистых операций над библиотекой (lib/poems.js).
 *
 * Часть проверок сверяет поведение с браузерными реализациями:
 * isPostMatch/isAuthorMatch из assets/store.js и расчёт сходства
 * из assets/DuplicateDetector.js. Так MCP и интерфейс не разъезжаются.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const poems = require('../lib/poems');

const STORE_FILE = path.join(__dirname, '..', 'assets', 'store.js');
const DETECTOR_FILE = path.join(__dirname, '..', 'assets', 'DuplicateDetector.js');

function loadStoreHelpers() {
    const source = fs.readFileSync(STORE_FILE, 'utf8');
    const sandbox = { window: {}, document: {} };
    vm.createContext(sandbox);
    return vm.runInContext(source + '\n;({ isAuthorMatch, isPostMatch });', sandbox, { filename: STORE_FILE });
}

function loadDetector() {
    const source = fs.readFileSync(DETECTOR_FILE, 'utf8');
    const sandbox = { window: {}, document: {}, setTimeout };
    vm.createContext(sandbox);
    return vm.runInContext(source + '\n;({ DuplicateDetector });', sandbox, { filename: DETECTOR_FILE }).DuplicateDetector;
}

const { isAuthorMatch: browserAuthorMatch, isPostMatch: browserPostMatch } = loadStoreHelpers();
const DuplicateDetector = loadDetector();

const SAMPLE_POST = {
    title: 'Зимнее утро',
    content: 'Мороз и солнце',
    contentHtml: '<p>Мороз и <b>солнце</b></p>',
    note: 'черновик'
};

test('isPostMatch совпадает с браузерной реализацией по всем полям', () => {
    for (const query of ['', 'зим', 'солнце', 'html', 'черновик', 'нет-такого']) {
        assert.equal(
            poems.isPostMatch(SAMPLE_POST, query),
            browserPostMatch(SAMPLE_POST, query),
            `запрос: ${query}`
        );
    }
});

test('isAuthorMatch совпадает с браузерной реализацией', () => {
    const author = { lastName: 'Тютчев', firstName: 'Фёдор', surName: 'Иванович' };
    for (const query of ['тютчев', 'фёдор', 'иванович', 'пушкин']) {
        assert.equal(
            poems.isAuthorMatch(author, query),
            browserAuthorMatch(author, query),
            `запрос: ${query}`
        );
    }
});

test('calculateSimilarity совпадает с DuplicateDetector', () => {
    const detector = new DuplicateDetector({ threshold: 0.9 });
    const pairs = [
        ['Мороз и солнце', 'Мороз и солнце'],
        ['Мороз и солнце', 'Мороз и солнце!'],
        ['Мороз и солнце', 'Весна идёт'],
        ['', ''],
        ['Ёжик', 'ежик']
    ];
    for (const [a, b] of pairs) {
        assert.equal(
            poems.calculateSimilarity(a, b, 0.9),
            detector.calculateSimilarity(a, b),
            `${a} / ${b}`
        );
    }
});

test('stripHtml превращает разметку в текст и раскрывает сущности', () => {
    assert.equal(
        poems.stripHtml('<p>Привет<br>мир</p>'),
        'Привет\nмир'
    );
    assert.equal(
        poems.stripHtml('<div>a &amp; b&nbsp;c</div>'),
        'a & b c'
    );
    assert.equal(poems.stripHtml(''), '');
    assert.equal(poems.stripHtml(null), '');
});

test('getPostTags отбрасывает нестроковые и пустые значения', () => {
    assert.deepEqual(poems.getPostTags({ tags: ['a', ' ', 42, null, 'b'] }), ['a', 'b']);
    assert.deepEqual(poems.getPostTags({}), []);
    assert.deepEqual(poems.getPostTags({ tags: 'строка' }), []);
});

test('cleanTag убирает решётку и ограничивает длину', () => {
    assert.equal(poems.cleanTag('  ##любовь '), 'любовь');
    assert.equal(poems.cleanTag('#'), '');
    assert.equal(poems.cleanTag('x'.repeat(50)).length, 40);
});

test('applyTagChanges не создаёт дубликатов в другом регистре', () => {
    const post = { tags: ['Весна', 'природа'] };

    const added = poems.applyTagChanges(post, { add: ['весна', '#новая'] });
    assert.deepEqual(added.tags, ['Весна', 'природа', 'новая']);
    assert.equal(added.changed, true);

    const removed = poems.applyTagChanges({ tags: ['Весна'] }, { remove: ['ВЕСНА'] });
    assert.deepEqual(removed.tags, []);
    assert.equal(removed.changed, true);

    const unchanged = poems.applyTagChanges({ tags: ['Весна'] }, { add: ['весна'] });
    assert.equal(unchanged.changed, false);
});

test('getPostTagCounts сортирует теги и считает произведения без тегов', () => {
    const library = {
        authors: [
            { posts: [{ tags: ['б', 'а'] }, { tags: [] }, { tags: ['а'] }] },
            { posts: [{ tags: ['в'] }] }
        ]
    };
    assert.deepEqual(poems.getPostTagCounts(library), {
        tags: [{ tag: 'а', count: 2 }, { tag: 'б', count: 1 }, { tag: 'в', count: 1 }],
        withoutTags: 1,
        totalPosts: 4
    });
});

test('uniqueId добавляет суффикс при совпадении', () => {
    const taken = new Set([`author_${Date.now()}`]);
    const id = poems.uniqueId('author_', taken);
    assert.match(id, /^author_\d+_1$/);
});

const SEARCH_LIBRARY = {
    authors: [
        {
            id: 'a1',
            lastName: 'Тютчев',
            firstName: 'Фёдор',
            posts: [
                { id: 'p1', title: 'Весна', content: 'Весна идёт', year: 1830, tags: ['весна'], bookmarked: true },
                { id: 'p2', title: 'HTML', content: '', contentHtml: '<b>разметка</b>', year: null, tags: [] }
            ]
        },
        {
            id: 'a2',
            lastName: 'Пушкин',
            firstName: 'Александр',
            posts: [
                { id: 'p3', title: 'Зима', content: 'Мороз', year: 1829, note: 'утро', tags: ['зима'] }
            ]
        }
    ]
};

test('searchPosts фильтрует по автору, тегу, закладке и годам', () => {
    assert.deepEqual(ids(poems.searchPosts(SEARCH_LIBRARY, { author: 'тютчев' })), ['p1', 'p2']);
    assert.deepEqual(ids(poems.searchPosts(SEARCH_LIBRARY, { tag: 'ВЕСНА' })), ['p1']);
    assert.deepEqual(ids(poems.searchPosts(SEARCH_LIBRARY, { tag: poems.POST_TAG_FILTER_WITHOUT_TAGS })), ['p2']);
    assert.deepEqual(ids(poems.searchPosts(SEARCH_LIBRARY, { bookmarked: true })), ['p1']);
    assert.deepEqual(ids(poems.searchPosts(SEARCH_LIBRARY, { bookmarked: false })), ['p2', 'p3']);
    assert.deepEqual(ids(poems.searchPosts(SEARCH_LIBRARY, { yearFrom: 1830 })), ['p1']);
    assert.deepEqual(ids(poems.searchPosts(SEARCH_LIBRARY, { yearTo: 1829 })), ['p3']);
    assert.deepEqual(ids(poems.searchPosts(SEARCH_LIBRARY, { query: 'утро' })), ['p3']);
    assert.deepEqual(ids(poems.searchPosts(SEARCH_LIBRARY, { query: 'разметка' })), ['p2']);
});

test('searchPosts возвращает total и страницу', () => {
    const result = poems.searchPosts(SEARCH_LIBRARY, { limit: 1, offset: 1 });
    assert.equal(result.total, 3);
    assert.equal(result.limit, 1);
    assert.equal(result.offset, 1);
    assert.deepEqual(ids(result), ['p2']);
});

test('detectPostDuplicates находит одинаковый текст у разных авторов', () => {
    const pairs = poems.detectPostDuplicates(SEARCH_LIBRARY.authors, { threshold: 0.9 });
    assert.equal(pairs.length, 0, 'в примере нет одинаковых текстов');

    const withCopy = {
        authors: [
            { id: 'a1', lastName: 'А', posts: [{ id: 'p1', content: 'Мороз и солнце день чудесный' }] },
            { id: 'a2', lastName: 'Б', posts: [{ id: 'p2', content: 'Мороз и солнце день чудесный' }] }
        ]
    };
    const found = poems.detectPostDuplicates(withCopy.authors, { threshold: 0.9 });
    assert.equal(found.length, 1);
    assert.equal(found[0].similarity, 100);
    assert.equal(found[0].is_same_author, false);
});

test('validateLibrary считает структуру исправной для корректных данных', () => {
    const report = poems.validateLibrary(SEARCH_LIBRARY);
    assert.equal(report.ok, true);
    assert.deepEqual(report.checked, { authors: 2, posts: 3 });
    assert.deepEqual(report.problems, []);
});

test('validateLibrary находит битые поля и дубликаты ID', () => {
    const broken = {
        authors: [
            {
                id: 'a1',
                lastName: '',
                posts: [
                    { id: 'p1', authorId: 'a2', content: '', tags: 'нет', links: [{ title: 'x' }], year: 'давно' },
                    { id: 'p1', content: 'ок' }
                ]
            },
            { id: 'a1', lastName: 'Дубль', posts: 'не-массив' }
        ]
    };
    const report = poems.validateLibrary(broken);
    const codes = report.problems.map(problem => problem.code);
    assert.equal(report.ok, false);
    for (const code of [
        'author_without_last_name',
        'duplicate_author_id',
        'post_author_id_mismatch',
        'empty_post_content',
        'duplicate_post_id',
        'post_tags_not_array',
        'post_link_without_url',
        'post_year_invalid',
        'author_posts_not_array'
    ]) {
        assert.ok(codes.includes(code), `нет проблемы ${code}`);
    }
});

test('validateLibrary ограничивает число проблем', () => {
    const broken = {
        authors: Array.from({ length: 5 }, (_, index) => ({
            id: `a${index}`,
            lastName: 'X',
            posts: [{ id: `p${index}`, content: '' }]
        }))
    };
    const report = poems.validateLibrary(broken, { limit: 2 });
    assert.equal(report.problems.length, 2);
    assert.equal(report.truncated, true);
});

function ids(result) {
    return result.items.map(item => item.post_id);
}
