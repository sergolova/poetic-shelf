/**
 * ==========================================================================
 * tests/media_controls_test.js
 * Тесты YouTubeMediaController из assets/media-controls.js.
 *
 * Логика медиаклавиш не зависит от DOM, поэтому исходник загружается
 * в node:vm с подставными mediaSession / document / localStorage — так
 * проверяется реальный браузерный код, а не его копия в тесте.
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
const CONTROLLER_PATH = path.join(__dirname, '..', 'assets', 'media-controls.js');
const source = [
    fs.readFileSync(KEYS_PATH, 'utf8'),
    fs.readFileSync(CONTROLLER_PATH, 'utf8'),
    ';({ YouTubeMediaController, createSilentAudioUri, YT_VOLUME_STEP });'
].join('\n');

/** Загружает исходники в изолированный контекст. */
function loadController() {
    const sandbox = {
        window: {},
        Uint8Array,
        DataView,
        btoa: (binary) => Buffer.from(binary, 'binary').toString('base64')
    };
    sandbox.document = {
        defaultView: { MediaMetadata: class MediaMetadata { constructor(data) { Object.assign(this, data); } } },
        body: { appendChild() {} },
        createElement(tag) {
            return {
                tagName: tag,
                style: {},
                attrs: {},
                paused: true,
                setAttribute(name, value) { this.attrs[name] = value; },
                play() { this.paused = false; return Promise.resolve(); },
                pause() { this.paused = true; },
                remove() {}
            };
        }
    };
    vm.createContext(sandbox);
    return { sandbox, api: vm.runInContext(source, sandbox, { filename: CONTROLLER_PATH }) };
}

/** Создаёт контроллер с моками хранилища, медиасессии и iframe. */
function makeController(initialVolume = null) {
    const { sandbox, api } = loadController();
    const data = new Map();
    if (initialVolume !== null) data.set('ytPlayerVolume', String(initialVolume));
    const storage = {
        getItem: (key) => data.has(key) ? data.get(key) : null,
        setItem: (key, value) => data.set(key, String(value))
    };
    const mediaSession = {
        handlers: {},
        metadata: null,
        playbackState: 'none',
        setActionHandler(action, handler) { this.handlers[action] = handler; }
    };
    const sent = [];
    const iframe = {
        contentWindow: {
            postMessage(payload, target) { sent.push({ msg: JSON.parse(payload), target }); }
        }
    };
    const updates = [];
    const controller = new api.YouTubeMediaController({
        storage,
        mediaSession,
        document: sandbox.document,
        onStateChange: (state) => updates.push(state)
    });
    const commands = () => sent.filter(item => item.msg.event === 'command').map(item => item.msg);
    return { api, controller, mediaSession, iframe, sent, commands, updates, data };
}

const keyEvent = (code, extra = {}) => ({
    code,
    key: code,
    repeat: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    prevented: false,
    preventDefault() { this.prevented = true; },
    ...extra
});


test('attach отправляет громкость, регистрирует Media Session и поднимает тихий якорь', () => {
    const { controller, mediaSession, iframe, commands, data } = makeController(40);
    controller.attach(iframe, { title: 'Весна', artist: 'Поэтическая Полка' });

    assert.deepStrictEqual(commands().map(c => c.func), ['setVolume', 'unMute']);
    assert.deepStrictEqual(commands()[0].args, [40]);
    assert.deepStrictEqual(Object.keys(mediaSession.handlers).sort(), ['pause', 'play', 'stop']);
    assert.strictEqual(mediaSession.metadata.title, 'Весна');
    assert.strictEqual(mediaSession.playbackState, 'playing');
    assert.strictEqual(controller.anchor.tagName, 'audio');
    assert.strictEqual(controller.anchor.paused, false);
    assert.strictEqual(controller.anchor.volume, 0);
    assert.strictEqual(data.get('ytPlayerVolume'), '40');
});

test('play / pause / stop и toggle управляют iframe и состоянием Media Session', () => {
    const { controller, mediaSession, iframe, commands, sent } = makeController();
    controller.attach(iframe);
    sent.length = 0;

    controller.play();
    assert.deepStrictEqual(commands().map(c => c.func), ['playVideo']);
    assert.strictEqual(mediaSession.playbackState, 'playing');

    controller.toggle();
    assert.deepStrictEqual(commands().map(c => c.func), ['playVideo', 'pauseVideo']);
    assert.strictEqual(mediaSession.playbackState, 'paused');

    controller.toggle();
    assert.deepStrictEqual(commands().map(c => c.func), ['playVideo', 'pauseVideo', 'playVideo']);

    controller.stop();
    assert.strictEqual(commands().at(-1).func, 'stopVideo');
    assert.strictEqual(mediaSession.playbackState, 'none');
});

test('обработчик Media Session play запускает воспроизведение (гарнитура)', () => {
    const { controller, mediaSession, iframe, commands, sent } = makeController();
    controller.attach(iframe);
    sent.length = 0;
    mediaSession.handlers.play();
    assert.deepStrictEqual(commands().map(c => c.func), ['playVideo']);
});

test('громкость ограничена 0..100, запоминается и меняется шагом', () => {
    const { controller, iframe, commands, sent, data } = makeController();
    controller.attach(iframe);
    sent.length = 0;

    assert.strictEqual(controller.setVolume(150), 100);
    assert.strictEqual(controller.adjustVolume(-10), 90);
    assert.strictEqual(controller.setVolume(-20), 0);
    assert.strictEqual(data.get('ytPlayerVolume'), '0');
    assert.deepStrictEqual(commands().map(c => c.args[0]), [100, 90, 0]);
    assert.strictEqual(controller.loadVolume(), 0);
});

