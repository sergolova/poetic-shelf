/**
 * ==========================================================================
 * assets/ui.js
 * Класс PoemUI — управляет всем интерфейсом приложения.
 * Отвечает за рендеринг списков, карточек, модальных окон,
 * навигацию по сайдбару и вспомогательные форматирующие функции.
 * ==========================================================================
 */

/** Максимум сохранённых превью YouTube в localStorage (по ~6-10 КБ каждое). */
const YT_THUMB_CACHE_LIMIT = 120;
/** Версия формата кеша: при смене обрезки старые превью отбрасываются. */
const YT_THUMB_CACHE_VERSION = 3;

class PoemUI {

    /* ==========================================================================
       1. Конструктор / Constructor
       ========================================================================== */

    /**
     * @param {YouTubeMediaController} [mediaController] - Контроллер медиаклавиш.
     */
    constructor(mediaController = null) {
        this.mediaController = mediaController;
        this.$authorsList = $('#authorsList');
        this.$authorsCount = $('#authorsCount');
        this.$mainContent = $('#mainContent');

        this.authorModal = new bootstrap.Modal(document.getElementById('authorModal'));
        this.postModal = new bootstrap.Modal(document.getElementById('postModal'));

        this.videoPlaylistModal = new bootstrap.Modal(document.getElementById('videoPlaylistModal'), { keyboard: false });
        this.videoPlaylist = [];
        this.videoPlaylistOrder = [];
        this.videoPlaylistCursor = 0;
        this.videoPlaylistMode = this.loadVideoPlaylistMode();
        this.videoPlaylistActive = false;
        this.videoPlaylistEnded = false;
        this.videoPlaylistMessageHandler = null;
        this.videoPlaylistThumbObserver = null;
        /** Индексы уже воспроизведённых айтемов для кнопки «Назад». */
        this.videoPlaylistHistory = [];
        /** Строка фильтра плейлиста (по автору и названию). */
        this.videoPlaylistFilterQuery = '';
        /** Кеш превью YouTube в памяти (зеркало localStorage). */
        this.youtubeThumbCache = this.loadYouTubeThumbCache();
        /** Кеш названий YouTube-видео в памяти (зеркало localStorage). */
        this.youtubeTitleCache = this.loadYouTubeTitleCache();
        /** ID видео, чьё превью уже не удалось загрузить (чтобы не дёргать сеть повторно). */
        this.youtubeThumbFailed = new Set();
        /** ID видео, для которых уже делался запрос названия в плейлисте. */
        this.youtubeTitleRequested = new Set();
        this.videoPlaylistExcluded = this.loadExcludedVideoPlaylistItems();
        document.getElementById('videoPlaylistModal').addEventListener('hidden.bs.modal', () => this.closeVideoPlaylist());

        // Автофокус на textarea при открытии модалки произведения
        document.getElementById('postModal').addEventListener('shown.bs.modal', () => {
            const isHtml = $('#useHtmlToggle').prop('checked');
            $(isHtml ? '#postContentHtml' : '#postContent').focus();
        });
    }

    /** Собирает все ссылки на YouTube-видео в порядке авторов и произведений. */
    collectVideoPlaylist(authors) {
        const items = [];
        [...(authors || [])].sort(sortAZ).forEach(author => {
            const authorName = `${author.lastName || ''} ${author.firstName || ''}`.trim();
            [...(author.posts || [])]
                .sort((a, b) => (a.year || 0) - (b.year || 0)
                    || (a.title || '').toLowerCase().localeCompare((b.title || '').toLowerCase(), 'ru'))
                .forEach(post => (post.links || []).forEach((link, linkIndex) => {
                    const videoId = this.getYouTubeId(link.url);
                    if (!videoId) return;
                    items.push({
                        key: `${author.id || authorName}|${post.id || post.title || ''}|${linkIndex}|${videoId}`,
                        videoId,
                        linkUrl: link.url,
                        authorId: author.id || '',
                        postId: post.id || '',
                        authorName,
                        postTitle: post.title || 'Без названия',
                        selected: !this.videoPlaylistExcluded.has(`${author.id || authorName}|${post.id || post.title || ''}|${linkIndex}|${videoId}`)
                    });
                }));
        });
        return items;
    }

    /** Открывает общий плейлист всех YouTube-видео библиотеки. */
    openVideoPlaylist(authors, requestedVideoId = '') {
        this.closeYouTubePlayer();
        this.videoPlaylist = this.collectVideoPlaylist(authors);
        if (!this.videoPlaylist.length) return;
        const preferredVideoId = requestedVideoId || this.loadLastYouTubeVideoId();
        const requestedIndex = preferredVideoId
            ? this.videoPlaylist.findIndex(item => item.videoId === preferredVideoId)
            : -1;
        if (requestedIndex >= 0 && !this.videoPlaylist[requestedIndex].selected) {
            this.videoPlaylist[requestedIndex].selected = true;
            this.videoPlaylistExcluded.delete(this.videoPlaylist[requestedIndex].key);
            this.saveExcludedVideoPlaylistItems();
        }
        this.resetVideoPlaylistFilter();
        this.videoPlaylistOrder = this.getSelectedVideoPlaylistIndexes();
        this.videoPlaylistCursor = requestedIndex >= 0
            ? Math.max(0, this.videoPlaylistOrder.indexOf(requestedIndex))
            : 0;
        this.videoPlaylistActive = true;
        this.videoPlaylistEnded = false;
        this.videoPlaylistHistory = [];
        this.renderVideoPlaylistItems();
        this.updateVideoPlaylistMode();
        this.videoPlaylistModal.show();
        if (this.videoPlaylistOrder.length) this.playVideoPlaylistItem();
        else document.getElementById('videoPlaylistNowPlaying').textContent = 'Отметьте видео, которые хотите воспроизводить';
    }

    /** Читает ID последнего запущенного видео YouTube. */
    loadLastYouTubeVideoId() {
        try {
            const videoId = localStorage.getItem(STORAGE_KEYS.YT_LAST_VIDEO) || '';
            return /^[\w-]{11}$/.test(videoId) ? videoId : '';
        } catch {
            return '';
        }
    }

    /** Запоминает видео, запущенное в карточке или в общем плейлисте. */
    rememberLastYouTubeVideo(videoId) {
        if (!/^[\w-]{11}$/.test(videoId || '')) return;
        try {
            localStorage.setItem(STORAGE_KEYS.YT_LAST_VIDEO, videoId);
        } catch {
            // Недоступное хранилище не должно мешать воспроизведению.
        }
    }

    /** Проверяет, соответствует ли элемент плейлиста текущему фильтру. */
    isVideoPlaylistItemMatch(item) {
        const q = (this.videoPlaylistFilterQuery || '').trim();
        if (!q) return true;
        const fuzzyReg = this._buildFuzzySearchRegExp(q);
        if (!fuzzyReg) return true;
        // RegExp с флагом g хранит lastIndex между вызовами — сбрасываем перед каждым тестом.
        const matches = value => {
            fuzzyReg.lastIndex = 0;
            return fuzzyReg.test(value || '');
        };
        const ytInfo = this.getYouTubeVideoInfo(item.videoId);
        return matches(item.authorName) || matches(item.postTitle)
            || matches(ytInfo.author) || matches(ytInfo.title);
    }

    /** Сбрасывает фильтр плейлиста и состояние поля. */
    resetVideoPlaylistFilter() {
        this.videoPlaylistFilterQuery = '';
        const input = document.getElementById('videoPlaylistSearchInput');
        if (input) input.value = '';
        this.updateVideoPlaylistFilterUi();
    }

    /** Применяет фильтр плейлиста (вызывается при вводе). */
    setVideoPlaylistFilter(query) {
        const normalized = typeof convertEngToRus === 'function' ? convertEngToRus(String(query || '')) : String(query || '');
        this.videoPlaylistFilterQuery = normalized;
        // Не перезаписываем поле при программной установке тем же значением.
        const input = document.getElementById('videoPlaylistSearchInput');
        if (input && input.value !== normalized && convertEngToRus(String(query || '')) !== String(query || '')) {
            input.value = normalized;
        }
        this.updateVideoPlaylistFilterUi();
        this.renderVideoPlaylistItems();
    }

    /** Обновляет подсветку поля и кнопку очистки фильтра плейлиста. */
    updateVideoPlaylistFilterUi() {
        const q = (this.videoPlaylistFilterQuery || '').trim();
        document.getElementById('videoPlaylistSearchWrapper')?.classList.toggle('query-selection', Boolean(q));
        document.getElementById('videoPlaylistSearchClear')?.classList.toggle('d-none', !q);
    }

    /** Обрабатывает Escape в модалке плейлиста: сначала сбрасывает фильтр. */
    handleVideoPlaylistEscape() {
        if (!this.isVideoPlaylistOpen()) return false;
        if ((this.videoPlaylistFilterQuery || '').trim()) {
            this.resetVideoPlaylistFilter();
            this.renderVideoPlaylistItems();
            $('#videoPlaylistSearchInput').trigger('focus');
            return true;
        }
        this.videoPlaylistModal.hide();
        return true;
    }

    /** Читает сохранённый режим воспроизведения плейлиста. */
    loadVideoPlaylistMode() {
        const fallback = STORAGE_DEFAULTS.VIDEO_PLAYLIST_MODE;
        try {
            const value = localStorage.getItem(STORAGE_KEYS.VIDEO_PLAYLIST_MODE);
            return Object.values(VIDEO_PLAYLIST_MODES).includes(value) ? value : fallback;
        } catch {
            return fallback;
        }
    }

    /** Запоминает выбранный режим воспроизведения плейлиста. */
    saveVideoPlaylistMode(mode) {
        try {
            localStorage.setItem(STORAGE_KEYS.VIDEO_PLAYLIST_MODE, mode);
        } catch {
            // Недоступное хранилище не мешает управлению очередью в этой сессии.
        }
    }

    loadExcludedVideoPlaylistItems() {
        try {
            const value = JSON.parse(localStorage.getItem(STORAGE_KEYS.VIDEO_PLAYLIST_EXCLUDED) || '[]');
            return new Set(Array.isArray(value) ? value.filter(item => typeof item === 'string') : []);
        } catch {
            return new Set();
        }
    }

    saveExcludedVideoPlaylistItems() {
        try {
            localStorage.setItem(STORAGE_KEYS.VIDEO_PLAYLIST_EXCLUDED, JSON.stringify([...this.videoPlaylistExcluded]));
        } catch {
            // Недоступное хранилище не мешает управлению очередью в этой сессии.
        }
    }

    getSelectedVideoPlaylistIndexes() {
        return this.videoPlaylist.flatMap((item, index) => item.selected ? [index] : []);
    }

    getCurrentVideoPlaylistId() {
        const itemIndex = this.videoPlaylistOrder[this.videoPlaylistCursor];
        return this.videoPlaylist[itemIndex]?.videoId || '';
    }

    isVideoPlaylistOpen() {
        return this.videoPlaylistActive;
    }

    setVideoPlaylistSelection(key, selected, persist = true) {
        const item = this.videoPlaylist.find(entry => entry.key === key);
        if (!item) return;
        item.selected = Boolean(selected);
        if (item.selected) this.videoPlaylistExcluded.delete(key);
        else this.videoPlaylistExcluded.add(key);
        if (persist) this.saveExcludedVideoPlaylistItems();

        const currentIndex = this.videoPlaylistOrder[this.videoPlaylistCursor];
        this.videoPlaylistOrder = this.getSelectedVideoPlaylistIndexes();
        if (this.videoPlaylistOrder.includes(currentIndex)) {
            this.videoPlaylistCursor = this.videoPlaylistOrder.indexOf(currentIndex);
        } else {
            this.pushVideoPlaylistHistory(currentIndex);
            this.videoPlaylistCursor = Math.min(this.videoPlaylistCursor, Math.max(0, this.videoPlaylistOrder.length - 1));
        }
        this.updateVideoPlaylistActiveItem();
        if (!this.videoPlaylistOrder.length) {
            this.videoPlaylistEnded = true;
            this.mediaController?.detach();
            document.getElementById('videoPlaylistFrameWrap')?.replaceChildren();
            document.getElementById('videoPlaylistNowPlaying').textContent = 'Отметьте видео, которые хотите воспроизводить';
        } else if (currentIndex === undefined || !this.videoPlaylistOrder.includes(currentIndex)) {
            this.playVideoPlaylistItem();
        }
        window.app?.updateUrlState();
    }

    /** Запускает текущий элемент очереди и подписывает iframe на смену состояния. */
    playVideoPlaylistItem() {
        const itemIndex = this.videoPlaylistOrder[this.videoPlaylistCursor];
        const item = this.videoPlaylist[itemIndex];
        if (!item) return;
        this.videoPlaylistEnded = false;
        this.rememberLastYouTubeVideo(item.videoId);

        const wrap = document.getElementById('videoPlaylistFrameWrap');
        const iframe = document.createElement('iframe');
        const origin = window.location.origin;
        const originParam = origin && origin !== 'null' ? `&origin=${encodeURIComponent(origin)}` : '';
        iframe.src = `https://www.youtube-nocookie.com/embed/${item.videoId}?autoplay=1&rel=0&cc_load_policy=0&enablejsapi=1${originParam}`;
        iframe.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';
        iframe.referrerPolicy = 'strict-origin-when-cross-origin';
        iframe.allowFullscreen = true;

        if (this.videoPlaylistMessageHandler) window.removeEventListener('message', this.videoPlaylistMessageHandler);
        wrap.replaceChildren(iframe);
        this.videoPlaylistMessageHandler = (event) => {
            if (event.source !== iframe.contentWindow) return;
            let data = event.data;
            if (typeof data === 'string') {
                try { data = JSON.parse(data); } catch { return; }
            }
            if (!data || typeof data !== 'object') return;
            if (data.event === 'onApiChange' || data.event === 'onReady') this.mediaController?.disableCaptions();
            const state = data?.info?.playerState ?? (data?.event === 'onStateChange' ? data.info : undefined);
            if (typeof state === 'number') this.mediaController?.handleStateChange(state);
        };
        window.addEventListener('message', this.videoPlaylistMessageHandler);
        iframe.addEventListener('load', () => {
            if (!iframe.isConnected) return;
            iframe.contentWindow?.postMessage(JSON.stringify({ event: 'listening' }), '*');
            for (const eventName of ['onStateChange', 'onApiChange', 'onReady']) {
                iframe.contentWindow?.postMessage(JSON.stringify({ event: 'command', func: 'addEventListener', args: [eventName] }), '*');
            }
            this.mediaController?.applyVolume();
            this.mediaController?.disableCaptions();
        });

        this.mediaController?.attach(iframe, { title: item.postTitle, artist: item.authorName });
        document.getElementById('videoPlaylistNowPlaying').innerHTML =
            `<button type="button" class="video-playlist-title-link" data-author-id="${escapeHtml(item.authorId)}" title="Перейти к автору">${escapeHtml(item.authorName)}</button>`
            + ' — '
            + `<button type="button" class="video-playlist-title-link" data-author-id="${escapeHtml(item.authorId)}" data-post-id="${escapeHtml(item.postId)}" title="Перейти к произведению">${escapeHtml(item.postTitle)}</button>`;
        const externalLink = document.getElementById('videoPlaylistExternal');
        externalLink.href = `https://www.youtube.com/watch?v=${item.videoId}`;
        this.updateVideoPlaylistYouTubeLabel(item);
        this.updateVideoPlaylistActiveItem();
        this.scrollVideoPlaylistActiveItemIntoView();
        return this.refreshVideoPlaylistYouTubeInfo(item);
    }

