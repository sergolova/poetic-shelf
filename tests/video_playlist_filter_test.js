/**
 * ==========================================================================
 * tests/video_playlist_filter_test.js
 * Тесты общего плейлиста YouTube из assets/ui.js: выбор следующего ролика
 * при активном фильтре, подписи из кеша YouTube, дозапрос названия видео
 * и прокрутка очереди. Реальный код ui.js загружается в node:vm.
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
const UTILITIES_PATH = path.join(__dirname, '..', 'assets', 'utilities.js');
const UI_PATH = path.join(__dirname, '..', 'assets', 'ui.js');

/** Создаёт PoemUI в изолированном контексте с минимальным моком DOM. */
function createUi(options = {}) {
    const storage = new Map();
    const localStorage = {
        getItem: key => (storage.has(key) ? storage.get(key) : null),
        setItem: (key, value) => storage.set(key, String(value)),
        removeItem: key => storage.delete(key)
    };
    const elements = new Map();
    const fetchCalls = [];
    let nextTitleData = options.titleData || { title: 'Название с YouTube', author: 'Канал Поэзия' };
    let activeRow = null;
    let ytLabelNode = null;

    const getElement = id => {
        if (!elements.has(id)) {
            const el = {
                _innerHTML: '',
                get innerHTML() { return this._innerHTML; },
                set innerHTML(value) {
                    this._innerHTML = value;
                    if (id === 'videoPlaylistNowPlaying') {
                        ytLabelNode = /<span class="video-playlist-yt-label">/.test(value)
                            ? {
                                textContent: '',
                                remove() {
                                    el.innerHTML = el.innerHTML.replace(/<span class="video-playlist-yt-label">[\s\S]*?<\/span>/, '');
                                }
                              }
                            : null;
                    }
                },
                href: '',
                title: '',
                removeAttribute(name) { if (name === 'title') this.title = ''; },
                addEventListener() {},
                replaceChildren() {},
                insertAdjacentHTML(position, html) { this.innerHTML += html; },
                querySelector(selector) {
                    if (id === 'videoPlaylistNowPlaying' && selector === '.video-playlist-yt-label') return ytLabelNode;
                    if (id === 'videoPlaylistItems' && selector === '.video-playlist-item.active') return activeRow;
                    return null;
                },
                getBoundingClientRect: () => ({ top: 0, height: 50 }),
                scrollTop: 0,
                clientHeight: 400,
                scrollTo(options) { this.scrollTop = options.top; }
            };
            elements.set(id, el);
        }
        return elements.get(id);
    };

    const document = {
        getElementById: getElement,
        querySelectorAll: () => [],
        createElement: () => ({
            src: '',
            addEventListener() {},
            isConnected: false,
            contentWindow: { postMessage() {} }
        })
    };
    const sandbox = {
        window: { location: { origin: 'http://localhost:3000' }, addEventListener() {}, removeEventListener() {} },
        document,
        localStorage,
        console: { warn() {}, log() {} },
        $: () => ({}),
        bootstrap: { Modal: class {} },
        fetch: async (url) => {
            fetchCalls.push(url);
            if (options.fetchError) throw new Error('network offline');
            return { ok: true, json: async () => nextTitleData };
        }
    };
    vm.createContext(sandbox);
    vm.runInContext(
        fs.readFileSync(KEYS_PATH, 'utf8') + '\n;globalThis.STORAGE_KEYS = STORAGE_KEYS; globalThis.VIDEO_PLAYLIST_MODES = VIDEO_PLAYLIST_MODES; globalThis.STORAGE_DEFAULTS = STORAGE_DEFAULTS;',
        sandbox,
        { filename: KEYS_PATH }
    );
    vm.runInContext(fs.readFileSync(UTILITIES_PATH, 'utf8'), sandbox, { filename: UTILITIES_PATH });
    vm.runInContext(
        fs.readFileSync(UI_PATH, 'utf8') + '\n;globalThis.PoemUI = PoemUI;',
        sandbox,
        { filename: UI_PATH }
    );

    const ui = new sandbox.PoemUI();
    ui.videoPlaylist = [
        { authorName: 'Пушкин', postTitle: 'Евгений Онегин', videoId: 'vid00000001', selected: true },
        { authorName: 'Лермонтов', postTitle: 'Мцыри', videoId: 'vid00000002', selected: true },
        { authorName: 'Пушкин', postTitle: 'Капитанская дочка', videoId: 'vid00000003', selected: true },
        { authorName: 'Тютчев', postTitle: 'Silentium', videoId: 'vid00000004', selected: true },
        { authorName: 'Пушкин', postTitle: 'Демон', videoId: 'vid00000005', selected: false }
    ];
    ui.videoPlaylistOrder = ui.videoPlaylist.flatMap((item, index) => item.selected ? [index] : []);
    ui.videoPlaylistCursor = 0;
    ui.videoPlaylistActive = true;
    ui.updateVideoPlaylistFilterUi = () => {};
    ui.renderVideoPlaylistItems = () => { ui.renders = (ui.renders || 0) + 1; };
    ui.pushVideoPlaylistHistory = () => {};
    ui.updateVideoPlaylistActiveItem = () => {};

    const queue = getElement('videoPlaylistItems');
    queue.getBoundingClientRect = () => ({ top: 0, height: 400 });
    queue.clientHeight = 400;
    activeRow = {
        getBoundingClientRect: () => ({ top: 750, height: 50 })
    };
    ui.played = null;
    return { ui, elements, getElement, fetchCalls, storage };
}

