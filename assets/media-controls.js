/**
 * ==========================================================================
 * assets/media-controls.js
 * Управление встроенным YouTube-плеером и медиаклавишами гарнитуры.
 *
 * Браузер не может менять системную громкость ОС и не получает медиаклавиши
 * в фоне. Поэтому здесь используется то, что реально доступно странице:
 *   - команды YouTube iframe JS API через postMessage (play/pause/stop/volume);
 *   - Media Session API (play/pause/stop + метаданные для медиа-хаба и MPRIS);
 *   - клавиши громкости/воспроизведения в keydown, если браузер их пропускает;
 *   - «тихий» аудиоякорь в родительском документе: без воспроизводимого
 *     медиаэлемента Chrome не активирует Media Session для страницы, а
 *     YouTube живёт в кросс-ориджин iframe и сам по себе её не активирует.
 * ==========================================================================
 */

/** Действия Media Session, которые мы обрабатываем. */
const YT_MEDIA_ACTIONS = ['play', 'pause', 'stop'];

/** Шаг изменения громкости по одной клавише. */
const YT_VOLUME_STEP = 10;

/** Длительность тихого WAV для якоря Media Session (секунды). */
const YT_SILENT_WAV_SECONDS = 6;

/** Соответствие кодов/имён медиаклавиш действиям контроллера. */
const YT_KEY_ACTIONS = {
    MediaPlayPause: 'toggle',
    XF86AudioPlay: 'play',
    XF86AudioPause: 'pause',
    MediaPlay: 'play',
    MediaPause: 'pause',
    MediaStop: 'stop',
    XF86AudioStop: 'stop',
    VolumeUp: 'volume-up',
    AudioVolumeUp: 'volume-up',
    XF86AudioRaiseVolume: 'volume-up',
    VolumeDown: 'volume-down',
    AudioVolumeDown: 'volume-down',
    XF86AudioLowerVolume: 'volume-down',
    VolumeMute: 'mute',
    AudioVolumeMute: 'mute',
    XF86AudioMute: 'mute'
};

/**
 * Создаёт data URI с тихим 8-битным mono WAV нужной длительности.
 * Нужен только для того, чтобы браузер считал документ воспроизводящим
 * медиа и разрешил Media Session; звука этот файл не издаёт.
 *
 * @param {number} seconds - Длительность в секундах.
 * @returns {string} data:audio/wav;base64,...
 */
function createSilentAudioUri(seconds = YT_SILENT_WAV_SECONDS) {
    const sampleRate = 8000;
    const dataSize = Math.ceil(sampleRate * seconds);
    const bytes = new Uint8Array(44 + dataSize);
    const view = new DataView(bytes.buffer);

    const writeAscii = (offset, text) => {
        for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
    };

    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true);         // размер PCM-заголовка
    view.setUint16(20, 1, true);          // PCM
    view.setUint16(22, 1, true);          // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate, true); // byteRate = sampleRate * 1 * 1
    view.setUint16(32, 1, true);          // blockAlign
    view.setUint16(34, 8, true);          // bitsPerSample
    writeAscii(36, 'data');
    view.setUint32(40, dataSize, true);
    // Остальные байты уже нули — тишина.

    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    }
    return 'data:audio/wav;base64,' + btoa(binary);
}

/**
 * Контроллер активного YouTube-плеера и медиаклавиш.
 * Один экземпляр на приложение: одновременно открыт только один плеер.
 */
class YouTubeMediaController {

    /**
     * @param {Object} [options]
     * @param {Storage} [options.storage] - Хранилище громкости (по умолчанию localStorage).
     * @param {MediaSession} [options.mediaSession] - По умолчанию navigator.mediaSession.
     * @param {Document} [options.document] - По умолчанию document.
     * @param {Function} [options.onStateChange] - Колбэк синхронизации UI.
     */
    constructor(options = {}) {
        this.storage = options.storage !== undefined
            ? options.storage
            : (typeof localStorage !== 'undefined' ? localStorage : null);
        this.mediaSession = options.mediaSession !== undefined
            ? options.mediaSession
            : (typeof navigator !== 'undefined' ? navigator.mediaSession : null);
        this.document = options.document !== undefined
            ? options.document
            : (typeof document !== 'undefined' ? document : null);

        this.onStateChange = options.onStateChange || (() => {});
        this.iframe = null;
        this.state = -1;       // состояние YouTube JS API: -1, 0, 1, 2, 3, 5
        this.volume = this.loadVolume();
        this.muted = false;
        this.anchor = null;
        this.handlersRegistered = false;
    }