    /** Обновляет подпись YouTube в хедере и title ссылки на внешний ролик. */
    updateVideoPlaylistYouTubeLabel(item) {
        const ytLabel = this.getYouTubeTitleLabel(item.videoId);
        const header = document.getElementById('videoPlaylistNowPlaying');
        const existing = header.querySelector('.video-playlist-yt-label');
        if (ytLabel) {
            if (existing) existing.textContent = ytLabel;
            else header.insertAdjacentHTML('beforeend', `<span class="video-playlist-yt-label">${escapeHtml(ytLabel)}</span>`);
        } else {
            existing?.remove();
        }
        const externalLink = document.getElementById('videoPlaylistExternal');
        if (ytLabel) externalLink.title = ytLabel;
        else externalLink.removeAttribute('title');
    }

    /** Дозапрашивает канал и название видео при воспроизведении, если их нет в кеше. */
    async refreshVideoPlaylistYouTubeInfo(item) {
        const cached = this.getYouTubeVideoInfo(item?.videoId);
        if (!item?.videoId || (cached.title && !cached.legacy)) return;
        if (this.youtubeTitleRequested.has(item.videoId)) return;
        this.youtubeTitleRequested.add(item.videoId);
        const info = await this.loadYouTubeVideoInfo(item.videoId);
        if (!this.videoPlaylistActive || this.getCurrentVideoPlaylistId() !== item.videoId) return;
        if (!this.formatYouTubeTitleLabel(info)) return;
        this.updateVideoPlaylistYouTubeLabel(item);
        // Фильтр мог искать по каналу или названию видео — обновляем видимые строки.
        if ((this.videoPlaylistFilterQuery || '').trim()) {
            this.renderVideoPlaylistItems();
            this.scrollVideoPlaylistActiveItemIntoView();
        }
    }

    /** Прокручивает очередь так, чтобы текущий ролик оказался по центру. */
    scrollVideoPlaylistActiveItemIntoView() {
        const container = document.getElementById('videoPlaylistItems');
        const active = container?.querySelector('.video-playlist-item.active');
        if (!container || !active || typeof active.getBoundingClientRect !== 'function') return;
        const containerRect = container.getBoundingClientRect();
        const itemRect = active.getBoundingClientRect();
        const top = container.scrollTop + (itemRect.top - containerRect.top)
            - (container.clientHeight - itemRect.height) / 2;
        container.scrollTo?.({ top: Math.max(0, top), behavior: 'smooth' });
    }

    /** Автоматически повторяет видео или переходит к следующему после окончания. */
    handlePlaylistStateChange(state) {
        const code = typeof state === 'number' ? state : state?.state;
        if (code !== 0 || !this.videoPlaylistActive || this.videoPlaylistEnded) return;
        this.videoPlaylistEnded = true;
        if (this.videoPlaylistMode === 'repeat') {
            this.repeatVideoPlaylistItem();
        } else {
            this.nextVideoPlaylistItem();
            window.app?.updateUrlState();
        }
    }

    /** Повторяет текущее видео в режиме «По кругу» без пересоздания iframe. */
    repeatVideoPlaylistItem() {
        const iframe = document.getElementById('videoPlaylistFrameWrap')?.querySelector('iframe');
        if (!iframe || this.mediaController?.iframe !== iframe) return;
        // Новый iframe с autoplay может быть заблокирован политикой автовоспроизведения,
        // поэтому перематываем уже запущенный плеер через JS API.
        this.mediaController.send('seekTo', [0, true]);
        this.mediaController.play();
        this.mediaController.disableCaptions();
        this.videoPlaylistEnded = false;
    }

    /** Запоминает индекс айтема перед переходом к другому (для кнопки «Назад»). */
    pushVideoPlaylistHistory(itemIndex = this.videoPlaylistOrder[this.videoPlaylistCursor]) {
        if (itemIndex === undefined) return;
        if (this.videoPlaylistHistory.at(-1) !== itemIndex) {
            this.videoPlaylistHistory.push(itemIndex);
            if (this.videoPlaylistHistory.length > 100) this.videoPlaylistHistory.shift();
        }
    }

    /** Возвращается к уже воспроизведённым роликам, независимо от режима очереди. */
    previousVideoPlaylistItem() {
        let previousCursor;
        while (this.videoPlaylistHistory.length) {
            const candidate = this.videoPlaylistHistory.pop();
            const cursor = this.videoPlaylistOrder.indexOf(candidate);
            if (cursor >= 0) {
                previousCursor = cursor;
                break;
            }
        }
        if (previousCursor === undefined) return;
        this.videoPlaylistCursor = previousCursor;
        this.playVideoPlaylistItem();
    }

    /** Переключает плейлист на выбранную строку, запоминая предыдущий ролик. */
    selectVideoPlaylistCursor(orderIndex) {
        if (!Number.isInteger(orderIndex) || orderIndex < 0 || orderIndex >= this.videoPlaylistOrder.length) return;
        if (orderIndex === this.videoPlaylistCursor) return;
        this.pushVideoPlaylistHistory();
        this.videoPlaylistCursor = orderIndex;
        this.playVideoPlaylistItem();
    }

    /**
     * Возвращает позиции в очереди (индексы в videoPlaylistOrder),
     * доступные для перехода с учётом активного фильтра.
     */
    getVideoPlaylistFilteredCursors() {
        return this.videoPlaylistOrder
            .map((itemIndex, cursor) => ({ itemIndex, cursor }))
            .filter(({ itemIndex }) => this.isVideoPlaylistItemMatch(this.videoPlaylist[itemIndex]))
            .map(({ cursor }) => cursor);
    }

    nextVideoPlaylistItem() {
        const cursors = this.getVideoPlaylistFilteredCursors();
        if (!cursors.length) return;
        let nextCursor = null;
        if (this.videoPlaylistMode === VIDEO_PLAYLIST_MODES.RANDOM) {
            nextCursor = this.getRandomNextVideoPlaylistCursor(cursors);
        } else {
            const currentPosition = cursors.indexOf(this.videoPlaylistCursor);
            // Если текущий ролик не попадает под фильтр, начинаем с первого подходящего.
            if (currentPosition < 0) nextCursor = cursors[0];
            else if (currentPosition + 1 < cursors.length) nextCursor = cursors[currentPosition + 1];
        }
        if (nextCursor === null || nextCursor === this.videoPlaylistCursor) return;
        this.pushVideoPlaylistHistory();
        this.videoPlaylistCursor = nextCursor;
        this.playVideoPlaylistItem();
    }

    /** Выбирает случайную позицию среди доступных с учётом фильтра роликов. */
    getRandomNextVideoPlaylistCursor(cursors = this.getVideoPlaylistFilteredCursors()) {
        if (!cursors.length) return null;
        const choices = cursors.filter(cursor => cursor !== this.videoPlaylistCursor);
        if (!choices.length) return this.videoPlaylistCursor;
        return choices[Math.floor(Math.random() * choices.length)];
    }

    setVideoPlaylistMode(mode) {
        if (!Object.values(VIDEO_PLAYLIST_MODES).includes(mode)) {
            mode = STORAGE_DEFAULTS.VIDEO_PLAYLIST_MODE;
        }
        this.videoPlaylistMode = mode;
        this.saveVideoPlaylistMode(mode);
        this.updateVideoPlaylistMode();
    }

    renderVideoPlaylistItems() {
        const container = document.getElementById('videoPlaylistItems');
        if (!container) return;
        const query = (this.videoPlaylistFilterQuery || '').trim();
        const items = this.videoPlaylist
            .map((item, itemIndex) => ({ item, itemIndex }))
            .filter(({ item }) => this.isVideoPlaylistItemMatch(item));

        if (!items.length) {
            container.innerHTML = `<div class="p-3 text-muted small">Ничего не найдено</div>`;
            return;
        }

        container.innerHTML = items.map(({ item, itemIndex }) => {
            const orderIndex = this.videoPlaylistOrder.indexOf(itemIndex);
            const selected = item.selected;
            const active = selected && orderIndex === this.videoPlaylistCursor;
            const thumbUrl = this.getYouTubeThumbUrl(item.videoId, item.linkUrl);
            const thumbFallbackUrl = this.getYouTubeFallbackThumbUrl(item.videoId, item.linkUrl);
            const thumb = this.youtubeThumbFailed.has(item.videoId) ? '' :
                `<span class="video-playlist-thumb" data-yt-id="${escapeHtml(item.videoId)}" data-yt-thumb="${escapeHtml(thumbUrl)}" data-yt-thumb-fallback="${escapeHtml(thumbFallbackUrl)}"></span>`;
            const titleHtml = query ? this.highlightText(escapeHtml(item.postTitle), query) : escapeHtml(item.postTitle);
            const authorHtml = query ? this.highlightText(escapeHtml(item.authorName), query) : escapeHtml(item.authorName);
            return `<div class="video-playlist-row">
                <label class="video-playlist-selection">
                    <input type="checkbox" class="video-playlist-selection-input" data-playlist-key="${escapeHtml(item.key)}"${selected ? ' checked' : ''} aria-label="Воспроизводить: ${escapeHtml(item.postTitle)}">
                    <span class="video-playlist-checkmark" aria-hidden="true">✓</span>
                </label>
                <button type="button" class="video-playlist-item${active ? ' active' : ''}" data-playlist-item-index="${itemIndex}" data-playlist-index="${orderIndex}"${selected ? '' : ' disabled'}${active ? ' aria-current="true"' : ''}>
                    ${thumb}
                    <span class="video-playlist-item-text">
                        <span class="video-playlist-item-title">${titleHtml}</span>
                        <span class="video-playlist-item-author">${authorHtml}</span>
                    </span>
                </button>
            </div>`;
        }).join('');
        this.observeVideoPlaylistThumbs(container);
    }

    /** Обновляет выделение текущего видео, не пересоздавая строки очереди. */
    updateVideoPlaylistActiveItem() {
        const container = document.getElementById('videoPlaylistItems');
        if (!container) return;
        container.querySelectorAll('.video-playlist-item').forEach(button => {
            const itemIndex = Number(button.dataset.playlistItemIndex);
            const item = this.videoPlaylist[itemIndex];
            const orderIndex = itemIndex >= 0 ? this.videoPlaylistOrder.indexOf(itemIndex) : -1;
            const isSelected = Boolean(item?.selected);
            const isActive = isSelected && orderIndex === this.videoPlaylistCursor;

            button.dataset.playlistIndex = String(orderIndex);
            button.disabled = !isSelected;
            button.classList.toggle('active', isActive);
            if (isActive) button.setAttribute('aria-current', 'true');
            else button.removeAttribute('aria-current');
        });
    }