test('по порядку: «Следующий» выбирает только совпадающие с фильтром ролики', () => {
    const { ui } = createUi();
    ui.playVideoPlaylistItem = () => { ui.played = ui.videoPlaylistCursor; };
    ui.setVideoPlaylistMode('linear');
    ui.setVideoPlaylistFilter('Пушкин');

    ui.nextVideoPlaylistItem(); // 0 -> 2 (1 отфильтрован)
    assert.equal(ui.played, 2);
    ui.nextVideoPlaylistItem(); // 2 -> конец отфильтрованного списка
    assert.equal(ui.played, 2);
    ui.nextVideoPlaylistItem();
    assert.equal(ui.played, 2);
});

test('по порядку: курсор вне фильтра переходит к первому совпадающему', () => {
    const { ui } = createUi();
    ui.playVideoPlaylistItem = () => { ui.played = ui.videoPlaylistCursor; };
    ui.setVideoPlaylistMode('linear');
    ui.videoPlaylistCursor = 1; // Лермонтов, не совпадает с фильтром
    ui.setVideoPlaylistFilter('Пушкин');

    ui.nextVideoPlaylistItem();
    assert.equal(ui.played, 0);
});

test('случайно: «Следующий» выбирает только из отфильтрованного списка', () => {
    const { ui } = createUi();
    ui.playVideoPlaylistItem = () => { ui.played = ui.videoPlaylistCursor; };
    ui.setVideoPlaylistMode('random');
    ui.setVideoPlaylistFilter('Пушкин');
    const allowed = new Set([0, 2]);
    const originalRandom = Math.random;
    Math.random = () => 0.99;
    try {
        for (let i = 0; i < 12; i++) {
            ui.nextVideoPlaylistItem();
            assert.ok(allowed.has(ui.videoPlaylistCursor), `неожиданный курсор: ${ui.videoPlaylistCursor}`);
            assert.notEqual(ui.videoPlaylistCursor, 1);
            assert.notEqual(ui.videoPlaylistCursor, 3);
        }
    } finally {
        Math.random = originalRandom;
    }
});

test('без совпадений по фильтру «Следующий» не переключает ролик', () => {
    const { ui } = createUi();
    ui.playVideoPlaylistItem = () => { ui.played = ui.videoPlaylistCursor; };
    ui.setVideoPlaylistMode('random');
    ui.videoPlaylistCursor = 0;
    ui.setVideoPlaylistFilter('несуществующий автор');

    ui.nextVideoPlaylistItem();
    assert.equal(ui.played, null);
    assert.equal(ui.videoPlaylistCursor, 0);
});