    /** Читает сохранённую громкость, ограничивая допустимым диапазоном. */
    loadVolume() {
        const fallback = STORAGE_DEFAULTS?.YT_VOLUME ?? 100;
        if (!this.storage) return fallback;
        try {
            const raw = Number(this.storage.getItem(STORAGE_KEYS.YT_VOLUME));
            if (!Number.isFinite(raw)) return fallback;
            return this.clampVolume(raw);
        } catch {
            return fallback;
        }
    }

    /** Сохраняет громкость для следующего открытия плеера. */
    saveVolume() {
        if (!this.storage) return;
        try {
            this.storage.setItem(STORAGE_KEYS.YT_VOLUME, String(this.volume));
        } catch {
            // Приватный режим или переполненное хранилище — не мешает воспроизведению.
        }
    }

    /** Ограничивает громкость целым числом 0..100. */
    clampVolume(value) {
        return Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
    }

    /** Отправляет команду в YouTube iframe JS API. */
    send(func, args = []) {
        const target = this.iframe?.contentWindow;
        if (!target?.postMessage) return false;
        target.postMessage(JSON.stringify({ event: 'command', func, args }), '*');
        return true;
    }

    /** Привязывает контроллер к открытому iframe и активирует Media Session. */
    attach(iframe, metadata = {}) {
        if (this.iframe && this.iframe !== iframe) this.detach();
        this.iframe = iframe;
        this.state = -1;
        this.muted = false;
        this.applyVolume();
        this.registerMediaSession(metadata);
        this.startAnchor();
        this.syncUI();
    }

    /** Отвязывает контроллер при закрытии плеера. */
    detach() {
        if (!this.iframe && !this.handlersRegistered && !this.anchor) return;
        this.iframe = null;
        this.state = -1;
        this.stopAnchor();
        this.unregisterMediaSession();
        this.syncUI();
    }

    /** Повторно применяет громкость после инициализации iframe JS API. */
    applyVolume() {
        this.send('setVolume', [this.volume]);
        if (this.muted) this.send('mute');
        else this.send('unMute');
    }

    /**
     * Принудительно выгружает модуль субтитров YouTube.
     * Параметр cc_load_policy=0 только возвращает решение пользователю,
     * поэтому при включённых субтитрах в аккаунте они всё равно появляются.
     * Модуль captions загружается асинхронно, поэтому команду нужно повторять
     * при смене состояния и по onApiChange.
     */
    disableCaptions() {
        if (!this.iframe) return false;
        for (const moduleName of ['captions', 'cc']) {
            this.send('unloadModule', [moduleName]);
            this.send('setOption', [moduleName, 'track', {}]);
        }
        return true;
    }

    /** Запуск воспроизведения. */
    play() {
        if (!this.iframe) return;
        this.send('playVideo');
        this.state = 1;
        if (this.mediaSession) this.mediaSession.playbackState = 'playing';
        this.syncUI();
    }

    /** Пауза. */
    pause() {
        if (!this.iframe) return;
        this.send('pauseVideo');
        this.state = 2;
        if (this.mediaSession) this.mediaSession.playbackState = 'paused';
        this.syncUI();
    }

    /** Полная остановка: плеер остаётся открытым, но можно снова нажать Play. */
    stop() {
        if (!this.iframe) return;
        this.send('stopVideo');
        this.state = 0;
        if (this.mediaSession) this.mediaSession.playbackState = 'none';
        this.syncUI();
    }

    /** Переключает воспроизведение/паузу. */
    toggle() {
        if (this.state === 1) this.pause();
        else this.play();
    }

    /** Устанавливает громкость плеера (0..100) и запоминает её. */
    setVolume(value) {
        this.volume = this.clampVolume(value);
        this.saveVolume();
        if (this.volume > 0 && this.muted) {
            this.muted = false;
            this.send('unMute');
        }
        this.send('setVolume', [this.volume]);
        this.syncUI();
        return this.volume;
    }

    /** Меняет громкость на шаг (отрицательный — уменьшает). */
    adjustVolume(delta) {
        return this.setVolume(this.volume + delta);
    }

    /** Включает/выключает беззвучие. */
    toggleMute() {
        if (!this.iframe) return;
        if (this.muted || this.volume === 0) {
            this.muted = false;
            if (this.volume === 0) this.setVolume(100);
            else this.send('unMute');
        } else {
            this.muted = true;
            this.send('mute');
        }
        this.syncUI();
    }