    /** Запрашивает превью только для видимых строк очереди плейлиста. */
    observeVideoPlaylistThumbs(container) {
        this.videoPlaylistThumbObserver?.disconnect();
        this.videoPlaylistThumbObserver = null;
        const thumbs = container.querySelectorAll('.video-playlist-thumb:not([data-loaded])');
        if (!thumbs.length) return;
        if (typeof IntersectionObserver === 'undefined') {
            thumbs.forEach(thumb => this.loadYouTubePreview(thumb));
            return;
        }
        this.videoPlaylistThumbObserver = new IntersectionObserver((entries, observer) => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                observer.unobserve(entry.target);
                this.loadYouTubePreview(entry.target);
            }
        }, { root: container, rootMargin: '80px 0px' });
        thumbs.forEach(thumb => this.videoPlaylistThumbObserver.observe(thumb));
    }

    updateVideoPlaylistMode() {
        document.querySelectorAll('input[name="videoPlaylistMode"]').forEach(input => {
            input.checked = input.value === this.videoPlaylistMode;
        });
    }

    /** Останавливает iframe и снимает обработчик событий при закрытии окна. */
    closeVideoPlaylist() {
        if (this.videoPlaylistMessageHandler) {
            window.removeEventListener('message', this.videoPlaylistMessageHandler);
            this.videoPlaylistMessageHandler = null;
        }
        this.videoPlaylistThumbObserver?.disconnect();
        this.videoPlaylistThumbObserver = null;
        this.mediaController?.detach();
        document.getElementById('videoPlaylistFrameWrap')?.replaceChildren();
        this.videoPlaylistEnded = false;
        this.videoPlaylistActive = false;
        this.videoPlaylistHistory = [];
    }


    /* ==========================================================================
       2. Навигация по Сайдбару / Sidebar Navigation
       (Перенесено из utilities.js — это DOM-операции над элементами сайдбара,
        принадлежащие уровню View)
       ========================================================================== */

    /**
     * Плавно прокручивает сайдбар к карточке автора.
     * @param {string} authorId
     */
    scrollToAuthor(authorId) {
        if (!authorId) return;
        const $container = $('#authorsList');
        const $target = $container.find(`.author-card[data-id="${authorId}"]`);
        if (!$target.length) return;

        $container.find('.author-card').removeClass('active');
        $target.addClass('active');
        $target[0].scrollIntoView({behavior: 'smooth', block: 'nearest'});
    }

    /**
     * Плавно прокручивает сайдбар к конкретному произведению автора.
     * @param {string} authorId
     * @param {string} postId
     */
    scrollToPost(authorId, postId) {
        if (!authorId || !postId) return;
        const $container = $('#authorsList');
        const $authorLink = $container.find(`.author-card[data-id="${authorId}"]`);
        if (!$authorLink.length) return;

        $container.find('.author-card').removeClass('active');
        $authorLink.addClass('active');
        $container.find('.author-post-item').removeClass('active focus-only');

        const $postLink = $authorLink
            .siblings('.author-posts-list')
            .find(`.author-post-item[data-post-id="${postId}"]`);

        if ($postLink.length) {
            $postLink.addClass('active');
            this.scrollSidebarPostIntoView(authorId, postId);
        }
    }

    /** Прокручивает сайдбар к произведению, не меняя выделения. */
    scrollSidebarPostIntoView(authorId, postId) {
        if (!authorId || !postId) return false;
        const $container = $('#authorsList');
        const $authorLink = $container.find(`.author-card[data-id="${authorId}"]`);
        const $postLink = $authorLink.siblings('.author-posts-list')
            .find(`.author-post-item[data-post-id="${postId}"]`);
        const target = $postLink[0] || $authorLink[0];
        if (!target) return false;
        target.scrollIntoView({behavior: 'smooth', block: 'nearest'});
        return Boolean($postLink.length);
    }

    /** Фокусирует произведение в полном списке без фоновой заливки. */
    focusSidebarPost(authorId, postId) {
        const $container = $('#authorsList');
        const $authorLink = $container.find(`.author-card[data-id="${authorId}"]`);
        const $postLink = $authorLink.siblings('.author-posts-list')
            .find(`.author-post-item[data-post-id="${postId}"]`);
        if (!$postLink.length) return false;

        $container.find('.author-post-item.focus-only').removeClass('active focus-only');
        $postLink.addClass('active focus-only');
        $postLink[0].scrollIntoView({behavior: 'smooth', block: 'nearest'});
        return true;
    }


    /* ==========================================================================
       3. Поиск и Подсветка / Search & Highlighting
       ========================================================================== */

    /**
     * Подсвечивает совпадения поискового запроса в HTML-тексте.
     * @param {string} htmlContent
     * @param {string} query
     * @returns {string}
     */
    highlightText(htmlContent, query) {
        const fuzzyReg = this._buildFuzzySearchRegExp(query);
        if (!fuzzyReg) return htmlContent;

        const parser = new DOMParser();
        const doc = parser.parseFromString(`<div>${htmlContent}</div>`, 'text/html');
        const container = doc.body.firstChild;
        const walk = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
        const toReplace = [];

        let node;
        while ((node = walk.nextNode())) {
            if (fuzzyReg.test(node.nodeValue)) toReplace.push(node);
        }

        toReplace.forEach(textNode => {
            const span = doc.createElement('span');
            span.innerHTML = textNode.nodeValue.replace(
                fuzzyReg,
                '<mark class="bg-warning text-dark p-0">$1</mark>'
            );
            textNode.parentNode.replaceChild(span, textNode);
        });

        return container.innerHTML;
    }

    /**
     * Строит RegExp для нечёткого поиска (е/ё, и/й, ударения).
     * @private
     */
    _buildFuzzySearchRegExp(query) {
        if (!query) return null;
        const normalized = query.trim().normalize('NFD');
        let pattern = '';

        for (const char of normalized) {
            if (/[\u0300-\u036f]/.test(char)) continue;
            const lower = char.toLowerCase();
            if (lower === 'е' || lower === 'ё') {
                pattern += '[еёЕЁ][\\u0300-\\u036f]*';
            } else if (lower === 'и' || lower === 'й') {
                pattern += '[ийИЙ][\\u0300-\\u036f]*';
            } else if (/[a-zа-яё]/i.test(char)) {
                pattern += `${this._escapeRegExp(char)}[\\u0300-\\u036f]*`;
            } else {
                pattern += this._escapeRegExp(char);
            }
        }

        return new RegExp(`(${pattern})`, 'gi');
    }

    /** @private */
    _escapeRegExp(s) {
        return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }


    /* ==========================================================================
       4. Рендеринг Сайдбара / Sidebar Rendering
       ========================================================================== */

    /**
     * Сортирует произведения по умолчанию (год → название).
     * @param {Array} posts
     */
    _sortPostsDefault(posts) {
        posts.sort((a, b) => {
            const ay = a.year || 0;
            const by = b.year || 0;
            if (ay !== by) return ay - by;
            return (a.title || '').toLowerCase().localeCompare((b.title || '').toLowerCase(), 'ru');
        });
    }

    /**
     * HTML счётчика закладок для карточки автора. Пустая строка, если закладок нет.
     * @param {number} count
     * @returns {string}
     */
    renderBookmarksCountBadge(count) {
        if (!count) return '';
        return `<span class="bookmarks-count-badge" title="Закладок: ${count}">${count}</span>`;
    }

    /** Винтажная иконка редактирования: перовая ручка с росчерком чернил. */
    renderEditIcon() {
        return `<svg class="edit-icon" xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 32 32" fill="none" aria-hidden="true" focusable="false">
            <g transform="rotate(42 16 16)">
                <path d="M12.4 17.2V6.2a3.6 3.6 0 0 1 7.2 0v11z" fill="var(--highlight-bg)" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
                <path d="M19.6 5.4c1.7.2 2.5 1.3 2.5 3v5.1" stroke="var(--accent-color)" stroke-width="1.4" stroke-linecap="round"/>
                <path d="M12.4 14.2h7.2M12.4 15.8h7.2" stroke="var(--accent-color)" stroke-width="1.2"/>
                <path d="M12.9 17.2h6.2l.6 3.6c-1.2-.8-2.3-1.1-3.7-1.1s-2.5.3-3.7 1.1z" fill="currentColor" fill-opacity=".12" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
                <path d="M12 20.8c1.2-.7 2.4-1 4-1s2.8.3 4 1l-4 8.7z" fill="var(--highlight-bg)" stroke="var(--accent-color)" stroke-width="1.5" stroke-linejoin="round"/>
                <path d="M16 29.5v-5.2" stroke="var(--accent-color)" stroke-width="1.2" stroke-linecap="round"/>
                <circle cx="16" cy="23.2" r="1" fill="var(--accent-color)"/>
            </g>
            <path d="M2.5 28.4c3 1.8 6.2 1.7 9.2-.4" stroke="var(--accent-color)" stroke-width="1.3" stroke-linecap="round" opacity=".7"/>
        </svg>`;
    }

    /**
     * Возвращает произведения автора, отфильтрованные по выбранному тегу и поисковому запросу.
     * @param {Object} author
     * @param {string} q - Поисковый запрос в нижнем регистре.
     * @returns {Array<Object>}
     */
    getFilteredAuthorPosts(author, q = '') {
        let posts = author.posts || [];
        if (app.store.selectedPostTag) {
            posts = posts.filter(p => app.store.matchesSelectedPostTag(p));
        }
        if (q) {
            posts = posts.filter(p => isPostMatch(p, q));
        }
        return posts;
    }

    /**
     * Готовит данные авторов для сайдбара: найденные произведения и счётчик для бейджа.
     * @param {Array<Object>} authors
     * @param {string} q - Поисковый запрос в нижнем регистре.
     * @returns {Array<{author: Object, authorPosts: Array<Object>, postsCount: number}>}
     */
    getSidebarAuthorItems(authors, q = '') {
        return authors.map(author => {
            const authorPosts = this.getFilteredAuthorPosts(author, q);
            this._sortPostsDefault(authorPosts);
            return { author, authorPosts, postsCount: authorPosts.length };
        });
    }

    /**
     * Отрисовывает список авторов в левом сайдбаре.
     * @param {Array}  authors
     * @param {string} selectedId
     * @param {string} selectedPostId
     * @param {string} searchQuery
     */
    renderAuthorsList(authors, selectedId, selectedPostId = null, searchQuery = '') {
        this.updatePostTagFilter();
        this.$authorsList.empty();

        const q = searchQuery.toLowerCase().trim();

        // Счётчики в шапке сайдбара должны совпадать с бейджами авторов:
        // при поиске считаем найденные произведения, а не все произведения найденных авторов.
        const authorItems = this.getSidebarAuthorItems(authors, q);
        const totalPosts = authorItems.reduce((sum, item) => sum + item.postsCount, 0);
        this.$authorsCount.text(authors.length);
        $('#authorsCountWord').text(this.getAuthorWord(authors.length));
        $('#postsCount').text(totalPosts);
        $('#postsCountWord').text(this.getPostWord(totalPosts));

        $('.authors-sidebar').toggleClass('query-selection', Boolean(q || app.store.selectedPostTag));
        $('#searchInput').closest('.search-input-wrapper').toggleClass('query-selection', Boolean(q));

        if (authors.length === 0) {
            // Пустой результат поиска и пустая библиотека — разные подсказки.
            // q непустой значит, что поиск уже идёт и авторы просто не нашлись.
            if (q) {
                this.$authorsList.html('<div class="p-3 text-muted small">Авторы не найдены&nbsp;&nbsp;&nbsp;<a class="view-all" href="#">Сбросить поиск</a></div>');
            } else if (app.store.selectedPostTag) {
                const filterDescription = app.store.selectedPostTag === POST_TAG_FILTER_WITHOUT_TAGS
                    ? 'Без тегов'
                    : `по тегу #${escapeHtml(app.store.selectedPostTag)}`;
                this.$authorsList.html(`<div class="p-3 text-muted small">По фильтру «${filterDescription}» произведений не найдено. <button type="button" class="btn btn-link btn-sm p-0 clear-post-tag-filter">Сбросить фильтр</button></div>`);
            } else {
                this.$authorsList.html(`
                    <div class="p-3 small">
                        <div class="text-muted mb-1">Библиотека пуста.</div>
                        <div class="text-muted">Загрузите демонстрационный файл <code>example.json</code> через меню <b>Данные → Загрузить...</b></div>
                    </div>`);
            }
            return;
        }

        authorItems.forEach(({ author, authorPosts, postsCount }) => {
            const isActive = author.id === selectedId;
            const avatar = author.photo || this.getInitialsAvatar(`${author.firstName} ${author.lastName}`);

            // Счётчик закладок считаем по всем произведениям автора,
            // а не по отфильтрованным поиском, — иначе бейдж «моргает» при вводе запроса.
            const bookmarksBadgeHtml = this.renderBookmarksCountBadge(app.store.countAuthorBookmarks(author));

            let postsListHtml = '';
            const showPosts = q ? authorPosts.length > 0 : (isActive && authorPosts.length > 0);

            if (showPosts) {
                const itemsHtml = authorPosts.map(p => {
                    const isPostActive = p.id === selectedPostId;
                    const bookmarkIcon = this.renderBookmarkIcon(p.id, app.store.getPostBookmark(p.id));
                    return `<span class="author-post-item d-flex align-items-center justify-content-between py-2 px-3 ${isPostActive ? 'active' : ''}" data-post-id="${p.id}">
            <span class="author-post-title-wrapper">
                <span class="author-post-title text-truncate">${this.highlightText(escapeHtml(p.title), q)}</span>
                ${bookmarkIcon}
            </span>
            ${p.year ? `<span class="author-post-year text-muted flex-shrink-0 ms-2">${p.year}</span>` : ''}
        </span>`;
                }).join('');
                postsListHtml = `<div class="author-posts-list" style="display:none;">${itemsHtml}</div>`;
            }

            const hideYears = !author.birthYear && !author.deathYear;
            let authorName = author.lastName + ' ' + author.firstName;
            authorName = this.highlightText(authorName, q);

            this.$authorsList.append(`
        <div class="author-card-wrapper">
          <span class="list-group-item list-group-item-action author-card ${isActive ? 'active' : ''} d-flex align-items-center gap-3 py-3" data-id="${author.id}">
            <div class="author-avatar-wrapper">
              <img src="${avatar}" class="author-avatar-img avatar-style" alt="${escapeHtml(author.lastName)}">
            </div>
            <div class="author-info flex-grow-1 overflow-hidden">
              <h6 class="author-name mb-0 text-truncate">${authorName}</h6>
              <span class="author-years text-muted" ${hideYears ? 'style="display:none"' : ''}>${author.birthYear || '?'} — ${author.deathYear || 'наст. вр.'}</span>
            </div>
            <span class="author-card-badges d-flex align-items-center gap-2 flex-shrink-0">
              ${bookmarksBadgeHtml}
              <span class="posts-count-badge">${postsCount}</span>
            </span>
          </span>
          ${postsListHtml}
        </div>`);
        });
    }

    /** Переключает выделение произведения в уже отрисованном списке сайдбара. */
    updateSidebarPostSelection(authorId, postId) {
        const items = [...document.querySelectorAll('.author-post-item')];
        if (!items.some(item => item.dataset.postId === postId)) return false;
        items.forEach(item => {
            item.classList.remove('focus-only');
            item.classList.toggle('active', item.dataset.postId === postId);
        });
        document.querySelectorAll('.author-card').forEach(card => {
            card.classList.toggle('active', card.dataset.id === authorId);
        });
        return true;
    }


    /* ==========================================================================
       5. Рендеринг Главной области / Main Content Rendering
       ========================================================================== */

    /**
     * Отрисовывает профиль автора (Hero) и его произведения.
     * @param {Object|null} author
     * @param {string} searchQuery
     * @param {string|null} selectedPostId
     */
    renderAuthorMain(author, searchQuery = '', selectedPostId = null, isEmptyLibrary = false) {
        if (!author) {
            // Два разных пустых состояния: библиотека пуста целиком
            // или автор просто не выбран (например, после поиска).
            this.$mainContent.html(isEmptyLibrary
                ? `<div class="text-center text-muted my-5 py-5">
                     <span class="display-1">📚</span>
                     <h4 class="mt-3">Библиотека пуста</h4>
                     <p class="mt-2 mb-3">Добавьте автора вручную<br>или загрузите демонстрационный файл <code>example.json</code>.</p>
                     <button class="btn btn-vintage-outline btn-sm" type="button" id="loadExampleBtn">Загрузить example.json</button>
                   </div>`
                : `<div class="text-center text-muted my-5 py-5">
                     <span class="display-1">📚</span>
                     <h4 class="mt-3">Выберите автора из списка слева или добавьте нового</h4>
                   </div>`);
            return;
        }

        const avatar = author.photo || this.getInitialsAvatar(`${author.firstName} ${author.lastName}`);
        const q = searchQuery.toLowerCase().trim();
        const posts = this.getFilteredAuthorPosts(author, q);
        const allPostsCount = author.posts?.length || 0;

        let searchPositions = 0;
        let searchCards = 0;
        if (q) {
            const countOccurrences = (value) => {
                const text = String(value || '').toLocaleLowerCase();
                let count = 0;
                let index = 0;
                while ((index = text.indexOf(q, index)) !== -1) {
                    count++;
                    index += q.length;
                }
                return count;
            };

            // В итоговых числах поиска показываем только совпадения в произведениях.
            // Совпадение в ФИО автора уже видно по подсветке имени и не должно
            // завышать «найдено ... в ...».
            for (const post of posts) {
                const poemMatches = countOccurrences(post.title) + countOccurrences(post.contentHtml || post.content);
                const extraMatches = countOccurrences(post.epigraph) + countOccurrences(post.note);
                searchPositions += poemMatches + extraMatches;
                if (poemMatches) searchCards++;
                if (extraMatches) searchCards++;
            }
        }

        const displayPosts = selectedPostId
            ? posts.filter(p => p.id === selectedPostId)
            : posts;

        this._sortPostsDefault(displayPosts);

        const emptyHtml = displayPosts.length  === 0;
        const postsHtml = !emptyHtml
            ? displayPosts.map(p => this.createPoemCardHtml(p, author, q)).join('')
            : `<div class="alert alert-light text-center border py-4 text-muted">
          ${app.store.selectedPostTag ? (app.store.selectedPostTag === POST_TAG_FILTER_WITHOUT_TAGS ? 'У этого автора нет произведений без тегов.' : `У этого автора нет произведений с тегом #${escapeHtml(app.store.selectedPostTag)}.`) : searchQuery ? 'В произведениях этого автора совпадений не найдено. <a class="view-all" href="#">Смотреть все</a>' : 'У этого автора пока нет сохранённых произведений'}
         </div>`;

        const hideYears = !author.birthYear && !author.deathYear;
        const currentYear = new Date().getFullYear();
        const numYears = author.birthYear ? ((author.deathYear ?? currentYear) - author.birthYear) : null;
        const ageString = numYears !== null ? ` (${numYears} ${this.getAgeWord(numYears)})` : '';
        let authorName = `${author.lastName || ''} ${author.firstName || ''} ${author.surName || ''}`.trim();
        authorName = this.highlightText(authorName, q);

        const showPostNav = !emptyHtml && allPostsCount > 1 && selectedPostId !== null;

        // Навигация и ссылка «Ещё» живут в одной строке: раньше кнопки
        // «Предыдущий/Следующий» стояли отдельным блоком под карточкой, а
        // «Ещё» — над ней, и читалось это как два несвязанных элемента.
        const morePosts = showPostNav ? `
      <div class="poem-footer-nav d-flex align-items-center gap-3 mb-2">
        <div class="poem-nav d-flex align-items-center gap-3" role="navigation" aria-label="Переход между стихотворениями">
          <button class="poem-nav-btn poem-nav-prev btn btn-link p-0" type="button" title="Предыдущее стихотворение (←)">Предыдущий</button>
          <button class="poem-nav-btn poem-nav-next btn btn-link p-0" type="button" title="Следующее стихотворение (→)">Следующий</button>
        </div>
        <a class="view-all" href="#">Ещё ${allPostsCount - 1} &gt;&gt;</a>
      </div>` : '';

        this.$mainContent.html(`
      <div class="author-profile-hero border-0">
        <div class="card-body pb-4 pt-4 d-flex align-items-center justify-content-between flex-wrap gap-4">
          <div class="d-flex align-items-center gap-4">
            <img src="${avatar}" class="hero-avatar-img avatar-style" alt="${escapeHtml(author.lastName)}">
            <div>
              <div class="hero-author-wrapper">
                <h2 class="hero-author-name mb-1">
                  <button class="hero-author-name-button" type="button">${authorName}</button>
                  <a class="author-wiki-link" href="${this.getWikiLink(authorName)}" target="_blank" rel="noopener noreferrer" aria-label="Искать автора в Википедии" title="Искать в Википедии">
                    <svg class="wikipedia-icon" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
                      <circle cx="16" cy="16" r="14" fill="none" stroke="currentColor" stroke-width="1.8" />
                      <path d="M6.5 10h4.2v1.2H9.5l2.4 8.1 2.5-8.1h-1.2V10h5v1.2h-1.4l2.5 8.1 2.4-8.1h-1.2V10h4.2v1.2h-1.1l-3.6 11.2h-1.5l-2.7-8.2-2.6 8.2h-1.5L7.6 11.2H6.5z" fill="currentColor" />
                    </svg>
                  </a>
                </h2>
                <div>
                  <button class="btn btn-link text-muted p-0 ms-2 edit-post-btn svg-button" id="editAuthorBtn" title="Редактировать" aria-label="Редактировать">${this.renderEditIcon()}</button>
                  <button class="btn btn-link text-muted p-0 ms-2 edit-post-btn svg-button" id="addPostBtn" title="Добавить произведение">
                    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="16"></line><line x1="8" y1="12" x2="16" y2="12"></line>
                    </svg>
                  </button>
                </div>
              </div>
              <div class="hero-author-meta d-flex align-items-center gap-2 text-muted">
                <span ${hideYears ? 'style="display:none"' : ''}><span class="trans">📅</span> ${author.birthYear || '?'} — ${author.deathYear || 'наст. вр.'} ${ageString}&nbsp;&nbsp;•</span>
                <span class="trans">📖</span>
                <a class="view-all" href="#">${author.posts?.length || 0} ${this.getPostWord(author.posts?.length || 0)}</a>
                <span class="poem-nav-inline" role="navigation" aria-label="Переход между стихотворениями">
                  <button class="poem-nav-arrow poem-nav-prev" type="button" title="Предыдущее стихотворение (←)" aria-label="Предыдущее стихотворение" ${allPostsCount <= 1 ? 'disabled' : ''}> &lt;&lt; </button>
                  <button class="poem-nav-arrow poem-nav-next" type="button" title="Следующее стихотворение (→)" aria-label="Следующее стихотворение" ${allPostsCount <= 1 ? 'disabled' : ''}> &gt;&gt; </button>
                </span>
                <span>${q ? `(найдено ${searchPositions} в ${searchCards})` : (app.store.selectedPostTag ? `(найдено ${posts.length})` : '')}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div class="posts-feed">
         ${postsHtml} 
         ${morePosts}
      </div>`);
    }

    /**
     * Создаёт HTML карточки произведения.
     * @param {Object} post
     * @param {Object} author
     * @param {string} query
     * @returns {string}
     */
    createPoemCardHtml(post, author, query = '') {
        // Распознавание перевода (оригинал + перевод)
        let detectText = post.content || '';
        if (!detectText && post.contentHtml) {
            const tmp = document.createElement('div');
            tmp.innerHTML = post.contentHtml;
            detectText = tmp.textContent || '';
        }
        const translation = detectTranslationPattern(detectText);
        const isParallel = translation.isTranslation && localStorage.getItem(STORAGE_KEYS.COLUMNS) === COLUMNS.PARALLEL;
        const footnotePrefix = `poem-${author.id}-${post.id}-footnote`;
        const footnoteReferences = {};

        // Нумерация строф определяется по пустым строкам и орнаментальным разделителям.
        const isStanzaDivider = (line) => {
            const marker = line.replace(/[\p{N}\s\-‐‑‒–—―−﹘﹣－_*]+/gu, '');
            if (!marker) return true;

            // Римские цифры (например, XII) и многоточия тоже служат разделителями.
            if (/^(?:\.{2,}|…+)+$/u.test(marker)) return true;
            const romanNumeral = marker.replace(/\.+$/u, '');
            return /^[IVXLCDM]+$/iu.test(romanNumeral)
                && /^(?=[MDCLXVI])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/iu.test(romanNumeral);
        };

        const getStanzaInfo = (lines) => {
            let stanzaNumber = 0;
            let hasContent = false;
            let stanzaBreakPending = false;

            return lines.map(line => {
                if (!line.trim() || isStanzaDivider(line)) {
                    if (hasContent) stanzaBreakPending = true;
                    return null;
                }

                const startsStanza = !hasContent || stanzaBreakPending;
                if (startsStanza) {
                    stanzaNumber++;
                    stanzaBreakPending = false;
                }
                hasContent = true;

                return {number: stanzaNumber, startsStanza};
            });
        };

        // Форматирует одну строку с учётом перевода
        const formatLine = (line, idx, dataIndex = null, stanzaInfo = null, startsStanza = false) => {
            if (!line.trim()) return '';
            const processed = linkFootnoteMarkers(query ? this.highlightText(line, query) : line);
            const extraClass = translation.isTranslation && translation.lineTypes[idx] === 'translate'
                ? ' poem-line--translation' : ' poem-line--original';
            const stanzaAttributes = stanzaInfo
                ? ` data-stanza-number="${stanzaInfo}"${startsStanza ? ' data-stanza-start="true"' : ''}`
                : '';
            return `<span class="poem-line${extraClass}" data-line-index="${dataIndex !== null ? dataIndex : idx}"${stanzaAttributes}>${processed}</span>`;
        };

        // Обычный режим: все строки подряд
        const formatLines = (text) => {
            if (!text) return '';
            const lines = text.split('\n');
            const stanzas = getStanzaInfo(lines);
            return lines.map((line, idx) => {
                const stanza = stanzas[idx];
                return formatLine(line, idx, null, stanza?.number, stanza?.startsStanza || false);
            }).join('\n');
        };

        // Связывает маркеры [n] с одноимёнными сносками. Для plain text
        // содержимое уже экранировано; HTML произведений обрабатывается ниже.
        const linkFootnoteMarkers = (html) => html.replace(/\[(\d+)\]/g, (marker, number) => {
            const footnote = post.footnotes?.[number];
            if (!footnote) return marker;
            const refs = footnoteReferences[number] || (footnoteReferences[number] = []);
            const refId = `${footnotePrefix}-ref-${number}-${refs.length + 1}`;
            refs.push(refId);
            const targetId = `${footnotePrefix}-${number}`;
            return `<sup><a id="${escapeHtml(refId)}" class="poem-footnote-ref" href="#${escapeHtml(targetId)}" data-footnote-target="${escapeHtml(targetId)}" title="${escapeHtml(footnote)}" aria-label="Сноска ${number}">[${number}]</a></sup>`;
        });

        // Параллельный режим: оригинал слева, перевод справа
        const buildParallelColumns = (text) => {
            if (!text) return { left: '', right: '' };
            const lines = text.split('\n');
            const stanzas = getStanzaInfo(lines);
            const leftCol = [], rightCol = [];
            const leftStanzas = new Set();
            const rightStanzas = new Set();

            lines.forEach((line, idx) => {
                const type = translation.lineTypes[idx];
                const stanza = stanzas[idx];

                if (type === 'translate') {
                    const startsStanza = stanza && !rightStanzas.has(stanza.number);
                    if (stanza) rightStanzas.add(stanza.number);
                    const span = formatLine(line, idx, rightCol.length, stanza?.number, startsStanza);
                    rightCol.push(span);
                } else if (type === 'original') {
                    const startsStanza = stanza && !leftStanzas.has(stanza.number);
                    if (stanza) leftStanzas.add(stanza.number);
                    const span = formatLine(line, idx, leftCol.length, stanza?.number, startsStanza);
                    leftCol.push(span);
                } else {
                    rightCol.push('');
                    leftCol.push('');
                }
            });

            return {
                left: `<pre class="poem-content">${leftCol.join('\n')}</pre>`,
                right: `<pre class="poem-content">${rightCol.join('\n')}</pre>`
            };
        };

        const rawContent = post.contentHtml ? post.contentHtml : escapeHtml(post.content);
        const epigraphHtml = post.epigraph
            ? `<span class="poem-epigraph">${linkFootnoteMarkers(query ? this.highlightText(escapeHtml(post.epigraph), query) : escapeHtml(post.epigraph))}</span>`
            : '';
        let bodyHtml;
        if (isParallel) {
            const cols = buildParallelColumns(rawContent);
            bodyHtml = `
                ${epigraphHtml ? `<div class="poem-text-container mt-4">${epigraphHtml}</div>` : ''}
                <div class="poem-parallel-container">
                    <div class="poem-text-container poem-parallel-col">${cols.left}</div>
                    <div class="poem-text-container poem-parallel-col">${cols.right}</div>
                </div>`;
        } else {
            bodyHtml = `<div class="poem-text-container mt-4"><pre class="poem-content">${epigraphHtml}${epigraphHtml && rawContent ? '\n' : ''}${formatLines(rawContent)}</pre></div>`;
        }
        // Ограничиваем заголовок в карточке, включая старые импортированные записи.
        const fullTitle = String(post.title || '');
        const displayTitle = fullTitle.length > 100 ? `${fullTitle.slice(0, 99).trimEnd()}…` : fullTitle;
        const titleHtml = query ? this.highlightText(escapeHtml(displayTitle), query) : escapeHtml(displayTitle);
        const noteHtml = (post.note && query) ? this.highlightText(escapeHtml(post.note), query) : escapeHtml(post.note);
        const footnotesHtml = Object.entries(post.footnotes || {}).map(([number, text]) => {
            const footnoteId = `${footnotePrefix}-${number}`;
            const firstReference = footnoteReferences[number]?.[0];
            const numberHtml = firstReference
                ? `<a class="poem-footnote-backref" href="#${escapeHtml(firstReference)}" data-footnote-target="${escapeHtml(firstReference)}" aria-label="Вернуться к маркеру сноски ${number}">${escapeHtml(number)}.</a>`
                : `<span class="poem-footnote-number">${escapeHtml(number)}.</span>`;
            return `<li id="${escapeHtml(footnoteId)}">${numberHtml} ${query ? this.highlightText(escapeHtml(text), query) : escapeHtml(text)}</li>`;
        }).join('');
        const postMatch = query && isPostMatch(post, query);
        const writtenYears = (author?.birthYear && post.year) ? post.year - author.birthYear : '';
        const yearsWord = writtenYears ? this.getAgeWord(writtenYears) : '';
        const bookmarkBtn = this.renderBookmarkButton(post.id, app.store.getPostBookmark(post.id));
        const tagControls = this.renderPostTagControls(post);

        const linksHtml = (post.links?.length > 0)
            ? `<div class="poem-links pt-2 border-top mt-3">
         <div class="poem-links-row d-flex align-items-center gap-2 flex-wrap">
           ${post.links.map(l => {
                const ytId = this.getYouTubeId(l.url);
                const icon = ytId ? '▶️' : '🔗';
                let displayUrl = l.url;
                try {
                    displayUrl = decodeURIComponent(l.url);
                } catch (error) {
                    // Если адрес содержит некорректное percent-кодирование,
                    // показываем его как есть.
                }
                // Превью не вставляем сразу: img.src тянет сеть при каждом
                // рендере, а приложение должно работать офлайн. Адрес
                // кладём в data-атрибут, картинку подгружает
                // loadYouTubeThumbnails() по наведению; без сети элемент
                // тихо исчезает (см. onerror в ui.js).
                const thumbUrl = ytId ? this.getYouTubeThumbUrl(ytId, l.url) : '';
                const thumbFallbackUrl = ytId ? this.getYouTubeFallbackThumbUrl(ytId, l.url) : '';
                const thumb = ytId ? `<span class="link-yt-tooltip" data-yt-id="${ytId}" data-yt-thumb="${thumbUrl}" data-yt-thumb-fallback="${thumbFallbackUrl}"></span>` : '';
                const linkLabel = (ytId ? this.getYouTubeTitleLabel(ytId) : '') || l.title || displayUrl;
                return `<div class="poem-link-item link-tooltip-container position-relative">
                 <a href="${escapeHtml(l.url)}" target="_blank" rel="noopener noreferrer" class="poem-link-badge"${ytId ? ` data-yt-id="${ytId}" aria-expanded="false"` : ''}>${icon} ${escapeHtml(linkLabel)}${ytId ? '' : ' ↗'}</a>
                 <button type="button" class="copy-poem-link-btn" data-url="${escapeHtml(l.url)}" title="Скопировать ссылку" aria-label="Скопировать ссылку">⧉</button>
                 ${thumb}
               </div>`;
            }).join('')}
         </div>
       </div>` : '';

        return `
      <article class="${postMatch ? 'query-selection' : ''} paper-bg-light poem-card card border-0 shadow-sm mb-4" data-author-id="${author.id}" data-post-id="${post.id}">
        <div class="card-body p-4 pt-0">
          <div class="poem-card-header d-flex align-items-center justify-content-between pb-0 border-bottom">
            <div class="post-header-wrapper">
              <h3 class="poem-title mb-0">${titleHtml}</h3>
              <div class="post-bookmark-wrapper">${bookmarkBtn}${tagControls}</div>
            </div>
            <div class="poem-header-controls d-flex align-items-center gap-2">
              <div class="poem-header-actions d-flex align-items-center gap-2">
                <button type="button" class="btn btn-link text-muted p-0 memorize-mode-btn svg-button" data-post-id="${post.id}" title="Заучивание" aria-label="Заучивание">🧠</button>
                <div class="btn-group btn-group-sm memorize-level-controls" role="group" aria-label="Уровень выучивания">
                  ${[1, 2, 3, 4, 5, 6].map(level => `<input type="radio" class="btn-check memorize-level-input" name="memorizeLevel-${escapeHtml(post.id)}" id="memorizeLevel-${escapeHtml(post.id)}-${level}" value="${level}"${level === 1 ? ' checked' : ''}><label class="btn btn-vintage-outline py-0 px-2" for="memorizeLevel-${escapeHtml(post.id)}-${level}" title="Уровень ${level}">${level}</label>`).join('')}
                </div>
                <button class="btn btn-link text-muted p-0 edit-post-btn svg-button" data-post-id="${post.id}" title="Редактировать" aria-label="Редактировать">${this.renderEditIcon()}</button>
              </div>
              ${post.year ? `<span class="poem-year-tag">${post.year} г ${writtenYears ? `, ${writtenYears} ${yearsWord}` : ''}</span>` : ''}
            </div>
          </div>
          ${bodyHtml}
          ${footnotesHtml ? `<ol class="poem-footnotes" aria-label="Сноски">${footnotesHtml}</ol>` : ''}
          ${post.note ? `<div class="poem-note-box mt-4"><span class="note-icon">💡</span> <pre class="poem-note-content">${noteHtml}</pre></div>` : ''}
          ${linksHtml}
        </div>
      </article>`;
    }


    /* ==========================================================================
       6. Кнопки и Иконки Закладок / Bookmark Controls
       ========================================================================== */

    /**
     * Создаёт HTML кнопки закладки для карточки произведения.
     * @param {string} postId
     * @param {boolean} state
     * @returns {string}
     */
    renderBookmarkButton(postId, state) {
        const active = Boolean(state);
        return `
      <button class="btn btn-link bookmark-border p-0 ms-2 bookmark-btn svg-button ${active ? 'active' : ''}" title="${active ? 'Убрать закладку (B)' : 'Поставить закладку (B)'}" data-post-id="${postId}">
        <svg class="bookmark-icon bookmark-empty ${active ? 'd-none' : ''}" xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
        </svg>
        <svg class="bookmark-icon bookmark-filled ${!active ? 'd-none' : ''}" xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
        </svg>
      </button>`;
    }

    /**
     * Создаёт HTML иконки закладки для элемента в сайдбаре.
     * @param {string} postId
     * @param {boolean} state
     * @returns {string}
     */
    renderBookmarkIcon(postId, state) {
        if (!state) return '';
        return `<svg class="bookmark-icon bookmark-filled item-bookmark-filled" xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
      </svg>`;
    }

    /** Отрисовывает теги произведения и компактное меню управления ими. */
    renderPostTagControls(post) {
        const tags = app.store.getPostTags(post);
        const selectedTag = app.store.selectedPostTag;
        const tagHtml = tags.map(tag => {
            const safeTag = escapeHtml(tag);
            const isSelected = selectedTag && selectedTag !== POST_TAG_FILTER_WITHOUT_TAGS
                && tag.toLocaleLowerCase() === selectedTag.toLocaleLowerCase();
            const label = isSelected
                ? `<mark class="bg-warning text-dark p-0">#${safeTag}</mark>`
                : `#${safeTag}`;
            return `<span class="post-tag-item">${label}<button type="button" class="post-tag-remove" data-post-id="${escapeHtml(post.id)}" data-tag="${safeTag}" title="Удалить тег #${safeTag}" aria-label="Удалить тег #${safeTag}">×</button></span>`;
        }).join('');
        const options = app.store.getPostTagCounts().map(([tag]) => `<option value="${escapeHtml(tag)}">#${escapeHtml(tag)}</option>`).join('');
        return `<div class="post-tags-control" data-post-id="${escapeHtml(post.id)}">
          ${tagHtml}
          <button type="button" class="post-tag-add" title="Добавить тег" aria-label="Добавить тег">+</button>
          <form class="post-tag-form d-none">
            <select class="form-select form-select-sm post-tag-existing" aria-label="Выбрать тег"><option value="">Новый тег…</option>${options}</select>
            <input class="form-control form-control-sm post-tag-input" type="text" maxlength="40" placeholder="Название тега" aria-label="Название нового тега">
            <button class="btn btn-sm btn-vintage-outline" type="submit">Добавить</button>
          </form>
        </div>`;
    }

    /** Обновляет блок тегов одной карточки, не затрагивая её содержимое и плееры. */
    updatePostTagControls(postId) {
        const post = (app.store.data.authors || [])
            .flatMap(author => author.posts || [])
            .find(item => item.id === postId);
        if (!post) return false;

        const control = [...document.querySelectorAll('.post-tags-control')]
            .find(element => element.dataset.postId === postId);
        if (control) {
            const replacement = document.createElement('template');
            replacement.innerHTML = this.renderPostTagControls(post).trim();
            control.replaceWith(replacement.content.firstElementChild);
        }
        this.updatePostTagFilter();
        return true;
    }

    /** Обновляет список тегов и количества в фильтре шапки. */
    updatePostTagFilter() {
        const $toggle = $('#postTagFilter');
        const $menu = $('#postTagFilterMenu');
        if (!$toggle.length || !$menu.length) return;
        const selected = app.store.selectedPostTag;
        const options = [
            { value: '', label: 'Все теги' },
            { value: POST_TAG_FILTER_WITHOUT_TAGS, label: `Без тегов (${app.store.getUntaggedPostCount()})` },
            ...app.store.getPostTagCounts().map(([tag, count]) => ({ value: tag, label: `#${tag} (${count})` }))
        ];
        let selectedOption = options.find(option => option.value === selected);
        if (!selectedOption) {
            app.store.selectedPostTag = '';
            selectedOption = options[0];
        }
        $toggle.find('.post-tag-filter-label').text(selectedOption.label);
        $toggle.attr('aria-label', `Фильтр по тегам: ${selectedOption.label}`);
        $menu.html(options.map(option => `
            <button type="button" class="post-tag-filter-option" role="menuitemradio" aria-checked="${option.value === selectedOption.value}" data-value="${escapeHtml(option.value)}">
                ${escapeHtml(option.label)}
            </button>`).join(''));
        $toggle.closest('.post-tag-filter-wrapper').toggleClass('query-selection', Boolean(app.store.selectedPostTag));
        $toggle.toggleClass('post-tag-filter-default', !app.store.selectedPostTag);
        $('#clearPostTagFilter').toggleClass('invisible', !app.store.selectedPostTag);
    }


    /* ==========================================================================
       7. Модальные окна / Modals
       ========================================================================== */

    /**
     * Открывает модалку создания/редактирования автора.
     * @param {Object|null} author
     */
    openAuthorModal(author = null) {
        $('#authorForm')[0].reset();
        $('#authorId').val('');
        $('#authorPhotoBase64').val('');
        $('#authorPhotoUrlInput').val('');
        $('#photoModeFile').prop('checked', true).trigger('change');

        const defaultPlaceholder = "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><circle cx='50' cy='50' r='50' fill='%23d8c8b8'/><text x='50%' y='55%' font-size='35' text-anchor='middle' dominant-baseline='middle' fill='%235c4a3e'>📷</text></svg>";

        if (author) {
            $('#authorModalLabel').text('Редактировать автора');
            $('#authorId').val(author.id);
            $('#authorLastName').val(author.lastName);
            $('#authorFirstName').val(author.firstName);
            $('#authorSurName').val(author.surName || '');
            $('#authorBirthYear').val(author.birthYear || '');
            $('#authorDeathYear').val(author.deathYear || '');

            if (author.photo) {
                $('#authorPhotoBase64').val(author.photo);
                $('#authorPhotoPreview').attr('src', author.photo);
                $('#removePhotoBtn').removeClass('d-none');
            } else {
                $('#authorPhotoPreview').attr('src', defaultPlaceholder);
                $('#removePhotoBtn').addClass('d-none');
            }
            $('#deleteAuthorBtn').removeClass('d-none');
        } else {
            $('#authorModalLabel').text('Добавить автора');
            $('#authorPhotoPreview').attr('src', defaultPlaceholder);
            $('#removePhotoBtn').addClass('d-none');
            $('#deleteAuthorBtn').addClass('d-none');
        }

        this.authorModal.show();
    }

    /** Закрывает модалку автора. */
    closeAuthorModal() {
        this.authorModal.hide();
    }

    /**
     * Открывает модалку создания/редактирования произведения.
     * @param {Object|null} post
     * @param {string|null} currentAuthorId
     * @param {Array} authors
     */
    openPostModal(post = null, currentAuthorId = null, authors = []) {
        $('#postForm')[0].reset();
        $('#postId').val('');
        $('#postAuthorId').val('');
        $('#postAuthorSearch').val('');
        $('#linksListContainer').empty();
        $('#footnotesListContainer').empty();
        $('#authorSearchDropdown').addClass('d-none').empty();
        $('.post-optional-toggle').attr('aria-expanded', 'false').find('.optional-toggle-icon').text('＋');
        $('#postEpigraphSection, #postNoteSection').addClass('d-none');

        if (post) {
            $('#postModalLabel').text('Редактировать произведение');
            $('#postId').val(post.id);
            $('#postTitle').val(post.title);
            $('#postYear').val(post.year || '');
            $('#postEpigraph').val(post.epigraph || '');
            $('#postNote').val(post.note || '');
            if (String(post.epigraph || '').trim()) {
                $('#postEpigraphSection').removeClass('d-none');
                $('.post-optional-toggle[data-target="#postEpigraphSection"]').attr('aria-expanded', 'true').find('.optional-toggle-icon').text('－');
            }
            if (String(post.note || '').trim()) {
                $('#postNoteSection').removeClass('d-none');
                $('.post-optional-toggle[data-target="#postNoteSection"]').attr('aria-expanded', 'true').find('.optional-toggle-icon').text('－');
            }

            const postAuthor = authors.find(a => a.id === post.authorId);
            if (postAuthor) {
                $('#postAuthorId').val(postAuthor.id);
                $('#postAuthorSearch').val(`${postAuthor.lastName} ${postAuthor.firstName}`);
            }

            if (post.contentHtml) {
                $('#useHtmlToggle').prop('checked', true);
                $('#plainTextContainer').addClass('d-none');
                $('#htmlTextContainer').removeClass('d-none');
                $('#postContentHtml').val(post.contentHtml);
                $('#postContent').val('');
            } else {
                $('#useHtmlToggle').prop('checked', false);
                $('#plainTextContainer').removeClass('d-none');
                $('#htmlTextContainer').addClass('d-none');
                $('#postContent').val(post.content || '');
                $('#postContentHtml').val('');
            }

            (post.links || []).forEach(l => this.addLinkRow(l.title, l.url));
            Object.entries(post.footnotes || {}).forEach(([number, text]) => this.addFootnoteRow(number, text));
            $('#deletePostBtn').removeClass('d-none');
        } else {
            $('#postModalLabel').text('Добавить произведение');
            $('#useHtmlToggle').prop('checked', false);
            $('#plainTextContainer').removeClass('d-none');
            $('#htmlTextContainer').addClass('d-none');
            $('#deletePostBtn').addClass('d-none');

            if (currentAuthorId) {
                const a = authors.find(a => a.id === currentAuthorId);
                if (a) {
                    $('#postAuthorId').val(a.id);
                    $('#postAuthorSearch').val(`${a.lastName} ${a.firstName}`);
                }
            }
        }

        this.postModal.show();
    }

    /** Закрывает модалку произведения. */
    closePostModal() {
        this.postModal.hide();
    }

    /**
     * Отрисовывает автокомплит авторов в модалке произведения.
     * @param {Array} authors
     * @param {string} query
     */
    renderAuthorSearchDropdown(authors, query) {
        const $dropdown = $('#authorSearchDropdown');
        $dropdown.empty();

        if (!query?.trim()) {
            $dropdown.addClass('d-none');
            return;
        }

        const filtered = authors.filter(a => isAuthorMatch(a, query.toLowerCase().trim()));

        if (filtered.length === 0) {
            $dropdown.html('<div class="p-2 text-muted small text-center">Ничего не найдено</div>');
        } else {
            filtered.forEach(author => {
                const avatar = author.photo || this.getInitialsAvatar(`${author.firstName} ${author.lastName}`);
                $dropdown.append(`
                    <div class="author-search-item" data-author-id="${author.id}">
                        <img src="${avatar}" alt="">
                        <div class="author-search-item-info">
                            <div class="author-search-item-name">${escapeHtml(author.lastName)} ${escapeHtml(author.firstName)}</div>
                            <div class="author-search-item-years">${author.birthYear || '?'} — ${author.deathYear || 'наст. вр.'}</div>
                        </div>
                    </div>`);
            });
        }

        $dropdown.removeClass('d-none');
    }

    /**
     * Добавляет строку ввода ссылки в форму произведения.
     * @param {string} title
     * @param {string} url
     * @param {boolean} focusUrl
     */
    addLinkRow(title = '', url = '', focusUrl = false) {
        $('#linksListContainer').append(`
      <div class="link-row d-flex gap-2 align-items-center">
        <input type="text" class="form-control form-control-sm link-title-input" placeholder="Название (опционально)" value="${escapeHtml(title)}">
        <input type="url"  class="form-control form-control-sm link-url-input"   placeholder="https://..." value="${escapeHtml(url)}">
        <button type="button" class="btn btn-outline-danger btn-sm remove-link-btn">✕</button>
      </div>`);

        if (focusUrl) {
            $('#linksListContainer .link-row:last .link-url-input').focus();
        }
    }

    /** Добавляет редактируемую сноску в форму произведения. */
    addFootnoteRow(number = '', text = '', focusText = false) {
        $('#footnotesListContainer').append(`
      <div class="footnote-row d-flex gap-2 align-items-start">
        <input type="number" min="1" step="1" class="form-control form-control-sm footnote-number-input" placeholder="№" value="${escapeHtml(number)}" aria-label="Номер сноски" style="max-width: 90px;">
        <textarea class="form-control form-control-sm footnote-text-input" rows="2" placeholder="Текст сноски" aria-label="Текст сноски">${escapeHtml(text)}</textarea>
        <button type="button" class="btn btn-outline-danger btn-sm remove-footnote-btn" aria-label="Удалить сноску">✕</button>
      </div>`);
        if (focusText) $('#footnotesListContainer .footnote-row:last .footnote-text-input').trigger('focus');
    }


    /* ==========================================================================
       8. Выпадающее меню Закладок / Bookmarks Dropdown
       ========================================================================== */

    /**
     * Генерирует HTML выпадающего меню со списком произведений.
     * @param {Array}  posts
     * @param {string} title
     * @param {string} customClass
     * @returns {string}
     */
    renderPostsDropdown(posts, title = '', customClass = '') {
        if (!posts?.length) return '';

        const items = posts.map(post => {
            const author = app.store.getAuthorById(post.authorId);
            return `<li>
              <div class="dropdown-item timeline-post-link" data-post-id="${post.id}">
                <div class="author-time-item-left">
                  <span class="author-time-item">${author ? escapeHtml(author.lastName) + ':' : ''}</span>
                  <span class="text-truncate">${escapeHtml(post.title)}</span>
                </div>
              </div>
            </li>`;
        }).join('');

        return `<div class="timeline-dropdown-menu shadow-sm ${customClass}">
            ${title ? `<div class="timeline-dropdown-header">${escapeHtml(String(title))}</div>` : ''}
            <ul class="list-unstyled mb-0">${items}</ul>
        </div>`;
    }

    /**
     * Генерирует HTML выпадающего меню закладок.
     * @returns {string}
     */
    renderBookmarksDropdown() {
        const bookmarkedPosts = [];
        app.store.data.authors.forEach(author => {
            (author.posts || []).forEach(post => {
                if (app.store.getPostBookmark(post.id)) {
                    bookmarkedPosts.push({...post, authorId: author.id});
                }
            });
        });

        const title = `Закладки (${bookmarkedPosts.length})`;
        if (bookmarkedPosts.length === 0) {
            return `<div class="timeline-dropdown-menu shadow-sm show">
                <div class="timeline-dropdown-header">${title}</div>
                <div class="p-3 text-muted text-center style-sm">Нет закладок</div>
            </div>`;
        }

        sortPosts(bookmarkedPosts);

        return this.renderPostsDropdown(bookmarkedPosts, title, 'show');
    }

    /**
     * Переключает видимость меню закладок.
     * @param {HTMLElement} container
     */
    toggleBookmarksMenu(container) {
        const dropdownContainer = container.querySelector('.bookmarks-dropdown-container');
        if (dropdownContainer.innerHTML.trim() !== '') {
            dropdownContainer.innerHTML = '';
        } else {
            dropdownContainer.innerHTML = this.renderBookmarksDropdown();
        }
    }


    /* ==========================================================================
       9. Хелперы форматирования / Format Helpers
       ========================================================================== */

    /**
     * Создаёт SVG-аватар с инициалами автора.
     * @param {string} name
     * @returns {string} data-URI
     */
    getInitialsAvatar(name) {
        const initials = name.split(' ').filter(Boolean).map(n => n[0]).join('').slice(0, 2).toUpperCase();
        return `data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><circle cx='50' cy='50' r='50' fill='%23d8c8b8'/><text x='50%' y='55%' font-size='35' text-anchor='middle' dominant-baseline='middle' fill='%235c4a3e'>${initials || '?'}</text></svg>`;
    }

    /**
     * Возвращает ссылку на поиск автора в Википедии.
     * @param {string} authorName
     * @returns {string}
     */
    getWikiLink(authorName) {
        return authorName
            ? `https://ru.wikipedia.org/w/index.php?search=${encodeURIComponent(authorName.trim())}`
            : '#';
    }

    /**
     * Склоняет слово «произведение/произведения/произведений» по числу.
     * Используется в бейджах, где рядом стоит само число: «3 произведения».
     * @param {number} n
     * @returns {string}
     */
    getPostWord(n) {
        const abs = Math.abs(Number(n) || 0);
        const mod = abs % 100;
        const last = abs % 10;
        if (mod >= 11 && mod <= 14) return 'произведений';
        if (last === 1) return 'произведение';
        if (last >= 2 && last <= 4) return 'произведения';
        return 'произведений';
    }

    /** Склоняет слово «автор» по количеству. @param {number} n @returns {string} */
    getAuthorWord(n) {
        const abs = Math.abs(Number(n) || 0);
        const mod = abs % 100;
        const last = abs % 10;
        if (mod >= 11 && mod <= 14) return 'авторов';
        if (last === 1) return 'автор';
        if (last >= 2 && last <= 4) return 'автора';
        return 'авторов';
    }

    /**
     * Склоняет слово «год/года/лет» по числу.
     * @param {number} age
     * @returns {string}
     */
    getAgeWord(age) {
        if (age === null || age === undefined || isNaN(age)) return '';
        const abs = Math.abs(Number(age));
        const mod = abs % 100;
        const last = abs % 10;
        if (mod >= 11 && mod <= 14) return 'лет';
        if (last === 1) return 'год';
        if (last >= 2 && last <= 4) return 'года';
        return 'лет';
    }

    /**
     * Извлекает ID видео YouTube из ссылки.
     * @param {string} url
     * @returns {string|null}
     */
    /**
     * Извлекает ID видео YouTube из ссылки.
     * @param {string} url - Ссылка на YouTube.
     * @returns {string|null} 11-символьный ID видео или null.
     */
    getYouTubeId(url) {
        if (!url) return null;
        try {
            const parsed = new URL(url);
            const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
            let id = null;
            if (host === 'youtu.be') {
                id = parsed.pathname.split('/').filter(Boolean)[0];
            } else if (['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com'].includes(host)) {
                id = parsed.searchParams.get('v');
                if (!id) id = parsed.pathname.match(/^\/(?:embed|shorts|live)\/([^/]+)/)?.[1] || null;
            }
            return id && /^[\w-]{11}$/.test(id) ? id : null;
        } catch (error) {
            return null;
        }
    }

    /**
     * Адрес превью видео YouTube. Для Shorts используется вертикальный кадр.
     * Один и тот же URL используется в подсказках ссылок и в плейлисте,
     * поэтому браузер переиспользует уже загруженную картинку из кеша.
     * @param {string} videoId - 11-символьный ID видео.
     * @returns {string}
     */
    getYouTubeThumbUrl(videoId, sourceUrl = '') {
        let isShortsUrl = false;
        try {
            isShortsUrl = new URL(sourceUrl).pathname.startsWith('/shorts/');
        } catch {
            // Ссылка может отсутствовать; используем обычный формат превью.
        }
        return `https://i.ytimg.com/vi/${videoId}/${isShortsUrl ? 'oar2' : 'hqdefault'}.jpg`;
    }

    /** Стандартное горизонтальное превью на случай отсутствия вертикального Shorts. */
    getYouTubeFallbackThumbUrl(videoId, sourceUrl = '') {
        return this.getYouTubeThumbUrl(videoId, sourceUrl).includes('/oar2.jpg')
            ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
            : '';
    }

    /** Закрывает активный встроенный плеер YouTube и отвязывает медиаконтроллер. */
    closeYouTubePlayer() {
        const existingPlayer = document.querySelector('.link-yt-player');
        if (!existingPlayer) return;
        const oldBlock = existingPlayer.closest('.poem-links');
        existingPlayer.remove();
        this.mediaController?.detach();
        oldBlock?.querySelectorAll('.poem-link-badge[data-yt-id][aria-expanded="true"]')
            .forEach((el) => el.setAttribute('aria-expanded', 'false'));
        // Возвращаем подсказки, скрытые на время работы плеера.
        oldBlock?.querySelectorAll('.link-yt-tooltip[data-player-hidden]').forEach((el) => {
            delete el.dataset.playerHidden;
            el.style.removeProperty('display');
        });
    }

    /**
     * Показывает или закрывает встроенный плеер YouTube.
     * Плеер один на блок ссылок: показывается под списком ссылок и
     * переключается на другое видео без перестройки вёрстки ссылок.
     * @param {HTMLElement} target - Ссылка или кнопка закрытия.
     */
    toggleYouTubePlayer(target) {
        const isClose = target.classList?.contains('link-yt-player-close');
        const existingPlayer = document.querySelector('.link-yt-player');

        if (isClose) {
            this.closeYouTubePlayer();
            return;
        }

        const link = target.closest('.poem-link-badge[data-yt-id]');
        const linksBlock = link?.closest('.poem-links');
        const linkItem = link?.closest('.poem-link-item');
        if (!link || !linksBlock || !linkItem) return;

        const videoId = link.dataset.ytId;
        if (!videoId || !/^[\w-]{11}$/.test(videoId)) return;
        this.rememberLastYouTubeVideo(videoId);

        // Повторный клик по активной ссылке закрывает общий плеер.
        if (existingPlayer
            && existingPlayer.dataset.videoId === videoId
            && existingPlayer.closest('.poem-links') === linksBlock) {
            this.closeYouTubePlayer();
            return;
        }

        // Один плеер на страницу: убираем старый, чтобы не ломать вёрстку других ссылок.
        if (existingPlayer) this.closeYouTubePlayer();
        document.querySelectorAll('.poem-link-badge[data-yt-id][aria-expanded="true"]')
            .forEach((el) => el.setAttribute('aria-expanded', 'false'));

        // Не удаляем подсказку, а временно прячем: после закрытия плеера
        // превью появится снова без повторной загрузки картинки.
        const tooltip = linkItem.querySelector('.link-yt-tooltip');
        if (tooltip) {
            tooltip.dataset.playerHidden = '1';
            tooltip.style.display = 'none';
        }
        const player = document.createElement('div');
        player.className = 'link-yt-player';
        player.dataset.videoId = videoId;

        const frameWrap = document.createElement('div');
        frameWrap.className = 'link-yt-frame-wrap';

        const iframe = document.createElement('iframe');
        const origin = window.location.origin;
        const originParam = (origin && origin !== 'null') ? `&origin=${encodeURIComponent(origin)}` : '';
        iframe.src = `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&rel=0&loop=1&playlist=${videoId}&cc_load_policy=0&enablejsapi=1${originParam}`;
        // iframe.title = `YouTube: ${link.textContent.trim()}`;
        iframe.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';
        iframe.referrerPolicy = 'strict-origin-when-cross-origin';
        iframe.allowFullscreen = true;
        frameWrap.appendChild(iframe);

        // Запасной повтор через JS API: параметр loop у embed работает ненадёжно,
        // поэтому по окончании видео (state=0) перематываем в начало и запускаем снова.
        const onMessage = (e) => {
            if (!player.isConnected) {
                window.removeEventListener('message', onMessage);
                return;
            }
            if (e.source !== iframe.contentWindow) return;
            let data = e.data;
            if (typeof data === 'string') {
                try { data = JSON.parse(data); } catch { return; }
            }
            if (!data || typeof data !== 'object') return;
            if (data.event === 'onApiChange' || data.event === 'onReady') {
                this.mediaController?.disableCaptions();
            }
            const state = data?.info?.playerState ?? (data?.event === 'onStateChange' ? data.info : undefined);
            if (typeof state === 'number') this.mediaController?.handleStateChange(state);
            if (state === 0) {
                iframe.contentWindow?.postMessage(JSON.stringify({ event: 'command', func: 'seekTo', args: [0, true] }), '*');
                iframe.contentWindow?.postMessage(JSON.stringify({ event: 'command', func: 'playVideo', args: [] }), '*');
            }
        };
        window.addEventListener('message', onMessage);
        iframe.addEventListener('load', () => {
            // Подписка на события плеера (протокол YouTube iframe widget).
            iframe.contentWindow?.postMessage(JSON.stringify({ event: 'listening' }), '*');
            // Каждое событие подписывается отдельной командой (протокол addEventListener).
            for (const eventName of ['onStateChange', 'onApiChange', 'onReady']) {
                iframe.contentWindow?.postMessage(JSON.stringify({ event: 'command', func: 'addEventListener', args: [eventName] }), '*');
            }
            // Первая команда setVolume могла уйти до готовности JS API.
            this.mediaController?.applyVolume();
            this.mediaController?.disableCaptions();
            // Модуль субтитров подгружается асинхронно — повторяем несколько раз.
            for (const delay of [300, 1000, 2500]) {
                setTimeout(() => {
                    if (player.isConnected && this.mediaController?.iframe === iframe) {
                        this.mediaController.disableCaptions();
                    }
                }, delay);
            }
        });

        player.appendChild(frameWrap);

        const footer = document.createElement('div');
        footer.className = 'link-yt-player-footer';

        const closeButton = document.createElement('button');
        closeButton.type = 'button';
        closeButton.className = 'link-yt-player-close';
        closeButton.setAttribute('aria-label', 'Закрыть плеер');
        closeButton.textContent = 'Свернуть';
        footer.appendChild(closeButton);
        // Громкость остаётся слева от ссылки на YouTube, как в модалке плейлиста.
        const volumeControl = document.createElement('div');
        volumeControl.className = 'link-yt-volume-control';
        volumeControl.setAttribute('role', 'group');
        volumeControl.setAttribute('aria-label', 'Громкость плеера');
        // Разметка статическая, пользовательские данные в неё не подставляются.
        volumeControl.innerHTML = `
            <button type="button" class="link-yt-volume-icon" data-yt-mute aria-label="Без звука" data-muted="false">
                <svg class="volume-icon-svg" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                    <path class="volume-icon-speaker" d="M11 5 6 9H3v6h3l5 4V5Z" />
                    <path class="volume-icon-waves" d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" />
                    <path class="volume-icon-slash" d="m16 9 5 6m0-6-5 6" />
                </svg>
            </button>
            <input type="range" class="link-yt-volume" min="0" max="100" step="10" aria-label="Громкость">
            <span class="link-yt-volume-value" aria-live="polite"></span>`;
        footer.appendChild(volumeControl);

        const externalLink = document.createElement('a');
        externalLink.className = 'link-yt-open-external';
        externalLink.href = link.href;
        externalLink.target = '_blank';
        externalLink.rel = 'noopener noreferrer';
        externalLink.textContent = 'YouTube ↗';
        footer.appendChild(externalLink);
        player.appendChild(footer);

        const rightHandle = document.createElement('div');
        rightHandle.className = 'link-yt-resize-handle link-yt-resize-handle-right';
        rightHandle.dataset.resizeMode = 'right';
        rightHandle.title = 'Потяните, чтобы изменить размер';
        player.appendChild(rightHandle);

        const cornerHandle = document.createElement('div');
        cornerHandle.className = 'link-yt-resize-handle link-yt-resize-handle-corner';
        cornerHandle.dataset.resizeMode = 'corner';
        cornerHandle.title = 'Потяните, чтобы изменить размер';
        player.appendChild(cornerHandle);

        this.applySavedYouTubePlayerSize(player, frameWrap);
        this.bindYouTubePlayerResize(player, frameWrap, rightHandle, cornerHandle);

        linksBlock.appendChild(player);
        link.setAttribute('aria-expanded', 'true');

        const card = link.closest('.poem-card');
        const title = card?.querySelector('.poem-title')?.textContent.trim() || link.textContent.trim();
        this.mediaController?.attach(iframe, { title, artist: 'Поэтическая Полка' });
    }

    /**
     * Синхронизирует ползунок и индикатор громкости активного YouTube-плеера.
     * @param {Object} state - Состояние от YouTubeMediaController.
     */
    updateYouTubeControls(state) {
        const player = this.videoPlaylistActive
            ? document.getElementById('videoPlaylistModal')
            : document.querySelector('.link-yt-player');
        if (!player) return;
        const volumeIcon = player.querySelector('.link-yt-volume-icon');
        const volumeInput = player.querySelector('.link-yt-volume');
        const volumeValue = player.querySelector('.link-yt-volume-value');
        const silent = state.muted || state.volume === 0;
        if (volumeIcon) {
            volumeIcon.dataset.muted = String(silent);
            volumeIcon.setAttribute('aria-label', silent ? 'Включить звук' : 'Без звука');
        }
        if (volumeInput) volumeInput.value = state.volume;
        if (volumeValue) volumeValue.textContent = `${silent ? 0 : state.volume}%`;
    }

    /**
     * Применяет сохранённый размер YouTube-плеера из localStorage.
     * @param {HTMLElement} player - Контейнер плеера.
     * @param {HTMLElement} frameWrap - Обёртка iframe.
     */
    applySavedYouTubePlayerSize(player, frameWrap) {
        const savedWidth = Number(localStorage.getItem(STORAGE_KEYS.YT_PLAYER_WIDTH));
        const savedHeight = Number(localStorage.getItem(STORAGE_KEYS.YT_PLAYER_HEIGHT));
        if (Number.isFinite(savedWidth) && savedWidth >= 280) {
            player.style.width = `${Math.round(savedWidth)}px`;
            player.style.maxWidth = '100%';
        }
        if (Number.isFinite(savedHeight) && savedHeight >= 158) {
            frameWrap.style.height = `${Math.round(savedHeight)}px`;
            player.classList.add('is-resized');
        }
    }

    /**
     * Вешает изменение размера плеера мышью за правую сторону или угол.
     * Размер сохраняется в localStorage и применяется к следующим плеерам.
     * @param {HTMLElement} player - Контейнер плеера.
     * @param {HTMLElement} frameWrap - Обёртка iframe.
     * @param {HTMLElement} rightHandle - Ручка справа.
     * @param {HTMLElement} cornerHandle - Ручка в углу.
     */
    bindYouTubePlayerResize(player, frameWrap, rightHandle, cornerHandle) {
        const minWidth = 280;
        const minHeight = 158;
        const getMaxWidth = () => {
            const parentWidth = player.parentElement?.clientWidth || player.getBoundingClientRect().width || minWidth;
            return Math.max(minWidth, parentWidth);
        };

        const startResize = (event, mode) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();

            const startX = event.clientX;
            const startY = event.clientY;
            const startWidth = player.getBoundingClientRect().width;
            const startHeight = frameWrap.getBoundingClientRect().height;
            player.classList.add('is-resizing');

            const onMove = (moveEvent) => {
                const maxWidth = getMaxWidth();
                const nextWidth = Math.min(maxWidth, Math.max(minWidth, startWidth + (moveEvent.clientX - startX)));
                player.style.width = `${Math.round(nextWidth)}px`;
                player.style.maxWidth = '100%';

                if (mode === 'corner') {
                    const nextHeight = Math.max(minHeight, startHeight + (moveEvent.clientY - startY));
                    frameWrap.style.height = `${Math.round(nextHeight)}px`;
                    player.classList.add('is-resized');
                }
            };

            const onUp = () => {
                player.classList.remove('is-resizing');
                window.removeEventListener('pointermove', onMove);
                window.removeEventListener('pointerup', onUp);
                window.removeEventListener('pointercancel', onUp);

                const width = Math.round(player.getBoundingClientRect().width);
                localStorage.setItem(STORAGE_KEYS.YT_PLAYER_WIDTH, String(width));

                if (mode === 'corner') {
                    const height = Math.round(frameWrap.getBoundingClientRect().height);
                    localStorage.setItem(STORAGE_KEYS.YT_PLAYER_HEIGHT, String(height));
                } else {
                    // При ресайзе только за правую сторону сохраняем ширину,
                    // а высоту возвращаем к авто-пропорции 16:9.
                    localStorage.removeItem(STORAGE_KEYS.YT_PLAYER_HEIGHT);
                    frameWrap.style.height = '';
                    player.classList.remove('is-resized');
                }
            };

            window.addEventListener('pointermove', onMove);
            window.addEventListener('pointerup', onUp);
            window.addEventListener('pointercancel', onUp);
        };

        rightHandle.addEventListener('pointerdown', (e) => startResize(e, 'right'));
        cornerHandle.addEventListener('pointerdown', (e) => startResize(e, 'corner'));
    }

    /**
     * Подгружает превью YouTube по наведению на ссылку.
     *
     * Превью — единственное место в приложении, где нужна сеть, и оно
     * необязательное: при первом наведении (или фокусе с клавиатуры) в
     * контейнер вставляется <img>. Если сети нет или превью недоступно,
     * контейнер удаляется, ссылка продолжает работать как обычная.
     *
     * @param {Event} e - Событие наведения (mouseover или focusin).
     */
    loadYouTubeThumbnails(e) {
        const tooltipContainer = e.target.closest('.link-tooltip-container');
        const container = tooltipContainer ? tooltipContainer.querySelector('.link-yt-tooltip') : null;
        if (container) this.loadYouTubePreview(container);
    }

    /** Читает постоянный кеш названий YouTube-видео и каналов из localStorage. */
    loadYouTubeTitleCache() {
        try {
            const value = JSON.parse(localStorage.getItem(STORAGE_KEYS.YT_TITLE_CACHE) || 'null');
            if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
            // Раньше кеш хранил просто строку title — приводим к новому формату.
            const normalized = {};
            for (const [id, entry] of Object.entries(value)) {
                // Старый строковый кеш помечаем: при следующем клике дозапросим канал.
                if (typeof entry === 'string') normalized[id] = { title: entry, author: '', legacy: true };
                else if (entry && typeof entry === 'object') {
                    normalized[id] = {
                        title: typeof entry.title === 'string' ? entry.title : '',
                        author: typeof entry.author === 'string' ? entry.author : ''
                    };
                }
            }
            return normalized;
        } catch {
            // Повреждённый JSON не мешает запросить данные заново.
        }
        return {};
    }

    /** Возвращает закэшированные данные видео { title, author } или пустой объект. */
    getYouTubeVideoInfo(videoId) {
        return this.youtubeTitleCache[videoId] || { title: '', author: '' };
    }

    /** Собирает подпись плашки: «Канал: Название», а без канала — просто название. */
    formatYouTubeTitleLabel(info) {
        const title = String(info?.title || '').trim();
        const author = String(info?.author || '').trim();
        if (!title) return '';
        return author && author.toLowerCase() !== title.toLowerCase() ? `${author}: ${title}` : title;
    }

    /** Возвращает готовую подпись для ссылки из кеша или пустую строку. */
    getYouTubeTitleLabel(videoId) {
        return this.formatYouTubeTitleLabel(this.getYouTubeVideoInfo(videoId));
    }

    /** Сохраняет название и канал в постоянный кеш (без срока действия). */
    saveYouTubeVideoInfo(videoId, title, author = '') {
        if (!videoId || typeof title !== 'string' || !title.trim()) return;
        this.youtubeTitleCache[videoId] = { title: title.trim(), author: String(author || '').trim() };
        try {
            localStorage.setItem(STORAGE_KEYS.YT_TITLE_CACHE, JSON.stringify(this.youtubeTitleCache));
        } catch {
            console.warn('[YouTubeTitle] Не удалось сохранить кеш названий в localStorage');
        }
    }

    /**
     * Возвращает название и канал видео из кеша, а при их отсутствии запрашивает
     * через локальный прокси. Сетевой запрос возможен только по действию пользователя.
     * @param {string} videoId
     * @returns {Promise<{title: string, author: string}>}
     */
    async loadYouTubeVideoInfo(videoId) {
        const cached = this.getYouTubeVideoInfo(videoId);
        if (!videoId || (cached.title && !cached.legacy)) return cached;
        try {
            const response = await fetch(`/api/youtube-title?videoId=${encodeURIComponent(videoId)}`);
            if (!response.ok) return cached;
            const data = await response.json();
            if (!data?.title) return cached;
            this.saveYouTubeVideoInfo(videoId, data.title, data.author || '');
            return this.getYouTubeVideoInfo(videoId);
        } catch {
            // Запасной режим без локального сервера: остаётся прежняя подпись.
            return cached;
        }
    }

    /**
     * После клика по ссылке получает название видео и имя канала через локальный
     * прокси и заменяет текст ссылки (бывший URL) на «Канал: Название».
     * @param {HTMLAnchorElement} anchor
     */
    async fetchYouTubeTitle(anchor) {
        const videoId = anchor?.dataset?.ytId;
        if (!videoId) return;
        const info = await this.loadYouTubeVideoInfo(videoId);
        const label = this.formatYouTubeTitleLabel(info);
        if (!label) return;
        const prefix = anchor.textContent.startsWith('▶️') ? '▶️ ' : '';
        anchor.textContent = prefix + label;
    }

    /** Читает сохранённый кеш превью из localStorage. */
    loadYouTubeThumbCache() {
        try {
            const value = JSON.parse(localStorage.getItem(STORAGE_KEYS.YT_THUMB_CACHE) || 'null');
            // Старый кеш без версии хранил растянутые картинки — отбрасываем.
            if (value?.version === YT_THUMB_CACHE_VERSION && value.thumbs && typeof value.thumbs === 'object') {
                return value.thumbs;
            }
        } catch {
            // Повреждённый JSON не мешает загрузке превью заново.
        }
        return {};
    }

    /** Сохраняет превью в постоянный кеш, ограничивая его размер. */
    saveYouTubeThumb(videoId, dataUrl) {
        if (!videoId || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return;
        this.youtubeThumbCache[videoId] = dataUrl;
        const keys = Object.keys(this.youtubeThumbCache);
        if (keys.length > YT_THUMB_CACHE_LIMIT) {
            for (const key of keys.slice(0, keys.length - YT_THUMB_CACHE_LIMIT)) {
                delete this.youtubeThumbCache[key];
            }
        }
        const payload = () => JSON.stringify({
            version: YT_THUMB_CACHE_VERSION,
            thumbs: this.youtubeThumbCache
        });
        try {
            localStorage.setItem(STORAGE_KEYS.YT_THUMB_CACHE, payload());
        } catch {
            // При нехватке места выбрасываем самые старые превью, пока запись не пройдёт.
            for (const key of Object.keys(this.youtubeThumbCache)) {
                delete this.youtubeThumbCache[key];
                try {
                    localStorage.setItem(STORAGE_KEYS.YT_THUMB_CACHE, payload());
                    return;
                } catch {
                    // Пробуем освободить ещё одно место.
                }
            }
            console.warn('[YouTubeThumb] Не удалось сохранить кеш превью в localStorage');
        }
    }

    /** Обрезает превью до 16:9 по центру и уменьшает до 160×90 без растяжения. */
    cacheThumbnailFromImage(videoId, img) {
        try {
            const srcWidth = img.naturalWidth || img.width;
            const srcHeight = img.naturalHeight || img.height;
            if (!srcWidth || !srcHeight) return;

            const width = 160;
            const height = 90;
            const targetRatio = width / height;
            let sx = 0;
            let sy = 0;
            let sw = srcWidth;
            let sh = srcHeight;
            // hqdefault.jpg имеет пропорции 4:3 с чёрными полями сверху и снизу:
            // обрезка по центру до 16:9 убирает поля и не искажает картинку.
            if (sw / sh > targetRatio) {
                sw = Math.round(sh * targetRatio);
                sx = Math.round((srcWidth - sw) / 2);
            } else {
                sh = Math.round(sw / targetRatio);
                sy = Math.round((srcHeight - sh) / 2);
            }

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            ctx.drawImage(img, sx, sy, sw, sh, 0, 0, width, height);
            this.saveYouTubeThumb(videoId, canvas.toDataURL('image/jpeg', 0.75));
        } catch {
            // Без CORS canvas «загрязнён» — оставляем только браузерный кеш.
        }
    }

    /** Сообщает об ошибке превью и убирает контейнер. */
    handleYouTubeThumbError(container, src, videoId) {
        console.warn('[YouTubeThumb] Failed to load preview:', src);
        if (videoId) this.youtubeThumbFailed.add(videoId);
        container.remove();
    }

    /**
     * Загружает превью в контейнер с data-yt-thumb.
     * Сначала берёт картинку из постоянного кеша в localStorage, поэтому после
     * перезагрузки страницы внешний запрос не выполняется. При первом показе
     * картинка загружается с i.ytimg.com (CORS разрешён) и сохраняется в кеш.
     * Используется и подсказками ссылок, и строками плейлиста;
     * при отсутствии сети контейнер тихо убирается.
     * @param {HTMLElement} container
     */
    loadYouTubePreview(container) {
        if (!container || container.dataset.loaded || !container.isConnected) return;
        const src = container.dataset.ytThumb;
        const fallbackSrc = container.dataset.ytThumbFallback || '';
        const videoId = container.dataset.ytId;
        if (!src || (videoId && this.youtubeThumbFailed.has(videoId))) {
            container.remove();
            return;
        }
        container.dataset.loaded = '1';

        const img = document.createElement('img');
        img.alt = 'Превью видео';
        img.loading = 'lazy';

        const cached = videoId ? this.youtubeThumbCache[videoId] : null;
        if (typeof cached === 'string' && cached.startsWith('data:image/')) {
            img.src = cached;
            container.appendChild(img);
            return;
        }

        // Уникальный query исключает повторное использование браузерного кеша,
        // сохранённого без CORS-заголовка: иначе canvas «загрязняется» и превью
        // не попадает в постоянный кеш, вызывая запрос при каждой перезагрузке.
        // Параметр v конфликтует с некоторыми видео на CDN YouTube и даёт 404.
        const corsSrc = `${src}${src.includes('?') ? '&' : '?'}_cache=${YT_THUMB_CACHE_VERSION}`;
        img.crossOrigin = 'anonymous';
        let usingFallback = false;
        const useFallback = () => {
            if (!fallbackSrc || usingFallback) return false;
            usingFallback = true;
            img.crossOrigin = 'anonymous';
            img.src = `${fallbackSrc}${fallbackSrc.includes('?') ? '&' : '?'}_cache=${YT_THUMB_CACHE_VERSION}`;
            return true;
        };
        img.onload = () => {
            // Для отсутствующего oar2 YouTube иногда отдаёт маленькую заглушку с HTTP 200.
            if (!usingFallback && fallbackSrc && img.naturalWidth <= 120 && img.naturalHeight <= 90) {
                useFallback();
                return;
            }
            if (videoId) this.cacheThumbnailFromImage(videoId, img);
        };
        img.onerror = () => {
            if (useFallback()) return;
            // Если CORS не сработал, показываем картинку обычным образом
            // (через браузерный кеш), но без сохранения в наш кеш.
            if (img.crossOrigin) {
                const fallback = document.createElement('img');
                fallback.alt = 'Превью видео';
                fallback.loading = 'lazy';
                const plainSrc = fallbackSrc || src;
                fallback.onerror = () => this.handleYouTubeThumbError(container, plainSrc, videoId);
                fallback.src = plainSrc;
                container.replaceChildren(fallback);
                return;
            }
            this.handleYouTubeThumbError(container, src, videoId);
        };
        img.src = corsSrc;
        container.appendChild(img);
    }
}


