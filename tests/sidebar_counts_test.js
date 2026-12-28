'use strict';

/**
 * Тесты подсчёта авторов и произведений в левом сайдбаре.
 * Проверяют реальный код assets/ui.js и assets/store.js в node:vm, без DOM.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const KEYS_PATH = path.join(__dirname, '..', 'assets', 'storage-keys.js');
const STORE_PATH = path.join(__dirname, '..', 'assets', 'store.js');
const UI_PATH = path.join(__dirname, '..', 'assets', 'ui.js');

function makeAuthors() {
    const pushkinPosts = [{ id: 'p_anchar', title: 'Анчар', content: 'В пустыне чахлой и скупой', tags: ['природа'] }];
    for (let i = 2; i <= 32; i++) {
        pushkinPosts.push({ id: `p_${i}`, title: `Стихотворение ${i}`, content: 'Текст', tags: i === 2 ? ['природа'] : [] });
    }
    return [
        { id: 'a_pushkin', lastName: 'Пушкин', firstName: 'Александр', posts: pushkinPosts },
        { id: 'a_tyutchev', lastName: 'Тютчев', firstName: 'Фёдор', posts: [{ id: 'p_zima', title: 'Зима', content: 'Мороз', tags: [] }] }
    ];
}

function createEnvironment() {
    const sandbox = {
        window: {},
        document: { getElementById: () => ({ addEventListener() {} }) },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        $: () => ({}),
        bootstrap: { Modal: class {} }
    };
    vm.createContext(sandbox);
    for (const file of [KEYS_PATH, STORE_PATH, UI_PATH]) {
        vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
    }
    vm.runInContext('globalThis.PoemUI = PoemUI; globalThis.PoemStore = PoemStore;', sandbox);

    const store = new sandbox.PoemStore();
    store.data = { authors: makeAuthors() };
    sandbox.app = { store };

    return { ui: new sandbox.PoemUI(), store };
}

function sidebarCounts(ui, store, query = '', tag = '') {
    store.selectedPostTag = tag;
    const authors = store.getAuthors(query);
    const items = ui.getSidebarAuthorItems(authors, query.toLowerCase().trim());
    return {
        authorsCount: authors.length,
        postsCount: items.reduce((sum, item) => sum + item.postsCount, 0),
        badges: [...items].map(item => item.postsCount)
    };
}

test('без поиска считаются все произведения всех авторов', () => {
    const { ui, store } = createEnvironment();
    assert.deepEqual(sidebarCounts(ui, store), {
        authorsCount: 2,
        postsCount: 33,
        badges: [32, 1]
    });
});

test('поиск по тексту считает только найденные произведения', () => {
    const { ui, store } = createEnvironment();
    assert.deepEqual(sidebarCounts(ui, store, 'Анчар'), {
        authorsCount: 1,
        postsCount: 1,
        badges: [1]
    });
});

test('поиск по ФИО без совпадений в текстах даёт 0 произведений', () => {
    const { ui, store } = createEnvironment();
    assert.deepEqual(sidebarCounts(ui, store, 'Пушкин'), {
        authorsCount: 1,
        postsCount: 0,
        badges: [0]
    });
});

test('поиск по имени нескольких авторов считает только совпадения в их произведениях', () => {
    const { ui, store } = createEnvironment();
    store.data.authors = [
        { id: 'a1', lastName: 'Аксенов', firstName: 'Василий', posts: [{ id: 'p1', title: 'Стих', content: 'Текст' }] },
        { id: 'a2', lastName: 'Пушкин', firstName: 'Василий', posts: [{ id: 'p2', title: 'Стих', content: 'Текст' }] }
    ];
    assert.deepEqual(sidebarCounts(ui, store, 'Василий'), {
        authorsCount: 2,
        postsCount: 0,
        badges: [0, 0]
    });
});

test('фильтр по тегу считает только произведения с этим тегом', () => {
    const { ui, store } = createEnvironment();
    assert.deepEqual(sidebarCounts(ui, store, '', 'природа'), {
        authorsCount: 1,
        postsCount: 2,
        badges: [2]
    });
});

test('поиск вместе с фильтром по тегу считает пересечение', () => {
    const { ui, store } = createEnvironment();
    assert.deepEqual(sidebarCounts(ui, store, 'Анчар', 'природа'), {
        authorsCount: 1,
        postsCount: 1,
        badges: [1]
    });
});