    /** Обновляет состояние по событию onStateChange от YouTube. */
    handleStateChange(state) {
        const code = Number(state);
        if (!Number.isFinite(code)) return;
        this.state = code;
        // Субтитры могут вернуться при каждом новом видео/состоянии плеера.
        this.disableCaptions();
        if (this.mediaSession) {
            this.mediaSession.playbackState = code === 1 ? 'playing' : 'paused';
        }
        this.syncUI();
    }

    /**
     * Обрабатывает медиаклавиши гарнитуры/клавиатуры.
     * @param {KeyboardEvent} event
     * @returns {boolean} true, если событие обработано и нужно preventDefault.
     */
    handleKeyDown(event) {
        if (!this.iframe || !event) return false;
        if (event.altKey || event.ctrlKey || event.metaKey) return false;

        const key = event.code || event.key;
        const action = YT_KEY_ACTIONS[key] || YT_KEY_ACTIONS[event.key];
        if (!action) return false;

        // Удержание громкости разрешено, удержание play/pause — нет.
        if (event.repeat && !action.startsWith('volume-')) return true;

        switch (action) {
            case 'toggle':    this.toggle(); break;
            case 'play':      this.play(); break;
            case 'pause':     this.pause(); break;
            case 'stop':      this.stop(); break;
            case 'volume-up': this.adjustVolume(YT_VOLUME_STEP); break;
            case 'volume-down': this.adjustVolume(-YT_VOLUME_STEP); break;
            case 'mute':      this.toggleMute(); break;
        }
        return true;
    }

    /** Регистрирует обработчики Media Session и метаданные текущего произведения. */
    registerMediaSession(metadata) {
        if (!this.mediaSession) return;
        try {
            const MediaMetadataCtor = this.document?.defaultView?.MediaMetadata
                ?? (typeof MediaMetadata !== 'undefined' ? MediaMetadata : null);
            const title = metadata.title || 'Поэтическая Полка';
            this.mediaSession.metadata = MediaMetadataCtor
                ? new MediaMetadataCtor({ title, artist: metadata.artist || '' })
                : { title, artist: metadata.artist || '' };
        } catch {
            // Некоторые браузеры не принимают MediaMetadata — метаданные необязательны.
        }

        if (this.handlersRegistered) {
            this.mediaSession.playbackState = 'playing';
            return;
        }
        const handlers = {
            play: () => this.play(),
            pause: () => this.pause(),
            stop: () => this.stop()
        };
        for (const action of YT_MEDIA_ACTIONS) {
            try {
                this.mediaSession.setActionHandler(action, handlers[action]);
            } catch {
                // Действие может не поддерживаться браузером.
            }
        }
        this.handlersRegistered = true;
        this.mediaSession.playbackState = 'playing';
    }

    /** Снимает обработчики Media Session, чтобы не перехватывать чужие медиа. */
    unregisterMediaSession() {
        if (!this.mediaSession) return;
        if (this.handlersRegistered) {
            for (const action of YT_MEDIA_ACTIONS) {
                try {
                    this.mediaSession.setActionHandler(action, null);
                } catch {
                    // Игнорируем неподдерживаемые действия.
                }
            }
            this.handlersRegistered = false;
        }
        try {
            this.mediaSession.playbackState = 'none';
            this.mediaSession.metadata = null;
        } catch {
            // Свойства могут быть только для чтения в старых браузерах.
        }
    }

    /** Запускает скрытый тихий аудиоякорь для активации Media Session. */
    startAnchor() {
        if (!this.document || this.anchor) return;
        const audio = this.document.createElement('audio');
        audio.src = createSilentAudioUri();
        audio.loop = true;
        audio.volume = 0;
        audio.setAttribute('aria-hidden', 'true');
        audio.style.display = 'none';
        this.document.body?.appendChild(audio);
        this.anchor = audio;
        const result = audio.play?.();
        if (result && typeof result.catch === 'function') result.catch(() => {});
    }

    /** Останавливает и удаляет аудиоякорь. */
    stopAnchor() {
        if (!this.anchor) return;
        try {
            this.anchor.pause?.();
            this.anchor.remove?.();
            this.anchor.src = '';
        } catch {
            // Элемент мог быть уже удалён из DOM.
        }
        this.anchor = null;
    }

    /** Сообщает UI актуальное состояние воспроизведения и громкости. */
    syncUI() {
        this.onStateChange({
            active: Boolean(this.iframe),
            playing: this.state === 1,
            volume: this.volume,
            muted: this.muted,
            state: this.state
        });
    }
}