/* ==========================================================================
   Хелпер: распознавание перевода (оригинал + русский перевод)
   ========================================================================== */

/* Пороги распознавания перевода. Каждый закрывает свою ложную срабатывающую
   ситуацию; менять их по одному нельзя — они работают только вместе. */
const TRANSLATION_MIN_LINE_LETTERS = 5;   // короче — 'skip', см. ниже
const TRANSLATION_DOMINANCE        = 0.5;  // доля букв доминирующего алфавита
const TRANSLATION_MIN_PAIRS        = 2;   // минимум полных пар original->translate
const TRANSLATION_MIN_COVERAGE     = 0.25;// доля непустых строк, охваченных парами
const TRANSLATION_THRESHOLD        = 0.5; // порог confidence

/**
 * Анализирует текст и определяет, является ли он переводом
 * (оригинал + русский перевод построчно).
 *
 * Алгоритм:
 *   1. Классифицирует каждую строку как 'original' (латиница),
 *      'translate' (кириллица), 'mixed', 'skip' или 'empty'.
 *   2. Для 2-3 непустых строк проверяет пару и требование чистоты алфавита.
 *   3. Для остальных текстов считает долю строк 'original', за которыми
 *      сразу идёт 'translate', и долю строк, охваченных такими парами.
 *   4. Вычисляет уверенность (confidence) из этих двух долей.
 *
 * Решения, важные для понимания (каждое закрывает найденный на реальной
 * библиотеке ложный случай):
 *
 *   - MIN_LINE_LETTERS: строка короче 5 букв получает тип 'skip' и не
 *     участвует ни в одном счётчике, и не разрывает соседство строк.
 *     Без этого короткие латинские вставки в переносках стансов (римские
 *     цифры вида «XIII») проходили как 'original': у них все буквы
 *     латинские, т.е. доля 100%, и порог доминирования их не отсекал.
 *     На текстах с нумерацией стансов followRatio доходил до 1.0.
 *
 *   - DOMINANCE = 0.5 (а не 0.65): если букв одного алфавита строго
 *     больше, строка считается принадлежащей ему. Порог 0.65 отправлял
 *     в 'mixed' русскую строку с латинской вставкой внутри (13 кириллических
 *     против 12 латинских), то есть считал её двуязычной. При 0.5 она
 *     однозначно 'translate' — это русский текст с вставкой.
 *
 *   - Гейты MIN_PAIRS и MIN_COVERAGE проверяются ДО вычисления confidence
 *     и обнуляют его. Перевод требует минимум две полные пары, покрывающие
 *     не менее четверти непустых строк. Это отсекает одиночную
 *     латинскую строку внутри русского текста: она давала пару, но
 *     покрывала лишь 4% текста.
 *
 *   - Спецслучай 2-3 строк не смотрит на порядок (раньше распознавался
 *     только original->translate, но не translate->original) и требует
 *     ЧИСТОГО алфавита в каждой строке: у 'original' не должно быть ни
 *     одной кириллической буквы, у 'translate' — ни одной латинской.
 *     Иначе русская строка с цитатой внутри набирает больше латинских
 *     букв, чем кириллических, и выглядит 'original' — при том что
 *     кириллица в ней есть.
 *
 * @param {string} text - Исходный текст произведения.
 * @returns {{ isTranslation: boolean, lineTypes: string[], confidence: number }}
 *   - isTranslation:  true, если уверенность >= TRANSLATION_THRESHOLD
 *   - lineTypes:      массив типов для каждой строки (совпадает с split('\n'))
 *   - confidence:     число от 0 до 1
 */
