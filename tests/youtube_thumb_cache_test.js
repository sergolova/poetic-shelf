/**
 * ==========================================================================
 * tests/youtube_thumb_cache_test.js
 * Тесты постоянного кеша превью YouTube из assets/ui.js.
 *
 * Превью — единственный необязательный внешний ресурс приложения. Без
 * сохранения в localStorage браузер может повторно запрашивать картинку
 * после перезагрузки страницы, поэтому кеш проверяется по реальному коду
 * ui.js, загруженному в node:vm.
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
const UI_PATH = path.join(__dirname, '..', 'assets', 'ui.js');
const CACHE_KEY = 'ytThumbCache';
const CACHE_VERSION = 2;
const cachedPayload = thumbs => JSON.stringify({ version: CACHE_VERSION, thumbs });

function createEnvironment(initialStorage = {}, maxBytes = Infinity) {
    const store = new Map(Object.entries(initialStorage));
    const localStorage = {
        getItem: key => (store.has(key) ? store.get(key) : null),
        setItem: (key, value) => {
            const str = String(value);
            const size = [...store.entries()].reduce((sum, [k, v]) => sum + (k === key ? str.length : v.length), 0);
            if (size > maxBytes) throw new Error('QuotaExceededError');
            store.set(key, str);
        },
        removeItem: key => store.delete(key),
        key: index => [...store.keys()][index] ?? null,
        get length() { return store.size; }
    };

    let createImg = () => ({});
    let drawArgs = null;
    const document = {
        getElementById: () => ({ addEventListener() {} }),
        createElement: tag => (tag === 'img' ? createImg() : {
            width: 0,
            height: 0,
            getContext: () => ({ drawImage(...args) { drawArgs = args; } }),
            toDataURL: () => 'data:image/jpeg;base64,RESIZED'
        })
    };

    const sandbox = {
        window: {},
        document,
        localStorage,
        console: { warn() {}, log() {} },
        $: () => ({}),
        bootstrap: { Modal: class {} }
    };
    vm.createContext(sandbox);
    vm.runInContext(
        fs.readFileSync(KEYS_PATH, 'utf8') + '\n;globalThis.STORAGE_KEYS = STORAGE_KEYS;',
        sandbox,
        { filename: KEYS_PATH }
    );
    vm.runInContext(
        fs.readFileSync(UI_PATH, 'utf8') + '\n;globalThis.PoemUI = PoemUI;',
        sandbox,
        { filename: UI_PATH }
    );

    return {
        ui: new sandbox.PoemUI(),
        keys: sandbox.STORAGE_KEYS,
        store,
        setCreateImg: factory => { createImg = factory; },
        getDrawArgs: () => drawArgs
    };
}

function createContainer(videoId) {
    const children = [];
    return {
        isConnected: true,
        dataset: {
            ytId: videoId,
            ytThumb: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
        },
        children,
        appendChild(node) { children.push(node); },
        replaceChildren(...nodes) { children.splice(0, children.length, ...nodes); },
        remove() { this.isConnected = false; }
    };
}

test('превью сохраняется в localStorage и читается после перезагрузки', () => {
    const { ui, keys, store } = createEnvironment();
    ui.saveYouTubeThumb('dQw4w9WgXcQ', 'data:image/jpeg;base64,SAVED');

    assert.equal(JSON.parse(store.get(keys.YT_THUMB_CACHE)).thumbs.dQw4w9WgXcQ, 'data:image/jpeg;base64,SAVED');
    const reloaded = createEnvironment({ [keys.YT_THUMB_CACHE]: store.get(keys.YT_THUMB_CACHE) });
    assert.equal(reloaded.ui.youtubeThumbCache.dQw4w9WgXcQ, 'data:image/jpeg;base64,SAVED');
});

test('кеш предыдущей версии с растянутыми превью отбрасывается', () => {
    const { ui } = createEnvironment({
        [CACHE_KEY]: JSON.stringify({ abcdefghijk: 'data:image/jpeg;base64,STRETCHED' })
    });
    assert.deepEqual(ui.youtubeThumbCache, {});
});

test('из кеша превью вставляется без внешнего запроса', () => {
    let lastImg = null;
    const { ui, setCreateImg } = createEnvironment({
        [CACHE_KEY]: cachedPayload({ abcdefghijk: 'data:image/jpeg;base64,CACHED' })
    });
    setCreateImg(() => {
        lastImg = { alt: '', loading: '', src: '', crossOrigin: '' };
        return lastImg;
    });

    const container = createContainer('abcdefghijk');
    ui.loadYouTubePreview(container);

    assert.equal(container.children[0], lastImg);
    assert.equal(lastImg.src, 'data:image/jpeg;base64,CACHED');
    assert.equal(lastImg.crossOrigin, '');
});

test('первое превью загружается с CORS, обрезается без растяжения и попадает в кеш', () => {
    let lastImg = null;
    const { ui, keys, store, setCreateImg, getDrawArgs } = createEnvironment();
    setCreateImg(() => {
        lastImg = { alt: '', loading: '', src: '', crossOrigin: '', naturalWidth: 480, naturalHeight: 360 };
        return lastImg;
    });

    const container = createContainer('abcdefghijk');
    ui.loadYouTubePreview(container);

    assert.equal(lastImg.crossOrigin, 'anonymous');
    assert.equal(lastImg.src, `https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg?v=${CACHE_VERSION}`);
    assert.equal(container.children.length, 1);

    lastImg.onload();
    // 480×360 → обрезка полей до 480×270 (16:9), затем 160×90 без искажения.
    assert.deepEqual(getDrawArgs(), [lastImg, 0, 45, 480, 270, 0, 0, 160, 90]);
    assert.equal(JSON.parse(store.get(keys.YT_THUMB_CACHE)).thumbs.abcdefghijk, 'data:image/jpeg;base64,RESIZED');

    const second = createContainer('abcdefghijk');
    ui.loadYouTubePreview(second);
    assert.equal(second.children[0].src, 'data:image/jpeg;base64,RESIZED');
    assert.equal(second.children[0].crossOrigin, '');
});

test('кеш ограничен 120 превью', () => {
    const { ui, keys, store } = createEnvironment();
    for (let i = 0; i < 125; i++) {
        ui.saveYouTubeThumb(`video${i}`, `data:image/jpeg;base64,${i}`);
    }
    const cached = JSON.parse(store.get(keys.YT_THUMB_CACHE)).thumbs;
    assert.equal(Object.keys(cached).length, 120);
    assert.equal(cached.video0, undefined);
    assert.equal(cached.video124, 'data:image/jpeg;base64,124');
});

test('при нехватке места старые превью вытесняются, а новое сохраняется', () => {
    // Ограничение подобрано так, чтобы помещалось только одно превью.
    const oneEntrySize = JSON.stringify({
        version: CACHE_VERSION,
        thumbs: { video0: 'data:image/jpeg;base64,AAAAAAAAAAAAAAAAAAAA' }
    }).length;
    const { ui, keys, store } = createEnvironment({}, oneEntrySize + 10);
    ui.saveYouTubeThumb('video0', 'data:image/jpeg;base64,AAAAAAAAAAAAAAAAAAAA');
    ui.saveYouTubeThumb('video1', 'data:image/jpeg;base64,BBBBBBBBBBBBBBBBBBBB');

    const cached = JSON.parse(store.get(keys.YT_THUMB_CACHE)).thumbs;
    assert.equal(cached.video0, undefined);
    assert.equal(cached.video1, 'data:image/jpeg;base64,BBBBBBBBBBBBBBBBBBBB');
});

test('при отсутствии сети контейнер удаляется и повторный запрос не делается', () => {
    const images = [];
    const { ui, setCreateImg } = createEnvironment();
    setCreateImg(() => {
        const img = { alt: '', loading: '', src: '', crossOrigin: '' };
        images.push(img);
        return img;
    });

    const container = createContainer('abcdefghijk');
    ui.loadYouTubePreview(container);
    // Сначала падает CORS-запрос, затем запасной запрос без crossOrigin.
    images[0].onerror();
    images[1].onerror();

    assert.equal(container.isConnected, false);
    assert.equal(ui.youtubeThumbFailed.has('abcdefghijk'), true);

    const second = createContainer('abcdefghijk');
    ui.loadYouTubePreview(second);
    assert.equal(images.length, 2);
    assert.equal(second.isConnected, false);
});
