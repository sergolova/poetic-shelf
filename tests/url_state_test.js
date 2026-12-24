/**
 * ==========================================================================
 * tests/url_state_test.js
 * Тесты parseUrlState() и buildUrlState() из assets/app.js.
 *
 * Эти функции отвечают за то, чтобы поиск, фильтр по тегам, выбранное
 * произведение и открытый YouTube-плеер переживали перезагрузку страницы
 * и передавались по ссылке. Проверяются также старые ссылки с #author=...&post=....
 *
 * Запуск:  npm test
 * ==========================================================================
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_PATH = path.join(__dirname, '..', 'assets', 'app.js');
const source = fs.readFileSync(APP_PATH, 'utf8');

/** Достаёт чистые хелперы URL из app.js без выполнения класса и DOM. */
function loadUrlStateHelpers() {
    const lines = source.split('\n');
    const start = lines.findIndex(l => l.startsWith('const URL_STATE_KEYS'));
    const end = lines.findIndex(l => l.startsWith('class PoemApp'));
    if (start < 0 || end < 0) throw new Error('В app.js не найден блок URL-состояния');

    const code = lines.slice(start, end).join('\n');
    const wrapped = code + '\n;({ parseUrlState, buildUrlState });';
    const sandbox = { URL, URLSearchParams };
    vm.createContext(sandbox);
    return vm.runInContext(wrapped, sandbox, { filename: APP_PATH });
}

const { parseUrlState, buildUrlState } = loadUrlStateHelpers();

/* ==========================================================================
   Разбор адреса
   ========================================================================== */

test('читает поиск, тег, автора, произведение и видео из GET-параметров', () => {
    // Объект из vm-контекста имеет другой прототип, поэтому копируем в хост-объект.
    const state = { ...parseUrlState('http://localhost:3000/?q=%D0%BB%D1%8E%D0%B1%D0%BE%D0%B2%D1%8C&tag=%D0%BB%D0%B8%D1%80%D0%B8%D0%BA%D0%B0&author=author_1&post=post_2&yt=dQw4w9WgXcQ') };
    assert.deepStrictEqual(state, {
        q: 'любовь',
        tag: 'лирика',
        author: 'author_1',
        post: 'post_2',
        yt: 'dQw4w9WgXcQ',
        hasState: true
    });
});

test('читает старый хеш #author=...&post=...', () => {
    const state = parseUrlState('http://localhost:3000/#author=author_7&post=post_9');
    assert.strictEqual(state.author, 'author_7');
    assert.strictEqual(state.post, 'post_9');
    assert.strictEqual(state.hasState, true);
});

test('GET-параметры приоритетнее старого хеша', () => {
    const state = parseUrlState('http://localhost:3000/?post=post_new#author=author_old&post=post_old');
    assert.strictEqual(state.author, 'author_old');
    assert.strictEqual(state.post, 'post_new');
});

test('на обычном адресе hasState равен false', () => {
    const state = parseUrlState('http://localhost:3000/?other=1#section');
    assert.strictEqual(state.hasState, false);
    assert.strictEqual(state.q, null);
    assert.strictEqual(state.tag, null);
    assert.strictEqual(state.post, null);
    assert.strictEqual(state.yt, null);
});

/* ==========================================================================
   Сборка адреса
   ========================================================================== */

test('записывает состояние в GET-параметры и сохраняет чужие параметры и хеш', () => {
    const url = buildUrlState('http://localhost:3000/?keep=1&q=old#section', {
        q: 'весна',
        tag: '__without_tags__',
        author: 'author_1',
        post: 'post_2',
        yt: 'dQw4w9WgXcQ'
    });
    const parsed = new URL(url, 'http://localhost:3000/');
    assert.strictEqual(parsed.searchParams.get('keep'), '1');
    assert.strictEqual(parsed.searchParams.get('q'), 'весна');
    assert.strictEqual(parsed.searchParams.get('tag'), '__without_tags__');
    assert.strictEqual(parsed.searchParams.get('author'), 'author_1');
    assert.strictEqual(parsed.searchParams.get('post'), 'post_2');
    assert.strictEqual(parsed.searchParams.get('yt'), 'dQw4w9WgXcQ');
    assert.strictEqual(parsed.hash, '#section');
});

test('удаляет пустые параметры и переносит состояние из старого хеша в query', () => {
    const url = buildUrlState('http://localhost:3000/?q=old&tag=old#author=author_3&post=post_4&other=x', {
        q: '',
        tag: '',
        author: '',
        post: 'post_4',
        yt: ''
    });
    assert.strictEqual(url, '/?post=post_4#other=x');
});

test('полный круговой проход сохраняет все поля', () => {
    const state = {
        q: 'тихий свет',
        tag: 'любовь',
        author: 'author_10',
        post: 'post_42',
        yt: 'aBcDeFgHiJk'
    };
    const url = buildUrlState('/index.html', state);
    assert.deepStrictEqual({ ...parseUrlState(url) }, { ...state, hasState: true });
});