test('toggleMute включает и выключает беззвучие, а при нулевой громкости восстанавливает звук', () => {
    const { controller, iframe, commands, sent } = makeController(30);
    controller.attach(iframe);
    sent.length = 0;

    controller.toggleMute();
    assert.strictEqual(controller.muted, true);
    assert.deepStrictEqual(commands().map(c => c.func), ['mute']);

    controller.toggleMute();
    assert.strictEqual(controller.muted, false);
    assert.deepStrictEqual(commands().map(c => c.func), ['mute', 'unMute']);

    controller.setVolume(0);
    sent.length = 0;
    controller.toggleMute();
    assert.strictEqual(controller.volume, 100);
    assert.strictEqual(controller.muted, false);
    assert.deepStrictEqual(commands().map(c => c.func), ['setVolume']);
});

test('медиаклавиши перехватываются только при открытом плеере', () => {
    const { controller, iframe, commands, sent } = makeController(50);
    const before = keyEvent('MediaPlayPause');
    assert.strictEqual(controller.handleKeyDown(before), false);
    assert.strictEqual(before.prevented, false);

    controller.attach(iframe);
    sent.length = 0;

    const cases = [
        ['MediaPlayPause', 'playVideo'],
        ['XF86AudioPlay', 'playVideo'],
        ['XF86AudioPause', 'pauseVideo'],
        ['MediaStop', 'stopVideo'],
        ['VolumeUp', 'setVolume'],
        ['XF86AudioRaiseVolume', 'setVolume'],
        ['XF86AudioLowerVolume', 'setVolume'],
        ['VolumeMute', 'mute']
    ];
    for (const [code, expected] of cases) {
        sent.length = 0;
        const event = keyEvent(code);
        assert.strictEqual(controller.handleKeyDown(event), true, code);
        assert.strictEqual(commands()[0].func, expected, code);
    }

    // Повтор клавиши play не должен дёргать плеер, а повтор громкости — должен.
    sent.length = 0;
    controller.handleKeyDown(keyEvent('MediaPlayPause', { repeat: true }));
    assert.strictEqual(commands().length, 0);
    controller.handleKeyDown(keyEvent('VolumeUp', { repeat: true }));
    // После mute клавиша громкости снимает беззвучие и меняет громкость.
    assert.strictEqual(commands().at(-1).func, 'setVolume');

    assert.strictEqual(controller.handleKeyDown(keyEvent('KeyA')), false);
    assert.strictEqual(controller.handleKeyDown(keyEvent('VolumeUp', { ctrlKey: true })), false);
});

test('detach снимает обработчики, останавливает якорь и перестаёт ловить клавиши', () => {
    const { controller, mediaSession, iframe } = makeController();
    controller.attach(iframe);
    const anchor = controller.anchor;
    controller.detach();

    assert.strictEqual(controller.iframe, null);
    assert.strictEqual(anchor.paused, true);
    assert.strictEqual(controller.anchor, null);
    assert.deepStrictEqual(mediaSession.handlers, { play: null, pause: null, stop: null });
    assert.strictEqual(mediaSession.playbackState, 'none');
    assert.strictEqual(controller.handleKeyDown(keyEvent('MediaPlayPause')), false);
});

test('handleStateChange синхронизирует состояние и UI', () => {
    const { controller, mediaSession, iframe, updates } = makeController(60);
    controller.attach(iframe);
    controller.handleStateChange(2);
    assert.strictEqual(mediaSession.playbackState, 'paused');
    assert.strictEqual(updates.at(-1).playing, false);
    assert.strictEqual(updates.at(-1).volume, 60);

    controller.handleStateChange(1);
    assert.strictEqual(mediaSession.playbackState, 'playing');
    assert.strictEqual(updates.at(-1).playing, true);
});

test('disableCaptions выгружает модули captions и cc и повторяется при смене состояния', () => {
    const { controller, iframe, sent, commands } = makeController();
    assert.strictEqual(controller.disableCaptions(), false);

    controller.attach(iframe);
    sent.length = 0;
    assert.strictEqual(controller.disableCaptions(), true);
    assert.deepStrictEqual(commands().map(c => [c.func, ...c.args]), [
        ['unloadModule', 'captions'],
        ['setOption', 'captions', 'track', {}],
        ['unloadModule', 'cc'],
        ['setOption', 'cc', 'track', {}]
    ]);

    sent.length = 0;
    controller.handleStateChange(1);
    assert.strictEqual(commands().filter(c => c.func === 'unloadModule').length, 2);
});

test('createSilentAudioUri возвращает валидный тихий WAV data URI', () => {
    const { api } = loadController();
    const uri = api.createSilentAudioUri(1);
    assert.ok(uri.startsWith('data:audio/wav;base64,'));
    const wav = Buffer.from(uri.slice('data:audio/wav;base64,'.length), 'base64');
    assert.strictEqual(wav.toString('ascii', 0, 4), 'RIFF');
    assert.strictEqual(wav.toString('ascii', 8, 12), 'WAVE');
    assert.strictEqual(wav.readUInt32LE(40), 8000); // 1 сек * 8000 Гц * 1 байт
    assert.strictEqual(wav.length, 44 + 8000);
    assert.ok(wav.subarray(44).every(byte => byte === 0));
    assert.strictEqual(api.YT_VOLUME_STEP, 10);
});
