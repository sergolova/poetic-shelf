'use strict';

/**
 * Тесты прокси для названий YouTube-видео и каналов:
 * серверная логика lib/youtube-titles.js и клиентский fetchYouTubeTitle из assets/ui.js.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fsSync = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { isValidVideoId, getYouTubeVideoInfo } = require('../lib/youtube-titles');
const KEYS_PATH = path.join(__dirname, '..', 'assets', 'storage-keys.js');
const UI_PATH = path.join(__dirname, '..', 'assets', 'ui.js');

function oembedStub(title, author = '') {
    let calls = 0;
    const fetchImpl = async (url) => {
        calls++;
        assert.match(url, /^https:\/\/www\.youtube\.com\/oembed\?/);
        return { ok: true, json: async () => ({ title, author_name: author }) };
    };
    return { fetchImpl, get calls() { return calls; } };
}

test('isValidVideoId пропускает только 11-символьные идентификаторы YouTube', () => {
    assert.equal(isValidVideoId('10uSoArsh8s'), true);
    assert.equal(isValidVideoId('Kbc2RV_Pabo'), true);
    assert.equal(isValidVideoId('short'), false);
    assert.equal(isValidVideoId('10uSoArsh8s/extra'), false);
    assert.equal(isValidVideoId(''), false);
    assert.equal(isValidVideoId(null), false);
});

test('сервер возвращает название и канал, не сохраняя дисковый кеш', async () => {
    const stub = oembedStub('Анчар', 'Hezerise');
    const first = await getYouTubeVideoInfo('10uSoArsh8s', { fetchImpl: stub.fetchImpl });
    const second = await getYouTubeVideoInfo('10uSoArsh8s', { fetchImpl: stub.fetchImpl });
    assert.deepEqual(first, { title: 'Анчар', author: 'Hezerise' });
    assert.deepEqual(second, { title: 'Анчар', author: 'Hezerise' });
    assert.equal(stub.calls, 2, 'сервер не кеширует, повторно запрашивает oEmbed');
});

test('при недоступной сети возвращается 502', async () => {
    const result = await getYouTubeVideoInfo('10uSoArsh8s', {
        fetchImpl: async () => { throw new Error('network offline'); }
    });
    assert.equal(result.status, 502);
});

test('некорректный videoId отклоняется без обращения к сети', async () => {
    const stub = oembedStub('Анчар', 'Hezerise');
    const result = await getYouTubeVideoInfo('not-an-id', { fetchImpl: stub.fetchImpl });
    assert.equal(result.status, 400);
    assert.equal(stub.calls, 0);
});

function createClientEnv(initialCache = null) {
    const storage = new Map();
    if (initialCache !== null) storage.set('ytTitleCache', JSON.stringify(initialCache));
    const fetchCalls = [];
    let nextData = { title: 'Анчар', author: 'Hezerise' };
    const localStorage = {
        getItem: key => (storage.has(key) ? storage.get(key) : null),
        setItem: (key, value) => storage.set(key, String(value)),
        removeItem: key => storage.delete(key)
    };
    const sandbox = {
        window: {},
        document: { getElementById: () => ({ addEventListener() {} }) },
        localStorage,
        $: () => ({}),
        bootstrap: { Modal: class {} },
        fetch: async (url) => {
            fetchCalls.push(url);
            return { ok: true, json: async () => nextData };
        }
    };
    vm.createContext(sandbox);
    for (const file of [KEYS_PATH, UI_PATH]) {
        vm.runInContext(fsSync.readFileSync(file, 'utf8'), sandbox, { filename: file });
    }
    vm.runInContext('globalThis.PoemUI = PoemUI; globalThis.STORAGE_KEYS = STORAGE_KEYS;', sandbox);
    return {
        ui: new sandbox.PoemUI(),
        storage,
        fetchCalls,
        setNextData: data => { nextData = data; }
    };
}

test('после клика по ссылке подпись становится «Канал: Название» и кешируется', async () => {
    const { ui, storage, fetchCalls } = createClientEnv();
    const videoId = '10uSoArsh8s';
    const anchor = {
        dataset: { ytId: videoId },
        textContent: `▶️ https://www.youtube.com/watch?v=${videoId}`
    };

    await ui.fetchYouTubeTitle(anchor);
    assert.deepEqual([...fetchCalls], [`/api/youtube-title?videoId=${videoId}`]);
    assert.equal(anchor.textContent, '▶️ Hezerise: Анчар');
    assert.deepEqual(JSON.parse(storage.get('ytTitleCache')), {
        [videoId]: { title: 'Анчар', author: 'Hezerise' }
    });

    // Повторный клик или перерисовка: из кеша, без нового сетевого запроса.
    const anotherAnchor = {
        dataset: { ytId: videoId },
        textContent: `▶️ https://www.youtube.com/watch?v=${videoId}`
    };
    await ui.fetchYouTubeTitle(anotherAnchor);
    assert.equal(fetchCalls.length, 1);
    assert.equal(anotherAnchor.textContent, '▶️ Hezerise: Анчар');
});

test('без имени канала подпись остаётся просто названием', async () => {
    const { ui, fetchCalls, setNextData } = createClientEnv();
    setNextData({ title: 'Анчар', author: '' });
    const anchor = {
        dataset: { ytId: '10uSoArsh8s' },
        textContent: '▶️ https://www.youtube.com/watch?v=10uSoArsh8s'
    };
    await ui.fetchYouTubeTitle(anchor);
    assert.equal(anchor.textContent, '▶️ Анчар');
    assert.equal(fetchCalls.length, 1);
});

test('старый строковый кеш в localStorage показывает title и после клика дозапрашивает канал', async () => {
    const { ui, storage, fetchCalls } = createClientEnv({ '10uSoArsh8s': 'Анчар' });
    assert.equal(ui.getYouTubeTitleLabel('10uSoArsh8s'), 'Анчар');
    const anchor = {
        dataset: { ytId: '10uSoArsh8s' },
        textContent: '▶️ https://www.youtube.com/watch?v=10uSoArsh8s'
    };
    await ui.fetchYouTubeTitle(anchor);
    assert.equal(fetchCalls.length, 1);
    assert.equal(anchor.textContent, '▶️ Hezerise: Анчар');
    assert.deepEqual(JSON.parse(storage.get('ytTitleCache')), {
        '10uSoArsh8s': { title: 'Анчар', author: 'Hezerise' }
    });
});

test('при ошибке прокси текст ссылки остаётся прежним', async () => {
    const { ui, fetchCalls, setNextData } = createClientEnv();
    setNextData({ title: '', author: '' });
    const anchor = {
        dataset: { ytId: '10uSoArsh8s' },
        textContent: '▶️ https://www.youtube.com/watch?v=10uSoArsh8s'
    };
    await ui.fetchYouTubeTitle(anchor);
    assert.equal(anchor.textContent, '▶️ https://www.youtube.com/watch?v=10uSoArsh8s');
    assert.equal(fetchCalls.length, 1);
});