function detectTranslationPattern(text) {
    const result = { isTranslation: false, lineTypes: [], confidence: 0 };
    if (!text) return result;

    const lines = text.split('\n');
    result.lineTypes = new Array(lines.length).fill('empty');

    const nonEmpty = [];
    const CYR_RE = /[а-яА-ЯёЁіІїЇєЄґҐ]/g;
    const LAT_RE = /[a-zA-Z]/g;

    /** Количество кириллических и латинских букв в строке. */
    const countLetters = (line) => {
        const trimmed = line.trim();
        return {
            cyrillic: (trimmed.match(CYR_RE) || []).length,
            latin:    (trimmed.match(LAT_RE) || []).length,
            total:    (trimmed.replace(/[^a-zA-Zа-яА-ЯёЁіІїЇєЄґҐ]/g, '')).length
        };
    };

    // 1. Классификация строк (с поддержкой кириллицы UA/RU)
    lines.forEach((line, i) => {
        const trimmed = line.trim();
        if (!trimmed) {
            result.lineTypes[i] = 'empty';
            return;
        }

        const { cyrillic, latin, total } = countLetters(line);

        // Слишком короткая строка: римские цифры, отдельные слова-вставки.
        // Тип 'skip' — она не считается ни оригиналом, ни переводом, но и
        // не разрывает соседство, в отличие от 'mixed'.
        if (total < TRANSLATION_MIN_LINE_LETTERS) {
            result.lineTypes[i] = 'skip';
            return;
        }

        nonEmpty.push(i);

        if (cyrillic > latin) {
            const ratio = cyrillic / total;
            result.lineTypes[i] = ratio >= TRANSLATION_DOMINANCE ? 'translate' : 'mixed';
        } else if (latin > cyrillic) {
            const ratio = latin / total;
            result.lineTypes[i] = ratio >= TRANSLATION_DOMINANCE ? 'original' : 'mixed';
        } else {
            result.lineTypes[i] = 'mixed';
        }
    });

    if (nonEmpty.length < 2) return result;

    // 2. Короткий текст из 2-3 непустых строк: переводом считается ровно
    //    одна пара из строк на разных алфавитах, в любом порядке, причём
    //    каждая строка должна быть ЧИСТОЙ (см. комментарий выше).
    if (nonEmpty.length <= 3) {
        const first  = nonEmpty[0];
        const second = nonEmpty[1];
        const firstType  = result.lineTypes[first];
        const secondType = result.lineTypes[second];

        if (firstType === secondType) return result;

        const isCleanPair = [
            { index: first,  type: firstType },
            { index: second, type: secondType }
        ].every(({ index, type }) => {
            const { cyrillic, latin } = countLetters(lines[index]);
            return type === 'original' ? cyrillic === 0 : latin === 0;
        });

        if (isCleanPair) {
            result.confidence = 1.0;
            result.isTranslation = true;
        }
        return result;
    }

    // 3. Анализ последовательности для длинных текстов (>= 4 строк)
    let originalFollowedByTranslate = 0;
    let originalCount = 0;

    for (let j = 0; j < nonEmpty.length - 1; j++) {
        const curIdx = nonEmpty[j];
        if (result.lineTypes[curIdx] === 'original') {
            originalCount++;
            const nextIdx = nonEmpty[j + 1];
            if (result.lineTypes[nextIdx] === 'translate') {
                originalFollowedByTranslate++;
            }
        }
    }

    let pairCount = 0;
    for (let j = 0; j < nonEmpty.length - 1; j++) {
        const cur  = result.lineTypes[nonEmpty[j]];
        const next = result.lineTypes[nonEmpty[j + 1]];
        if (cur === 'original' && next === 'translate') {
            pairCount++;
            j++;
        }
    }

    const followRatio      = originalCount > 0 ? originalFollowedByTranslate / originalCount : 0;
    const alternatingRatio = nonEmpty.length > 0 ? (pairCount * 2) / nonEmpty.length : 0;

    // Абсолютные требования к структуре. Одиночная латинская строка
    // (цитата, римская цифра) даёт пару, но почти не покрывает текст.
    if (pairCount < TRANSLATION_MIN_PAIRS || alternatingRatio < TRANSLATION_MIN_COVERAGE) {
        return result;
    }

    // 4. Уверенность: равные веса, т.к. структура уже проверена гейтами
    result.confidence = followRatio * 0.5 + alternatingRatio * 0.5;
    result.isTranslation = result.confidence >= TRANSLATION_THRESHOLD;

    return result;
}