test('без фильтра сохраняется прежний порядок обхода всей очереди', () => {
    const { ui } = createUi();
    ui.playVideoPlaylistItem = () => { ui.played = ui.videoPlaylistCursor; };
    ui.setVideoPlaylistMode('linear');
    ui.setVideoPlaylistFilter('');

    ui.nextVideoPlaylistItem();
    assert.equal(ui.played, 1);
    ui.nextVideoPlaylistItem();
    assert.equal(ui.played, 2);
    ui.nextVideoPlaylistItem();
    assert.equal(ui.played, 3);
    ui.nextVideoPlaylistItem();
    assert.equal(ui.played, 3);
});

test('фильтр ищет по каналу и названию видео из кеша YouTube', () => {
    const { ui } = createUi();
    ui.saveYouTubeVideoInfo('vid00000002', 'Мцыри в исполнении', 'Канал Поэзия');
    ui.setVideoPlaylistFilter('канал поэзия');
    assert.deepEqual(ui.getVideoPlaylistFilteredCursors(), [1]);

    ui.setVideoPlaylistFilter('в исполнении');
    assert.deepEqual(ui.getVideoPlaylistFilteredCursors(), [1]);

    ui.setVideoPlaylistFilter('Лермонтов');
    assert.deepEqual(ui.getVideoPlaylistFilteredCursors(), [1]);
});

test('хедер и ссылка показывают подпись YouTube, очередь прокручивается к центру', () => {
    const { ui, getElement } = createUi();
    ui.saveYouTubeVideoInfo('vid00000001', 'Евгений Онегин, глава 1', 'Канал Классика');
    ui.playVideoPlaylistItem();

    const header = getElement('videoPlaylistNowPlaying').innerHTML;
    assert.match(header, /Пушкин/);
    assert.match(header, /Евгений Онегин/);
    assert.match(header, /<span class="video-playlist-yt-label">Канал Классика: Евгений Онегин, глава 1<\/span>/);

    const external = getElement('videoPlaylistExternal');
    assert.equal(external.title, 'Канал Классика: Евгений Онегин, глава 1');
    assert.equal(external.href, 'https://www.youtube.com/watch?v=vid00000001');

    // строка на 750 px (высота 50) при высоте очереди 400 px → центр 575 px
    assert.equal(getElement('videoPlaylistItems').scrollTop, 575);
});

test('без кеша YouTube подпись в хедере и title ссылки не добавляются', () => {
    const { ui, getElement } = createUi({ fetchError: true });
    ui.playVideoPlaylistItem();

    const header = getElement('videoPlaylistNowPlaying').innerHTML;
    assert.doesNotMatch(header, /video-playlist-yt-label/);
    assert.equal(getElement('videoPlaylistExternal').title, '');
});

test('при воспроизведении дозапрашивает название и канал, если их нет в кеше', async () => {
    const { ui, getElement, fetchCalls, storage } = createUi({
        titleData: { title: 'Евгений Онегин, глава 1', author: 'Канал Классика' }
    });
    ui.setVideoPlaylistFilter('Канал Классика');
    await ui.playVideoPlaylistItem();

    assert.deepEqual(fetchCalls, ['/api/youtube-title?videoId=vid00000001']);
    assert.match(getElement('videoPlaylistNowPlaying').innerHTML, /Канал Классика: Евгений Онегин, глава 1/);
    assert.equal(getElement('videoPlaylistExternal').title, 'Канал Классика: Евгений Онегин, глава 1');
    assert.deepEqual(JSON.parse(storage.get('ytTitleCache'))['vid00000001'], {
        title: 'Евгений Онегин, глава 1',
        author: 'Канал Классика'
    });
    // После появления данных очередь перерисовывается с учётом нового совпадения фильтра.
    assert.ok(ui.renders > 0);
});

test('при ошибке прокси плейлист не падает и не повторяет запрос для того же ролика', async () => {
    const { ui, fetchCalls } = createUi({ fetchError: true });
    await ui.playVideoPlaylistItem();
    await ui.playVideoPlaylistItem();
    assert.equal(fetchCalls.length, 1);
});
