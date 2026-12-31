/**
 * ==========================================================================
 * assets/app.js
 * Главный класс приложения (PoemApp).
 * Координирует PoemStore, PoemUI и TimelineBar, управляет инициализацией,
 * обновлением и всеми событиями.
 *
 * Хелперы, специфичные только для этого класса (parseAuthorText,
 * distributeNameParts, extractFirstLine, cleanNumericValue),
 * объявлены как приватные методы. Статические данные (poeticTitles,
 * poeticSubtitles) живут здесь же как свойства класса.
 * ==========================================================================
 */

// Внутренний переключатель нумерации строф: true — показывать, false — скрыть.
const SHOW_STANZA_NUMBERS = true;

/** GET-параметры, в которых хранится состояние интерфейса. */
const URL_STATE_KEYS = ['q', 'tag', 'author', 'post', 'yt', 'playlist', 'video'];

/** Шаблон 11-символьного ID видео YouTube. */
const YT_VIDEO_ID_PATTERN = /^[\w-]{11}$/;

/**
 * Разбирает состояние интерфейса из GET-параметров и старого хеша.
 * GET-параметры приоритетнее хеша (#author=...&post=... из старых ссылок).
 * @param {string} href - Текущий адрес страницы.
 * @returns {{ q: string|null, tag: string|null, author: string|null,
 *   post: string|null, yt: string|null, playlist?: boolean, video?: string|null, hasState: boolean }}
 */
function parseUrlState(href) {
    const url = new URL(href, 'http://localhost/');
    const merged = new URLSearchParams();

    for (const [key, value] of new URLSearchParams(url.hash.replace(/^#/, ''))) {
        if (URL_STATE_KEYS.includes(key)) merged.set(key, value);
    }
    for (const key of URL_STATE_KEYS) {
        const value = url.searchParams.get(key);
        if (value !== null) merged.set(key, value);
    }

    const state = {
        q: merged.get('q'),
        tag: merged.get('tag'),
        author: merged.get('author'),
        post: merged.get('post'),
        yt: merged.get('yt'),
        hasState: URL_STATE_KEYS.some(key => merged.has(key))
    };
    if (merged.has('playlist')) state.playlist = ['1', 'true'].includes(merged.get('playlist'));
    if (merged.has('video')) state.video = merged.get('video');
    return state;
}

/**
 * Собирает адрес страницы с актуальным состоянием в GET-параметрах.
 * Неизвестные GET-параметры и прочий хеш сохраняются, а state-ключи
 * из старого хеша удаляются (их значения переезжают в query).
 * @param {string} href - Текущий адрес страницы.
 * @param {Object} state - Поля q, tag, author, post, yt, playlist, video; пустые значения удаляются.
 * @returns {string} Относительный адрес (pathname + search + hash).
 */
function buildUrlState(href, state = {}) {
    const url = new URL(href, 'http://localhost/');

    for (const key of URL_STATE_KEYS) {
        const value = state[key];
        if (key === 'playlist' ? Boolean(value) : value) {
            url.searchParams.set(key, key === 'playlist' ? '1' : String(value));
        }
        else url.searchParams.delete(key);
    }

    if (url.hash) {
        const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
        let changed = false;
        for (const key of URL_STATE_KEYS) {
            if (hashParams.has(key)) {
                hashParams.delete(key);
                changed = true;
            }
        }
        if (changed) {
            const rest = hashParams.toString();
            url.hash = rest ? `#${rest}` : '';
        }
    }

    return url.pathname + url.search + url.hash;
}

class PoemApp {

    /* ==========================================================================
       1. Конструктор и Инициализация / Constructor & Init
       ========================================================================== */

    constructor() {
        this.store = new PoemStore();
        this.mediaController = new YouTubeMediaController({
            onStateChange: (state) => {
                this.ui?.updateYouTubeControls(state);
                this.ui?.handlePlaylistStateChange(state);
            }
        });
        this.ui = new PoemUI(this.mediaController);
        this.titleChangeInterval = null;
        this.searchTimer = null;
        this.poemResizeObserver = null;
        this.tooltipTitleObserver = null;
        this._prevSearchQuery = '';
        this._lastWheelVolumeAt = 0;
        this._volumeControlTimer = null;
        this.pendingYouTubeId = null;
        this.pendingLibraryImport = null;
        this.libraryTransferMode = null;
        this.libraryTransferModal = null;
        this.postValidationModal = new bootstrap.Modal(document.getElementById('postValidationModal'));
    }

    /** Показывает предупреждения и возвращает выбор пользователя. */
    async showPostValidationWarnings(warnings) {
        $('#postValidationWarningList').html(warnings.map(warning => `<li>${escapeHtml(warning)}</li>`).join(''));
        const postModalElement = document.getElementById('postModal');
        if (postModalElement.classList.contains('show')) {
            await new Promise(resolve => {
                postModalElement.addEventListener('hidden.bs.modal', resolve, { once: true });
                this.ui.closePostModal();
            });
        }

        return new Promise(resolve => {
            const modalElement = document.getElementById('postValidationModal');
            const finish = (shouldContinue) => {
                $('#postValidationReturnBtn, #postValidationIgnoreBtn').off('click.post-validation');
                modalElement.addEventListener('hidden.bs.modal', () => {
                    if (!shouldContinue) this.ui.postModal.show();
                    resolve(shouldContinue);
                }, { once: true });
                this.postValidationModal.hide();
            };

            $('#postValidationReturnBtn').on('click.post-validation', () => finish(false));
            $('#postValidationIgnoreBtn').on('click.post-validation', () => finish(true));
            this.postValidationModal.show();
        });
    }

    /**
     * Основной метод инициализации приложения.
     */
    async init() {
        // Тема применяется до ожидания загрузки библиотеки, чтобы не было вспышки светлой палитры.
        this.updateTheme();
        await this.store.init();

        this.store.selectedPostId = localStorage.getItem(STORAGE_KEYS.SELECTED_POST) ?? null;
        this.store.selectedAuthorId = localStorage.getItem(STORAGE_KEYS.SELECTED_AUTHOR) ?? null;

        // Состояние из GET-параметров (?q=&tag=&author=&post=&yt=) приоритетнее
        // сохранённого в localStorage: так можно отправить другому человеку
        // адрес поиска, фильтра, произведения или открытого видео.
        // Старый хеш #author=...&post=... тоже поддерживается.
        this.applyUrlState();

        this.initTooltips();
        this.applyFontSize();
        this.renderQuizLevelControl();
        this.applyColumns();
        this.applyAuthorsSort();
        this.applySidebarWidth();
        this.applyRandomPoeticTitle();
        this.resetTitleChangeTimer();
        this.toggleClearButton();
        this.store.updateExportWarningStatus();
        this.initFullscreen();

        // Кнопки «назад»/«вперёд» браузера и ручное изменение адреса
        $(window).on('popstate hashchange', () => {
            this.applyUrlState();
            this.refresh();
            this.restoreYouTubePlayer();
        });

        this.timeline = new TimelineBar('timeline-bar', this.store, {
            onPostClick: (postId) => {
                const previousAuthorId = this.store.selectedAuthorId;
                const hadSearch = Boolean($('#searchInput').val());
                this.resetSearchQuery();
                let foundAuthor;
                for (const author of this.store.data.authors) {
                    if (author.posts?.find(p => p.id === postId)) {
                        foundAuthor = author;
                        this.store.selectedAuthorId = author.id;
                        this.store.markAsViewed(author.id);
                        break;
                    }
                }
                this.store.selectedPostId = postId;
                this.updatePoemSelection(previousAuthorId,
                    hadSearch || this.store.authorSortMode === SORT_AUTHORS.RECENT);
                this.ui.scrollToPost(foundAuthor?.id, postId);
            }
        });

        // Ленивая подгрузка превью YouTube. Делегирование на document, а не
        // наведение на каждый контейнер: карточки произведений перерисовываются
        // при каждом refresh, и обработчики пришлось бы вешать заново.
        $(document).on('mouseenter focusin', '.link-tooltip-container', (e) => this.ui.loadYouTubeThumbnails(e));
        $(document).on('click', '.poem-link-badge[data-yt-id], .link-yt-player-close', (e) => {
            e.preventDefault();
            const link = e.currentTarget;
            if (link.dataset.ytId) this.ui.fetchYouTubeTitle(link);
            this.ui.toggleYouTubePlayer(link);
            this.updateUrlState();
        });

        // Медиаклавиши гарнитуры для открытого YouTube-плеера.
        $(document).on('keydown', (e) => {
            if (this.mediaController.handleKeyDown(e.originalEvent || e)) {
                e.preventDefault();
                e.stopPropagation();
                this.flashVolumeControl();
            }
        });
        // Медиаклавиши (play/pause/stop/громкость) обрабатывает mediaController,
        // а ползунок и значок в строке плеера дублируют только громкость.
        $(document).on('input', '.link-yt-volume', (e) => {
            this.mediaController.setVolume(Number(e.currentTarget.value));
        });
        $(document).on('click', '.link-yt-volume-icon', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.mediaController.toggleMute();
        });
        // Колесо мыши над плеером меняет громкость шагом 10 вместо прокрутки страницы.
        // Небольшой троттлинг защищает от тачпада, который шлёт события подряд.
        document.addEventListener('wheel', (e) => {
            if (!e.target?.closest?.('.link-yt-player') || !e.deltaY) return;
            e.preventDefault();
            const now = Date.now();
            if (now - (this._lastWheelVolumeAt || 0) < 60) return;
            this._lastWheelVolumeAt = now;
            this.mediaController.adjustVolume(e.deltaY < 0 ? YT_VOLUME_STEP : -YT_VOLUME_STEP);
            this.flashVolumeControl();
        }, { passive: false });

        this.bindEvents();
        this.refresh(true);
        this.restoreYouTubePlayer();

        // Прокрутка восстанавливается после отрисовки, иначе высота документа
        // ещё нулевая и браузер игнорирует scrollTo.
        this.restoreScrollPosition();
        this.initScrollPositionTracking();
    }

    /** Временно проявляет приглушённый регулятор громкости после wheel/медиаклавиш. */
    flashVolumeControl() {
        const control = document.querySelector('.link-yt-player .link-yt-volume-control');
        if (!control) return;
        control.classList.add('is-active');
        clearTimeout(this._volumeControlTimer);
        this._volumeControlTimer = setTimeout(() => control.classList.remove('is-active'), 1200);
    }

    /** Включает стилизованные подсказки для всех элементов с title. */
    initTooltips() {
        if (!bootstrap.Tooltip || this.tooltipTitleObserver) return;

        const tooltipOptions = {
            trigger: 'hover focus',
            placement: 'top',
            container: document.body,
            customClass: 'app-tooltip',
            delay: { show: 350, hide: 100 }
        };
        const initElement = element => {
            if (element.matches?.('[title]') && !bootstrap.Tooltip.getInstance(element)) {
                new bootstrap.Tooltip(element, tooltipOptions);
            }
        };
        const initTree = node => {
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            initElement(node);
            node.querySelectorAll('[title]').forEach(initElement);
        };
        const disposeTree = node => {
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            const elements = [];
            if (node.hasAttribute('data-bs-original-title')) elements.push(node);
            elements.push(...node.querySelectorAll('[data-bs-original-title]'));
            elements.forEach(element => bootstrap.Tooltip.getInstance(element)?.dispose());
        };

        initTree(document.body);

        // После клика фокус часто остаётся на кнопке, и тултип с trigger hover+focus
        // продолжает висеть до клика снаружи. Скрываем его явно по клику.
        $(document).on('click', '[data-bs-original-title]', (e) => {
            const el = e.target.closest('[data-bs-original-title]');
            const tooltip = bootstrap.Tooltip.getInstance(el);
            if (!tooltip) return;
            tooltip.hide();
            // Bootstrap считает hover/focus активными, пока они реально не ушли.
            // Сбрасываем флаг клика/фокуса, чтобы подсказка не появилась снова сразу.
            const active = tooltip._activeTrigger;
            if (active) {
                active.click = false;
                active.focus = false;
            }
        });

        this.tooltipTitleObserver = new MutationObserver(mutations => {
            mutations.forEach(mutation => {
                if (mutation.type === 'childList') {
                    mutation.removedNodes.forEach(node => {
                        if (!document.body.contains(node)) disposeTree(node);
                    });
                    mutation.addedNodes.forEach(initTree);
                    return;
                }

                const element = mutation.target;
                const title = element.getAttribute('title');
                const tooltip = bootstrap.Tooltip.getInstance(element);
                if (title === null) return;
                if (!tooltip) {
                    initElement(element);
                    return;
                }

                element.setAttribute('data-bs-original-title', title);
                element.removeAttribute('title');
                tooltip.setContent({ '.tooltip-inner': title });
            });
        });
        this.tooltipTitleObserver.observe(document.body, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['title']
        });
    }


    /* ==========================================================================
       2. Рендеринг и Обновление интерфейса / Rendering & UI Refresh
       ========================================================================== */

    /**
     * Полное обновление интерфейса: список авторов, тайм-бар, главная область.
     * @param {boolean} animate - Включить анимацию списка постов.
     */
    refresh(animate = true) {
        let searchQuery = $('#searchInput').val();
        searchQuery = convertEngToRus(searchQuery);

        if (this.store.selectedPostTag !== POST_TAG_FILTER_WITHOUT_TAGS && this.store.selectedPostTag && !this.store.getPostTagCounts().some(([tag]) => tag.toLocaleLowerCase() === this.store.selectedPostTag.toLocaleLowerCase())) {
            this.store.selectedPostTag = '';
            this.store.saveSettings();
        }

        const authors = this.store.getAuthors(searchQuery);
        const videoCount = this.ui.collectVideoPlaylist(this.store.data.authors).length;
        $('#videoPlaylistBtn').prop('disabled', videoCount === 0);
        const prevSearchQuery = this._prevSearchQuery || '';
        const searchChanged = searchQuery !== prevSearchQuery;
        this._prevSearchQuery = searchQuery;

        if (!this.store.selectedAuthorId && authors.length > 0) {
            this.store.selectedAuthorId = authors[0].id;
        }

        if (this.store.selectedAuthorId && !authors.some(a => a.id === this.store.selectedAuthorId) && authors.length > 0) {
            this.store.selectedAuthorId = authors[0].id;
            this.store.selectedPostId = null;
        } else if (authors.length === 0) {
            this.store.selectedAuthorId = null;
            this.store.selectedPostId = null;
        }

        if (this.store.selectedPostId && this.store.selectedPostTag) {
            const selectedPost = (this.store.data.authors || []).flatMap(a => a.posts || []).find(p => p.id === this.store.selectedPostId);
            if (!selectedPost || !this.store.matchesSelectedPostTag(selectedPost)) {
                this.store.selectedPostId = null;
            }
        }

        // При изменении поиска — переходим к первому совпавшему посту
        if (searchChanged && searchQuery?.trim()) {
            const q = searchQuery.toLowerCase().trim();
            let firstFoundPostId = null;

            for (const author of authors) {
                if (author.posts?.length > 0) {
                    const found = author.posts.find(post => isPostMatch(post, q) && this.store.matchesSelectedPostTag(post));
                    if (found) {
                        firstFoundPostId = found.id;
                        this.store.selectedAuthorId = author.id;
                        break;
                    }
                }
            }
            this.store.selectedPostId = firstFoundPostId || null;
        }

        if (searchChanged && !searchQuery?.trim()) {
            this.store.selectedPostId = null;
        }

        this.ui.renderAuthorsList(authors, this.store.selectedAuthorId, this.store.selectedPostId, searchQuery);
        animate ? $('.author-posts-list').slideDown(250) : $('.author-posts-list').show();

        const allPosts = this.store.data.authors.flatMap(
            a => (a.posts || []).map(p => ({...p, authorId: a.id}))
        );
        this.timeline.render(allPosts, this.store.selectedAuthorId, authors, this.store.selectedPostId);

        const currentAuthor = this.store.getAuthorById(this.store.selectedAuthorId);
        this.ui.renderAuthorMain(currentAuthor, searchQuery, this.store.selectedPostId,
            this.store.data.authors.length === 0);

        this.applyColumns();
        this.initPoemLineBreakMarkers();

        // Инициализация навигации между произведениями
        this.initPoemNav();

        // Хеш URL держим в синхроне с текущим просмотром
        this.updateUrlState();

        if (this.store.selectedPostId) {
            localStorage.setItem(STORAGE_KEYS.SELECTED_POST, this.store.selectedPostId);
        } else {
            localStorage.removeItem(STORAGE_KEYS.SELECTED_POST);
        }
        if (this.store.selectedAuthorId) {
            localStorage.setItem(STORAGE_KEYS.SELECTED_AUTHOR, this.store.selectedAuthorId);
        } else {
            localStorage.removeItem(STORAGE_KEYS.SELECTED_AUTHOR);
        }
    }

    /** Перерисовывает только область автора и произведений. */
    refreshMainContent() {
        const searchQuery = convertEngToRus($('#searchInput').val());
        const currentAuthor = this.store.getAuthorById(this.store.selectedAuthorId);
        this.ui.renderAuthorMain(currentAuthor, searchQuery, this.store.selectedPostId,
            this.store.data.authors.length === 0);
        this.applyColumns();
        this.initPoemLineBreakMarkers();
        this.initPoemNav();
    }

    /** Переключает произведение точечно, если нужные элементы уже есть в DOM. */
    updatePoemSelection(previousAuthorId, forceFull = false) {
        const authorId = this.store.selectedAuthorId;
        const postId = this.store.selectedPostId;
        const post = (this.store.data.authors || [])
            .flatMap(author => author.posts || [])
            .find(item => item.id === postId);
        const authorChanged = previousAuthorId !== authorId;

        if (forceFull || !post ||
            (authorChanged && this.store.authorSortMode === SORT_AUTHORS.RECENT) ||
            (this.store.selectedPostTag && !this.store.matchesSelectedPostTag(post)) ||
            !this.ui.updateSidebarPostSelection(authorId, postId) ||
            !this.timeline.updateSelection(authorId, postId)) {
            this.refresh(false);
            return false;
        }

        this.refreshMainContent();
        this.updateUrlState();
        localStorage.setItem(STORAGE_KEYS.SELECTED_POST, postId);
        localStorage.setItem(STORAGE_KEYS.SELECTED_AUTHOR, authorId);
        return true;
    }

    /**
     * Обновляет иконку закладки в сайдбаре для конкретного поста.
     */
    updateSidebarBookmarkIcon(postId, isBookmarked) {
        const $postItem = $(`.author-post-item[data-post-id="${postId}"]`);
        if (!$postItem.length) return;
        const $titleSpan = $postItem.find('.author-post-title-wrapper');
        $titleSpan.find('.bookmark-icon').remove();
        if (isBookmarked) $titleSpan.append(this.ui.renderBookmarkIcon(postId, true));
    }

    /**
     * Обновляет счётчик закладок в карточке автора, которому принадлежит
     * произведение. Список авторов при этом не перерисовывается.
     * @param {string} postId
     */
    updateSidebarBookmarksCount(postId) {
        const author = (this.store.data.authors || [])
            .find(a => (a.posts || []).some(p => p.id === postId));
        if (!author) return;

        const $badges = $(`.author-card[data-id="${author.id}"] .author-card-badges`);
        if (!$badges.length) return;

        $badges.find('.bookmarks-count-badge').remove();
        $badges.prepend(this.ui.renderBookmarksCountBadge(this.store.countAuthorBookmarks(author)));
    }

    /** Обновляет вид закладки без перерисовки карточек произведений. */
    updateBookmarkDisplay(postId, isBookmarked) {
        document.querySelectorAll('.bookmark-btn').forEach(button => {
            if (button.dataset.postId !== postId) return;
            button.classList.toggle('active', isBookmarked);
            button.title = isBookmarked ? 'Убрать закладку (B)' : 'Поставить закладку (B)';
            button.querySelector('.bookmark-empty')?.classList.toggle('d-none', isBookmarked);
            button.querySelector('.bookmark-filled')?.classList.toggle('d-none', !isBookmarked);
        });

        this.updateSidebarBookmarkIcon(postId, isBookmarked);
        if (this.store.authorSortMode === SORT_AUTHORS.BOOKMARKS_COUNT) this.refresh(false);
        else this.updateSidebarBookmarksCount(postId);
    }

    /**
     * Обновляет GET-параметры адреса в соответствии с текущим состоянием:
     * поиск, фильтр по тегам, выбранные автор и произведение, открытый плеер или плейлист.
     */
    updateUrlState() {
        const searchQuery = String($('#searchInput').val() || '');
        const tag = this.store.selectedPostTag;
        const yt = document.querySelector('.link-yt-player')?.dataset.videoId
            || this.pendingYouTubeId
            || '';
        const playlistOpen = this.ui.isVideoPlaylistOpen();
        const playlistVideoId = playlistOpen ? this.ui.getCurrentVideoPlaylistId() : '';

        const nextUrl = buildUrlState(window.location.href, {
            q: searchQuery.trim() ? searchQuery : '',
            tag,
            author: this.store.selectedAuthorId || '',
            post: this.store.selectedPostId || '',
            yt: YT_VIDEO_ID_PATTERN.test(yt) ? yt : '',
            playlist: playlistOpen ? '1' : '',
            video: playlistOpen && YT_VIDEO_ID_PATTERN.test(playlistVideoId) ? playlistVideoId : ''
        });
        const currentUrl = window.location.pathname + window.location.search + window.location.hash;
        if (nextUrl === currentUrl) return;

        // replaceState, а не присваивание location.search/hash: иначе каждое
        // открытие произведения создавало бы запись в истории браузера.
        try {
            window.history.replaceState(null, '', nextUrl);
        } catch (error) {
            // file:// в некоторых браузерах запрещает replaceState —
            // состояние всё равно сохраняется в localStorage.
        }
    }

    /**
     * Читает состояние из GET-параметров (?q=...&tag=...&author=...&post=...&yt=...)
     * и старого хеша (#author=...&post=...) в модель и поле поиска.
     */
    applyUrlState() {
        const state = parseUrlState(window.location.href);

        const q = state.q || '';
        $('#searchInput').val(q);
        this.toggleClearButton();

        if (state.hasState) {
            // Наличие хоть одного state-параметра означает, что адрес задаёт
            // состояние целиком: отсутствующий tag означает «Все теги».
            this.store.selectedPostTag = state.tag || '';
            this.store.saveSettings();
        }

        const authorId = state.author;
        const postId = state.post;
        this.store.selectedAuthorId = (authorId && this.store.getAuthorById(authorId)) ? authorId : null;
        this.store.selectedPostId = postId || null;

        // Восстанавливаем автора по произведению, если параметр author не указан
        // или устарел; несуществующий post отбрасываем.
        if (this.store.selectedPostId) {
            const owner = (this.store.data.authors || []).find(a =>
                (a.posts || []).some(p => p.id === this.store.selectedPostId));
            if (owner) this.store.selectedAuthorId = owner.id;
            else this.store.selectedPostId = null;
        }

        this.pendingYouTubeId = state.yt && YT_VIDEO_ID_PATTERN.test(state.yt) ? state.yt : null;
        this.pendingVideoPlaylist = state.playlist
            ? (state.video && YT_VIDEO_ID_PATTERN.test(state.video) ? state.video : '')
            : null;

        // Если в адресе уже зафиксирован выбор автора/произведения, не перескакиваем
        // на первое совпадение при первом refresh после загрузки страницы.
        this._prevSearchQuery = (state.post || state.author)
            ? convertEngToRus(q)
            : '';
    }

    /**
     * Восстанавливает открытый YouTube-плеер по параметру yt (или закрывает,
     * если параметра нет). Вызывается после отрисовки карточек произведений.
     */
    restoreYouTubePlayer() {
        if (this.pendingVideoPlaylist !== null && this.pendingVideoPlaylist !== undefined) {
            const videoId = this.pendingVideoPlaylist;
            this.pendingVideoPlaylist = null;
            this.pendingYouTubeId = null;
            this.ui.openVideoPlaylist(this.store.data.authors, videoId);
            this.updateUrlState();
            return;
        }
        if (this.ui.isVideoPlaylistOpen()) this.ui.videoPlaylistModal.hide();
        const videoId = this.pendingYouTubeId;
        this.pendingYouTubeId = null;

        if (!videoId) {
            if (document.querySelector('.link-yt-player')) {
                this.ui.closeYouTubePlayer();
                this.updateUrlState();
            }
            return;
        }

        if (!document.querySelector('.link-yt-player')) {
            const link = document.querySelector(`.poem-link-badge[data-yt-id="${videoId}"]`);
            if (link) this.ui.toggleYouTubePlayer(link);
        }
        this.updateUrlState();
    }

    /**
     * Возвращает прокрутку туда, где пользователь остановился в этом произведении.
     */
    restoreScrollPosition() {
        const postId = this.store.selectedPostId;
        if (!postId) return;

        const top = this.getScrollPosition(postId);
        if (top > 0) {
            window.scrollTo(0, top);
        }
    }

    /**
     * Запоминает позицию прокрутки открытого произведения (с задержкой).
     */
    initScrollPositionTracking() {
        let saveTimeout = null;

        $(window).on('scroll', () => {
            const postId = this.store.selectedPostId;
            if (!postId) return;

            clearTimeout(saveTimeout);
            saveTimeout = setTimeout(() => this.saveScrollPosition(postId, window.scrollY), 300);
        });
    }

    /**
     * Сохраняет позицию прокрутки произведения в localStorage.
     * @param {string} postId
     * @param {number} top
     */
    saveScrollPosition(postId, top) {
        let positions = {};

        try {
            positions = JSON.parse(localStorage.getItem(STORAGE_KEYS.SCROLL_POSITIONS) || '{}');
        } catch {
            // Повреждённые данные — начинаем с чистого объекта
            positions = {};
        }

        positions[postId] = top;
        localStorage.setItem(STORAGE_KEYS.SCROLL_POSITIONS, JSON.stringify(positions));
    }

    /**
     * Читает сохранённую позицию прокрутки произведения.
     * @param {string} postId
     * @returns {number} 0, если позиция не найдена или данные повреждены.
     */
    getScrollPosition(postId) {
        try {
            const positions = JSON.parse(localStorage.getItem(STORAGE_KEYS.SCROLL_POSITIONS) || '{}');
            const top = positions[postId];
            return typeof top === 'number' ? top : 0;
        } catch {
            return 0;
        }
    }

    /**
     * Инициализация навигации между произведениями текущего автора.
     * Добавляет обработчики кнопок Предыдущее/Следующее.
     */
    initPoemNav() {
        const $navPrev = $('.poem-nav-prev');
        const $navNext = $('.poem-nav-next');

        if (!$navPrev.length || !$navNext.length) return;

        $navPrev.on('click', () => {
            this.clearPostTagFilter();
            this.navigatePoem(-1);
        });
        $navNext.on('click', () => {
            this.clearPostTagFilter();
            this.navigatePoem(1);
        });

        // На краях списка кнопку глушим, а не оставляем кликабельной вхолостую:
        // видно, где конец, и не гадать, почему ничего не происходит.
        const currentIndex = this.getCurrentPostIndex();
        const postsCount = this.getAuthorPosts().length;

        if (currentIndex !== null) {
            $navPrev.prop('disabled', currentIndex <= 0);
            $navNext.prop('disabled', currentIndex >= postsCount - 1);
        } else if (postsCount <= 1) {
            $navPrev.prop('disabled', true);
            $navNext.prop('disabled', true);
        }
    }

    /** Снимает фильтр тегов и сохраняет его состояние. */
    clearPostTagFilter() {
        if (!this.store.selectedPostTag) return false;
        this.store.selectedPostTag = '';
        this.store.saveSettings();
        return true;
    }

    /** Открывает список тегов и при необходимости переводит фокус на пункт. */
    openPostTagFilterMenu(focusSelected = false) {
        const $menu = $('#postTagFilterMenu');
        $menu.removeClass('d-none');
        $('#postTagFilter').attr('aria-expanded', 'true');
        if (focusSelected) {
            const $selected = $menu.find('[aria-checked="true"]').first();
            ($selected.length ? $selected : $menu.find('.post-tag-filter-option').first()).trigger('focus');
        }
    }

    /** Закрывает список тегов. */
    closePostTagFilterMenu(returnFocus = false) {
        $('#postTagFilterMenu').addClass('d-none');
        $('#postTagFilter').attr('aria-expanded', 'false');
        if (returnFocus) $('#postTagFilter').trigger('focus');
    }

    /** Перемещает фокус по пунктам списка тегов с клавиатуры. */
    movePostTagFilterFocus(direction, edge = '') {
        const $options = $('#postTagFilterMenu .post-tag-filter-option');
        if (!$options.length) return;
        if (edge === 'first') return $options.first().trigger('focus');
        if (edge === 'last') return $options.last().trigger('focus');

        const currentIndex = $options.index(document.activeElement);
        const startIndex = currentIndex < 0
            ? $options.index($options.filter('[aria-checked="true"]').first())
            : currentIndex;
        const nextIndex = (startIndex + direction + $options.length) % $options.length;
        $options.eq(nextIndex).trigger('focus');
    }

    /** Применяет выбранный теговый фильтр. */
    selectPostTagFilter(value) {
        this.store.selectedPostTag = value || '';
        this.store.selectedPostId = null;
        this.store.saveSettings();
        this.closePostTagFilterMenu();
        this.refresh(false);
        $('#postTagFilter').trigger('focus');
    }

    /** Обновляет только теги, пока карточка остаётся в активной выборке. */
    updatePostTag(postId, tag, add) {
        const selectedTag = this.store.selectedPostTag;
        if (!this.store.updatePostTag(postId, tag, add)) return false;

        this.ui.updatePostTagControls(postId);
        const post = (this.store.data.authors || [])
            .flatMap(author => author.posts || [])
            .find(item => item.id === postId);
        if (selectedTag && (!this.store.selectedPostTag || !this.store.matchesSelectedPostTag(post))) {
            this.refresh(false);
        }
        return true;
    }

    /**
     * Список произведений текущего автора в том же порядке, что и на экране.
     * _sortPostsDefault мутирует массив на месте, поэтому возвращаем копию.
     * @returns {Array}
     */
    getAuthorPosts() {
        const author = this.store.getAuthorById(this.store.selectedAuthorId);
        if (!author || !author.posts) return [];

        const posts = [...author.posts];
        this.ui._sortPostsDefault(posts);
        return posts;
    }

    /**
     * Индекс открытого произведения в отсортированном списке автора.
     * @returns {number|null} null, если пост не открыт или не найден.
     */
    getCurrentPostIndex() {
        const postId = this.store.selectedPostId;
        if (!postId) return null;

        const index = this.getAuthorPosts().findIndex(p => p.id === postId);
        return index === -1 ? null : index;
    }

    /**
     * Переключение произведения на prev/next внутри текущего автора.
     * @param {number} direction -1 для предыдущего, 1 для следующего
     * @returns {boolean} true, если переход состоялся (нужно, чтобы
     *   горячая клавиша не блокировала прокрутку страницы впустую).
     */
    navigatePoem(direction) {
        const posts = this.getAuthorPosts();
        if (posts.length === 0) return false;

        const postId = this.store.selectedPostId;

        // Стихотворение ещё не открыто — на экране список всех. Тогда
        // «назад» открывает последнее, «вперёд» — первое: переход в
        // середину списка был бы неожиданным.
        if (!postId) {
            this.store.selectedPostId = direction > 0
                ? posts[0].id
                : posts[posts.length - 1].id;
            this.updatePoemSelection(this.store.selectedAuthorId);
            return true;
        }

        const currentIndex = posts.findIndex(p => p.id === postId);
        if (currentIndex === -1) return false;

        const newIndex = currentIndex + direction;

        // У краёв списка останавливаемся, а не зацикливаем: иначе «назад»
        // от первого стихотворения молча уводит в конец, и найти начало
        // обратно можно только через список авторов.
        if (newIndex < 0 || newIndex >= posts.length) return false;

        this.store.selectedPostId = posts[newIndex].id;
        this.updatePoemSelection(this.store.selectedAuthorId);
        return true;
    }

    /**
     * Ставит или снимает закладку на открытом стихотворении.
     * @returns {boolean} true, если стихотворение было открыто.
     */
    toggleCurrentPostBookmark() {
        const postId = this.store.selectedPostId;
        if (!postId) return false;

        const isBookmarked = !this.store.getPostBookmark(postId);
        this.store.toggleBookmark(postId, isBookmarked);
        this.updateBookmarkDisplay(postId, isBookmarked);
        return true;
    }

    /**
     * Показывает случайное стихотворение из библиотеки.
     * @returns {boolean} true, если переход состоялся.
     */
    showRandomPoem() {
        const withPosts = (this.store.data.authors || []).filter(a => (a.posts || []).length > 0);
        if (!withPosts.length) return false;

        // Выбираем среди авторов, у которых есть хотя бы одно стихотворение:
        // иначе половина нажатий «случайное» не делала бы ничего.
        const author = withPosts[Math.floor(Math.random() * withPosts.length)];
        const post = author.posts[Math.floor(Math.random() * author.posts.length)];

        const previousAuthorId = this.store.selectedAuthorId;
        this.store.selectedAuthorId = author.id;
        this.store.selectedPostId = post.id;
        this.updatePoemSelection(previousAuthorId);
        return true;
    }

    /** Возвращает строки произведения с сохранением разрывов строк и строф. */
    getQuizPoemStanzas(post) {
        const source = post.contentHtml || post.content || '';
        const container = document.createElement('div');
        container.innerHTML = source;
        container.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
        container.querySelectorAll('p, div, li, blockquote').forEach(block => block.append(document.createTextNode('\n')));
        const text = (post.contentHtml ? container.textContent : source)
            .replace(/\r\n?/g, '\n')
            .replace(/\u00a0/g, ' ');

        const stanzas = text.split(/\n\s*\n+/)
            .map(stanza => stanza.split('\n').map(line => line.trim()).filter(Boolean))
            .filter(stanza => stanza.length > 0);
        // Пустая строка между строфами сохраняется для ориентации, но не считается строкой стиха.
        return stanzas.flatMap((stanza, i) => i ? ['', ...stanza] : stanza);
    }

    /** Создаёт строки произведения для выбранного уровня выучивания. */
    renderMemorizeLines(text, level) {
        const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');

        // Нумерация строф считается так же, как в обычном рендере: пустая строка означает разрыв.
        let stanzaNumber = 0;
        let hasContent = false;
        let stanzaBreakPending = false;
        const stanzaInfo = lines.map(line => {
            if (!line.trim()) {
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

        return lines.map((line, lineIndex) => {
            const stanza = stanzaInfo[lineIndex];
            const stanzaAttrs = stanza
                ? ` data-stanza-number="${stanza.number}"${stanza.startsStanza ? ' data-stanza-start="true"' : ''}`
                : '';
            if (!line) return `<div class="memorize-line memorize-line-empty" aria-hidden="true"></div>`;
            if (level === 1) {
                const characters = Array.from(line).map(character => `<span class="memorize-char">${escapeHtml(character)}</span>`).join('');
                return `<div class="memorize-line" role="button" tabindex="0" aria-label="Строка ${lineIndex + 1}: нажмите, чтобы показать или скрыть"${stanzaAttrs}><span class="memorize-whole-line">${characters}</span></div>`;
            }
            const tokens = line.match(/\s+|[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*|[^\s]/gu) || [];
            let hasLineInitial = false;
            const parts = tokens.map(token => {
                if (/^\s+$/u.test(token)) return escapeHtml(token);
                const isWord = /^[\p{L}\p{M}\p{N}]/u.test(token);
                if (level >= 3 && !isWord) {
                    return `<span class="memorize-punctuation">${Array.from(token).map(character => `<span class="memorize-char is-visible">${escapeHtml(character)}</span>`).join('')}</span>`;
                }
                const characters = Array.from(token);
                if (!isWord) {
                    return `<span class="memorize-token memorize-hidden-token">${characters.map(character => `<span class="memorize-char">${escapeHtml(character)}</span>`).join('')}</span>`;
                }
                const showInitial = level >= 5 || (level === 4 && !hasLineInitial);
                const showLast = level >= 6 && characters.length > 1;
                if (level === 4 && showInitial) hasLineInitial = true;
                return `<span class="memorize-token" tabindex="0" aria-label="Скрытое слово">${characters.map((character, index) => {
                    const visible = (showInitial && index === 0) || (showLast && index === characters.length - 1);
                    return `<span class="memorize-char${visible ? ' is-visible' : ''}">${escapeHtml(character)}</span>`;
                }).join('')}</span>`;
            }).join('');
            return `<div class="memorize-line" role="button" tabindex="0" aria-label="Строка ${lineIndex + 1}: нажмите, чтобы показать или скрыть"${stanzaAttrs}>${parts}</div>`;
        }).join('');
    }

    /** Возвращает сохранённый уровень заучивания, отбрасывая некорректные значения. */
    getSavedMemorizeLevel() {
        const saved = Number(localStorage.getItem(STORAGE_KEYS.MEMORIZE_LEVEL));
        return Number.isInteger(saved) && saved >= 1 && saved <= 6
            ? saved
            : STORAGE_DEFAULTS.MEMORIZE_LEVEL;
    }

    /** Перерисовывает строки выучивания на выбранном уровне. */
    setMemorizeLevel($card, level) {
        const originals = $card.data('memorize-originals');
        if (!originals) return;
        localStorage.setItem(STORAGE_KEYS.MEMORIZE_LEVEL, String(level));
        $card.find('.memorize-level-input').prop('checked', false).filter(`[value="${level}"]`).prop('checked', true);
        $card.find('.memorize-rendered-lines').each((index, element) => {
            element.innerHTML = this.renderMemorizeLines(originals[index]?.text || '', level);
            element.dataset.level = String(level);
        });
        this.updatePoemLineBreakMarkers();
    }

    /** Включает или выключает режим выучивания в карточке произведения. */
    toggleMemorizeMode($card) {
        const $button = $card.find('.memorize-mode-btn');
        const $controls = $card.find('.memorize-level-controls');
        if ($card.data('memorize-originals')) {
            const originals = $card.data('memorize-originals');
            $card.find('.poem-text-container').each((index, element) => {
                element.innerHTML = originals[index]?.html || '';
            });
            $card.removeData('memorize-originals');
            $controls.removeClass('is-expanded');
            $button.removeClass('active').attr('aria-pressed', 'false').attr('title', 'Заучивание');
            this.applyColumns();
            this.updatePoemLineBreakMarkers();
            return;
        }

        const $containers = $card.find('.poem-text-container');
        if (!$containers.length) return;
        const originals = $containers.toArray().map(element => {
            element.querySelectorAll('.poem-line-break-marker, .poem-stanza-number').forEach(marker => marker.remove());
            const poemContent = element.querySelector('.poem-content');
            const columnsClass = Array.from(poemContent?.classList || []).filter(className => /^cols-[1-4]$/.test(className)).join(' ');
            return {html: element.innerHTML, text: element.innerText || element.textContent || '', columnsClass};
        });
        $card.data('memorize-originals', originals);
        const level = this.getSavedMemorizeLevel();
        $containers.each((index, element) => {
            element.innerHTML = `<div class="memorize-rendered-lines ${originals[index].columnsClass}">${this.renderMemorizeLines(originals[index].text, level)}</div>`;
        });
        $controls.addClass('is-expanded');
        $controls.find('.memorize-level-input').prop('checked', false).filter(`[value="${level}"]`).prop('checked', true);
        $button.addClass('active').attr('aria-pressed', 'true').attr('title', 'Выйти из заучивания');
        this.applyColumns();
        this.updatePoemLineBreakMarkers();
    }

    /** Выбирает короткий фрагмент вокруг случайной строки, сохраняя пустые строки между строфами. */
    getQuizExcerpt(lines) {
        const contentIndexes = lines
            .map((line, index) => (line ? index : -1))
            .filter(index => index >= 0);
        if (contentIndexes.length <= 5) return lines;

        const randomIndex = length => Math.floor(Math.random() * length);
        const excerptLength = Math.random() < 0.5 ? 4 : 5;
        const startPos = randomIndex(contentIndexes.length - excerptLength + 1);
        const start = contentIndexes[startPos];
        const end = contentIndexes[startPos + excerptLength - 1];
        return lines.slice(start, end + 1);
    }

    /** Возвращает сохранённый набор тегов для викторины (null = без фильтра). */
    getSavedQuizTags() {
        const raw = localStorage.getItem(STORAGE_KEYS.QUIZ_TAGS);
        if (!raw) return null;
        try {
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) return null;
            const tags = parsed.filter(tag => typeof tag === 'string' && tag.trim());
            return tags.length ? tags : null;
        } catch (error) {
            return null;
        }
    }

    /** Сохраняет набор тегов для викторины (null/пусто = без фильтра). */
    saveQuizTags(tags) {
        const clean = Array.isArray(tags)
            ? tags.filter(tag => typeof tag === 'string' && tag.trim())
            : [];
        if (!clean.length) {
            localStorage.removeItem(STORAGE_KEYS.QUIZ_TAGS);
            return;
        }
        localStorage.setItem(STORAGE_KEYS.QUIZ_TAGS, JSON.stringify(clean));
    }

    /** Возвращает теги, выбранные для викторины, с учётом реально существующих тегов. */
    getActiveQuizTags() {
        const saved = this.getSavedQuizTags();
        if (!saved) return [];
        const available = new Map(this.store.getPostTagCounts().map(([tag]) => [tag.toLocaleLowerCase(), tag]));
        const active = [];
        for (const tag of saved) {
            const canonical = available.get(String(tag).toLocaleLowerCase());
            if (canonical && !active.includes(canonical)) active.push(canonical);
        }
        if (active.length !== saved.length) this.saveQuizTags(active.length ? active : null);
        return active;
    }

    /** Обновляет список тегов и подпись в фильтре викторины. */
    renderQuizTagFilter() {
        const $menu = $('#oneLineQuizTagMenu');
        const $label = $('#oneLineQuizTagToggleLabel');
        if (!$menu.length || !$label.length) return;

        const tags = this.store.getPostTagCounts().map(([tag, count]) => ({tag, count}));
        const active = new Set(this.getActiveQuizTags().map(tag => tag.toLocaleLowerCase()));
        const hasFilter = active.size > 0;

        if (!tags.length) {
            $menu.html('<div class="one-line-quiz-tag-empty text-muted small px-2 py-1">Тегов пока нет</div>');
            $label.text('Все теги');
            $('#oneLineQuizTagToggle').prop('disabled', true).attr('title', 'В библиотеке пока нет тегов');
            return;
        }

        $('#oneLineQuizTagToggle').prop('disabled', false).removeAttr('title');
        $menu.html(tags.map(({tag, count}) => {
            const safeTag = escapeHtml(tag);
            const checked = active.has(tag.toLocaleLowerCase()) ? ' checked' : '';
            return `<label class="one-line-quiz-tag-option">
                <input type="checkbox" class="one-line-quiz-tag-checkbox" value="${safeTag}"${checked}>
                <span>#${safeTag} <span class="text-muted">(${count})</span></span>
            </label>`;
        }).join(''));

        if (!hasFilter) {
            $label.text('Все теги');
        } else if (active.size === 1) {
            const [only] = this.getActiveQuizTags();
            $label.text(`#${only}`);
        } else {
            $label.text(`Тегов выбрано: ${active.size}`);
        }
    }

    /** Собирает выбранные в меню викторины теги и сохраняет их. */
    syncQuizTagFilterFromMenu() {
        const selected = $('#oneLineQuizTagMenu .one-line-quiz-tag-checkbox:checked')
            .map((_, input) => $(input).val()).get();
        this.saveQuizTags(selected);
        this.renderQuizTagFilter();
    }

    /** Оборачивает текст в скрытые плашки викторины по уровню заучивания (1..6). */
    renderQuizSecretText(text, level = this.getSavedMemorizeLevel()) {
        const value = String(text || '');
        const wrap = content => `<span class="one-line-quiz-secret">${content}</span>`;
        const chars = content => Array.from(content).map(character =>
            `<span class="memorize-char">${escapeHtml(character)}</span>`
        ).join('');
        if (level <= 1) return wrap(chars(value));

        // Уровни 2..6 совпадают с режимами заучивания: слова, пунктуация,
        // первая буква строки, первые буквы слов, первая и последняя буквы.
        const tokens = value.match(/\s+|[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*|[^\s]/gu) || [];
        let hasLineInitial = false;
        return tokens.map(token => {
            if (/^\s+$/u.test(token)) return escapeHtml(token);
            const isWord = /^[\p{L}\p{M}\p{N}]/u.test(token);
            if (level >= 3 && !isWord) return escapeHtml(token);
            const characters = Array.from(token);
            if (!isWord) return wrap(chars(token));
            const showInitial = level >= 5 || (level === 4 && !hasLineInitial);
            const showLast = level >= 6 && characters.length > 1;
            if (level === 4 && showInitial) hasLineInitial = true;
            const content = characters.map((character, index) => {
                const visible = (showInitial && index === 0) || (showLast && index === characters.length - 1);
                return `<span class="memorize-char${visible ? ' is-visible' : ''}">${escapeHtml(character)}</span>`;
            }).join('');
            return wrap(content);
        }).join('');
    }

    /** Синхронизирует радиокнопки уровня заучивания в викторине с сохранённым значением. */
    renderQuizLevelControl() {
        const level = this.getSavedMemorizeLevel();
        $('.one-line-quiz-level-input').prop('checked', false).filter(`[value="${level}"]`).prop('checked', true);
    }

    /** Сохраняет выбранный уровень заучивания и перерисовывает текущий фрагмент викторины. */
    setQuizLevel(level) {
        if (!Number.isInteger(level) || level < 1 || level > 6) return;
        localStorage.setItem(STORAGE_KEYS.MEMORIZE_LEVEL, String(level));
        this.renderQuizLevelControl();
        $('.memorize-level-input').prop('checked', false).filter(`[value="${level}"]`).prop('checked', true);
        $('.poem-card').each((_, card) => {
            if ($(card).data('memorize-originals')) this.setMemorizeLevel($(card), level);
        });
        this.renderOneLineQuizContent();
    }

    /** Отрисовывает текущий фрагмент викторины на сохранённом уровне, сохраняя раскрытые строки. */
    renderOneLineQuizContent() {
        const state = this._oneLineQuizState;
        if (!state) return;
        const {author, post, excerpt, visibleLineIndex, revealed} = state;
        const level = this.getSavedMemorizeLevel();
        $('#oneLineQuizAuthor')
            .html(this.renderQuizSecretText((author.firstName + ' ' + author.lastName).trim(), level))
            .toggleClass('is-revealed', revealed.has('author'));
        $('#oneLineQuizTitle')
            .html(this.renderQuizSecretText(post.title || 'Без названия', level))
            .toggleClass('is-revealed', revealed.has('title'));
        $('#oneLineQuizExcerpt').html(excerpt.map((line, index) => {
            if (!line) return '<div class="one-line-quiz-line one-line-quiz-gap" aria-hidden="true"></div>';
            const revealedClass = revealed.has(`line:${index}`) ? ' is-revealed' : '';
            return `<div class="one-line-quiz-line${revealedClass}" role="button" tabindex="0" aria-label="Строка ${index + 1}: нажмите, чтобы показать или скрыть">${index === visibleLineIndex
                ? escapeHtml(line)
                : this.renderQuizSecretText(line, level)}</div>`;
        }).join(''));
        $('#oneLineQuizOpenPost')
            .text('Перейти')
            .attr('data-author-id', author.id)
            .attr('data-post-id', post.id);
    }

    /** Переносит текущие раскрытые строки викторины в состояние для перерисовки. */
    syncOneLineQuizRevealState() {
        const state = this._oneLineQuizState;
        if (!state) return;
        state.revealed.clear();
        if ($('#oneLineQuizAuthor').hasClass('is-revealed')) state.revealed.add('author');
        if ($('#oneLineQuizTitle').hasClass('is-revealed')) state.revealed.add('title');
        $('#oneLineQuizExcerpt .one-line-quiz-line.is-revealed').each((_, element) => {
            state.revealed.add(`line:${$(element).index()}`);
        });
    }

    /** Показывает автора, название и все строки текущего фрагмента викторины. */
    revealOneLineQuiz() {
        const state = this._oneLineQuizState;
        if (state) {
            state.revealed.add('author');
            state.revealed.add('title');
            state.excerpt.forEach((line, index) => {
                if (line) state.revealed.add(`line:${index}`);
            });
        }
        $('#oneLineQuizModal .one-line-quiz-line, #oneLineQuizModal .one-line-quiz-author, #oneLineQuizModal .one-line-quiz-title')
            .addClass('is-revealed');
    }

    /** Открывает случайный фрагмент для проверки знания произведений. */
    showOneLineQuiz() {
        this.renderQuizTagFilter();
        this.renderQuizLevelControl();
        const activeTags = new Set(this.getActiveQuizTags().map(tag => tag.toLocaleLowerCase()));
        const hasTagFilter = activeTags.size > 0;

        const entries = (this.store.data.authors || []).flatMap(author =>
            (author.posts || [])
                .filter(post => {
                    if (!hasTagFilter) return true;
                    return this.store.getPostTags(post).some(tag => activeTags.has(tag.toLocaleLowerCase()));
                })
                .map(post => ({author, post, lines: this.getQuizPoemStanzas(post)}))
                .filter(entry => entry.lines.some(line => line))
        );
        if (!entries.length) {
            alert(hasTagFilter
                ? 'По выбранным тегам нет произведений с текстом.'
                : 'В каталоге нет произведений с текстом.');
            return;
        }

        const availableEntries = entries.length > 1
            ? entries.filter(entry => `${entry.author.id}:${entry.post.id}` !== this._oneLineQuizLastKey)
            : entries;
        const entry = availableEntries[Math.floor(Math.random() * availableEntries.length)];
        const {author, post} = entry;
        const excerpt = this.getQuizExcerpt(entry.lines);
        if (!excerpt.length) {
            alert('Не удалось выбрать строки из произведения.');
            return;
        }

        this._oneLineQuizLastKey = `${author.id}:${post.id}`;
        const contentIndexes = excerpt.map((line, index) => (line ? index : -1)).filter(index => index >= 0);
        this._oneLineQuizState = {
            author,
            post,
            excerpt,
            visibleLineIndex: contentIndexes[Math.floor(Math.random() * contentIndexes.length)],
            revealed: new Set()
        };
        this.renderOneLineQuizContent();

        bootstrap.Modal.getOrCreateInstance(document.getElementById('oneLineQuizModal')).show();
    }


    /* ==========================================================================
       3. Применение Настроек / Settings Appliers
       ========================================================================== */

    /**
     * Инициализирует тему оформления (светлая/тёмная/авто) и обработчики переключения.
     */
    updateTheme() {
        const $root = $(document.documentElement);
        const $themeIcon = $('#themeIcon');
        const $themeMenuItems = $('#themeMenu [data-theme-value]');
        const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');

        const applyTheme = (theme) => {
            const resolvedTheme = resolveTheme(theme);
            const isDark = resolvedTheme === THEME.DARK || resolvedTheme === THEME.DARK_2;

            if (isDark) {
                $root.attr('data-theme', resolvedTheme);
                $themeIcon.text('☀️');
            } else {
                $root.removeAttr('data-theme');
                $themeIcon.text('🌙');
            }

            // Подсвечиваем выбранный пункт меню, даже если авто выбрал тёмную палитру.
            $themeMenuItems.removeClass('active');
            const activeValue = theme === THEME.AUTO ? THEME.AUTO : theme;
            $themeMenuItems.filter(`[data-theme-value="${activeValue}"]`).addClass('active');
        };

        const setTheme = (theme) => {
            localStorage.setItem(STORAGE_KEYS.THEME, theme);
            applyTheme(theme);
        };

        // Загружаем сохранённую тему или используем авто по умолчанию
        const saved = localStorage.getItem(STORAGE_KEYS.THEME) || THEME.AUTO;
        applyTheme(saved);

        // Обработчики пунктов меню
        $themeMenuItems.on('click', function () {
            setTheme($(this).data('theme-value'));
        });

        // Следим за изменением системной темы в режиме "Авто"
        mediaQuery.addEventListener('change', () => {
            const current = localStorage.getItem(STORAGE_KEYS.THEME) || THEME.AUTO;
            if (current === THEME.AUTO) {
                applyTheme(THEME.AUTO);
            }
        });
    }

    /** Применяет сохранённый размер шрифта. */
    applyFontSize() {
        const fontSize = localStorage.getItem(STORAGE_KEYS.FONT_SIZE) || STORAGE_DEFAULTS.FONT_SIZE;
        $('body').removeClass('font-small font-normal font-large').addClass(`font-${fontSize}`);
        $(`input[name="fontSize"][value="${fontSize}"]`).prop('checked', true);
    }

    /** Применяет сохранённую ширину сайдбара. */
    applySidebarWidth() {
        const saved = this.store.loadSidebar();
        if (Number.isFinite(saved)) $('.authors-sidebar').css('flex-basis', `${saved}px`);
    }

    /** Восстанавливает радио-кнопку сортировки авторов. */
    applyAuthorsSort() {
        $(`input[name="authorSort"][value="${this.store.authorSortMode}"]`).prop('checked', true);
    }

    /**
     * Применяет количество колонок к карточкам произведений.
     * Число колонок определяется по длине произведения, но не превышает максимум.
     * Значение COLUMNS.PARALLEL переключает в режим оригинал|перевод.
     */
    applyColumns() {
        const columns = localStorage.getItem(STORAGE_KEYS.COLUMNS) || STORAGE_DEFAULTS.COLUMNS;
        $(`input[name="columns"][value="${columns}"]`).prop('checked', true);

        // Parallel-режим — стандартные колонки не применяются
        if (columns === 'parallel') {
            $('.poem-card').each((_, card) => {
                $(card).find('.poem-content, .memorize-rendered-lines').removeClass('cols-1 cols-2 cols-3 cols-4');
            });
            return;
        }

        const maxColumns = parseInt(columns, 10) || 1;

        $('.poem-card').each((_, card) => {
            const $content = $(card).find('.poem-content, .memorize-rendered-lines');
            if (!$content.length) return;

            $content.each((_, element) => {
                const $element = $(element).removeClass('cols-1 cols-2 cols-3 cols-4');

                // В режиме выучивания строки — блочные div'ы, поэтому .text() склеивает их без \n.
                // Для обычного режима считаем по тексту pre (переводы строк сохраняются), как до режима выучивания.
                const memorizeLines = element.querySelectorAll('.memorize-line');
                const lineCount = memorizeLines.length
                    ? memorizeLines.length
                    : $element.text().trim().split('\n').length;

                let targetCols;
                if (lineCount > 50) targetCols = 4;
                else if (lineCount > 32) targetCols = 3;
                else if (lineCount >= 16) targetCols = 2;
                else targetCols = 1;
                $element.addClass(`cols-${Math.min(targetCols, maxColumns)}`);
            });
        });
    }

    /**
     * Применяет случайный заголовок и подзаголовок из встроенных массивов.
     */
    applyRandomPoeticTitle() {
        const title = this._randomFromArray(PoemApp.poeticTitles, STORAGE_KEYS.TITLE_INDEX);
        const subtitle = this._randomFromArray(PoemApp.poeticSubtitles, STORAGE_KEYS.SUBTITLE_INDEX);
        this._rollText($('.brand-title'), title, 500);
        this._rollText($('.small-subtitle'), subtitle, 500);
    }


    /* ==========================================================================
       4. Вспомогательные методы / Private Helpers
       ========================================================================== */

    /**
     * Выбирает случайный элемент из массива, избегая повтора.
     * @private
     */
    _randomFromArray(array, storageKey) {
        const previous = localStorage.getItem(storageKey);
        let index;
        do {
            index = Math.floor(Math.random() * array.length);
        } while (array.length > 1 && String(index) === previous);
        localStorage.setItem(storageKey, index);
        return array[index];
    }

    /** Сбрасывает поле поиска. */
    resetSearchQuery() {
        $('#searchInput').val('');
        $('#clearSearchBtn').addClass('d-none');
        this._prevSearchQuery = '';
    }

    /** Показывает/скрывает кнопку × очистки поиска. */
    toggleClearButton() {
        const hasValue = $('#searchInput').val().trim().length > 0;
        $('#clearSearchBtn').toggleClass('d-none', !hasValue);
    }

    /** Перезапускает таймер авторотации заголовка. */
    resetTitleChangeTimer() {
        clearInterval(this.titleChangeInterval);
        this.titleChangeInterval = setInterval(() => this.applyRandomPoeticTitle(), 30000);
    }

    /**
     * Анимация «прокрутки» текста (fade up/down) для заголовков.
     * @private
     */
    _rollText($el, targetText, duration = 500) {
        if (!$el?.length) return;
        const half = duration / 2;
        $el.css({
            transition: `transform ${half}ms ease-in, opacity ${half}ms ease-in`,
            transform: 'translateY(-10px)',
            opacity: 0
        });
        setTimeout(() => {
            $el.text(targetText).css({transition: 'none', transform: 'translateY(10px)'});
            $el[0].offsetHeight; // reflow
            $el.css({
                transition: `transform ${half}ms ease-out, opacity ${half}ms ease-out`,
                transform: 'translateY(0)',
                opacity: 1
            });
        }, half);
    }

    /**
     * Парсит строку из буфера обмена с именем автора и годами жизни.
     * Используется только в bindAuthorEvents().
     * @private
     * @param {string} rawText
     * @returns {{ parts: string[], birthYear: number|null, deathYear: number|null }}
     */
    _parseAuthorText(rawText) {
        const result = {parts: [], birthYear: null, deathYear: null};
        if (!rawText?.trim()) return result;

        let text = cleanPastedText(rawText)
            .normalize('NFD').replace(/[\u0300\u0301]/g, '').normalize('NFC');

        const allYears = text.match(/\b(\d{4})\b/g);
        if (allYears?.length >= 2) {
            result.birthYear = parseInt(allYears[0], 10);
            result.deathYear = parseInt(allYears[1], 10);
        } else if (allYears?.length === 1) {
            result.birthYear = parseInt(allYears[0], 10);
        }

        text = text.replace(/\([^)]*\)/g, '').replace(/\[[^\]]*\]/g, '')
            .replace(/\b\d{4}\b.*$/, '').replace(/\b\d+\b/g, '')
            .replace(/[(),:;]/g, '').trim();

        result.parts = text.split(/\s+/).filter(Boolean).slice(0, 3);
        return result;
    }

    /**
     * Распределяет части имени по полям фамилии, имени, отчества
     * согласно выбранному порядку.
     * Используется только в bindAuthorEvents().
     * @private
     * @param {string[]} parts
     * @param {'FIO'|'IFO'|'IOF'} order
     * @returns {{ lastName: string, firstName: string, surName: string }}
     */
    _distributeNameParts(parts, order) {
        const r = {lastName: '', firstName: '', surName: ''};
        if (!parts?.length) return r;
        switch (order) {
            case 'FIO':
                [r.lastName, r.firstName, r.surName] = parts;
                break;
            case 'IFO':
                [r.firstName, r.lastName, r.surName] = parts;
                break;
            case 'IOF':
                [r.firstName, r.surName, r.lastName] = parts;
                break;
        }
        return r;
    }

    /**
     * Извлекает первую непустую строку текста как автозаголовок произведения.
     * Используется только в bindPostEvents() при сохранении.
     * @private
     * @param {string} textOrHtml
     * @param {boolean} isHtml
     * @returns {string}
     */
    _extractFirstLine(textOrHtml, isHtml = false) {
        if (!textOrHtml) return 'Без названия';
        let text = textOrHtml;
        if (isHtml) {
            const div = document.createElement('div');
            div.innerHTML = textOrHtml;
            text = div.textContent || div.innerText || '';
        }
        const first = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)[0];
        return first ? first.replace(/[.,;:!?—–\-]+$/, '').trim() : 'Без названия';
    }

    /** Ограничивает заголовок ста символами, обозначая обрезку многоточием. */
    _limitPostTitle(title) {
        const text = String(title || '');
        return text.length > 100 ? `${text.slice(0, 99).trimEnd()}…` : text;
    }

    /**
     * Убирает все нецифровые символы из строки.
     * Используется только в bindAuthorEvents() и bindPostEvents().
     * @private
     * @param {any} value
     * @returns {string}
     */
    _cleanNumericValue(value) {
        if (!value) return '';
        return String(value).replace(/[^\d]/g, '');
    }


    /* ==========================================================================
       5. Маркеры переноса строк произведений / Poem Line Break Markers
       ========================================================================== */

    /**
     * Расставляет визуальные маркеры переноса строк в многоколоночном режиме.
     */
    markPoemLineBreaks($poemContent) {
        const container = $poemContent[0];
        if (!container) return;

        const markersParent = container.closest('.poem-text-container') || container.parentElement;
        if (!markersParent) return;

        markersParent.querySelectorAll('.poem-line-break-marker, .poem-stanza-number').forEach(m => m.remove());
        const parentRect = markersParent.getBoundingClientRect();
        const parentBorderLeft = Number.parseFloat(window.getComputedStyle(markersParent).borderLeftWidth) || 0;
        const EPSILON = 4;

        container.querySelectorAll('.poem-line, .memorize-line').forEach(line => {
            const rects = [];
            const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT, null, false);
            let textNode;

            while ((textNode = walker.nextNode())) {
                if (!textNode.textContent.trim()) continue;
                const range = document.createRange();
                range.selectNode(textNode);
                Array.from(range.getClientRects()).forEach(r => {
                    if (r.width > 0) rects.push(r);
                });
            }

            if (!rects.length) return;

            const visualLines = [];
            rects.forEach(rect => {
                const group = visualLines[visualLines.length - 1];
                if (!group || Math.abs(group.top - rect.top) > EPSILON) {
                    visualLines.push({top: rect.top, bottom: rect.bottom, right: rect.right});
                } else {
                    group.right = Math.max(group.right, rect.right);
                    group.bottom = Math.max(group.bottom, rect.bottom);
                }
            });

            if (visualLines.length < 2) return;

            for (let i = 0; i < visualLines.length - 1; i++) {
                const {right, bottom} = visualLines[i];
                const marker = document.createElement('span');
                marker.className = 'poem-line-break-marker';
                marker.setAttribute('aria-hidden', 'true');
                marker.style.left = `${right - parentRect.left}px`;
                marker.style.top = `${bottom - parentRect.top}px`;
                markersParent.appendChild(marker);
            }
        });

        const stanzaStarts = container.querySelectorAll('[data-stanza-start="true"]');
        if (SHOW_STANZA_NUMBERS && stanzaStarts.length > 1) {
            stanzaStarts.forEach(line => {
                const lineRect = line.getClientRects()[0] || line.getBoundingClientRect();
                if (!lineRect.height) return;

                let markerLeft = 1;
                const contentStyle = window.getComputedStyle(container);
                const columnCount = Number.parseInt(contentStyle.columnCount, 10) || 1;
                if (columnCount > 1) {
                    const paddingLeft = Number.parseFloat(contentStyle.paddingLeft) || 0;
                    const paddingRight = Number.parseFloat(contentStyle.paddingRight) || 0;
                    const borderLeft = Number.parseFloat(contentStyle.borderLeftWidth) || 0;
                    const columnGap = Number.parseFloat(contentStyle.columnGap) || 0;
                    const contentLeft = container.getBoundingClientRect().left + borderLeft + paddingLeft;
                    const contentWidth = container.clientWidth - paddingLeft - paddingRight;
                    const columnWidth = (contentWidth - columnGap * (columnCount - 1)) / columnCount;
                    const columnStep = columnWidth + columnGap;
                    const columnIndex = Math.min(
                        columnCount - 1,
                        Math.max(0, Math.floor((lineRect.left - contentLeft) / columnStep))
                    );

                    if (columnIndex > 0) {
                        const columnStart = contentLeft + columnIndex * columnStep;
                        markerLeft = columnStart - columnGap / 2 - parentRect.left - parentBorderLeft;
                    }
                }

                const number = document.createElement('span');
                number.className = 'poem-stanza-number';
                number.textContent = line.dataset.stanzaNumber;
                number.setAttribute('aria-hidden', 'true');
                number.style.left = `${markerLeft - 2}px`;
                number.style.top = `${lineRect.top + lineRect.height / 2 - parentRect.top}px`;
                markersParent.appendChild(number);
            });
        }
    }

    /** Обновляет маркеры переноса для всех видимых карточек. */
    updatePoemLineBreakMarkers() {
        $('.poem-content, .memorize-rendered-lines').each((_, el) => this.markPoemLineBreaks($(el)));
    }

    /** Инициализирует ResizeObserver для автообновления маркеров. */
    initPoemLineBreakMarkers() {
        this.poemResizeObserver?.disconnect();
        const main = document.querySelector('#mainContent');
        if (!main) return;

        this.poemResizeObserver = new ResizeObserver(() => {
            requestAnimationFrame(() => this.updatePoemLineBreakMarkers());
        });
        this.poemResizeObserver.observe(main);
        requestAnimationFrame(() => this.updatePoemLineBreakMarkers());
    }

    /** Пересчитывает высоту сайдбара при скролле/ресайзе. */
    updateSidebarHeight() {
        const $sidebar = $('.authors-sidebar');
        const $resizer = $('.sidebar-resizer');
        const $layout = $('.content-layout');
        if (!$layout.length || !$sidebar.length) return;

        const layoutTop = $layout[0].getBoundingClientRect().top;
        const stickyTop = 20;
        const height = window.innerHeight - Math.max(stickyTop, layoutTop) - 5;

        $sidebar.css('height', height + 'px');
        $resizer.css('height', height + 'px');
    }


    /* ==========================================================================
       6. Привязка событий / Event Bindings
       ========================================================================== */

    /** Точка входа: делегирует регистрацию событий по группам. */
    bindEvents() {
        this.bindResizer();
        this.bindGlobalEvents();
        this.bindVideoPlaylistEvents();
        this.bindHeaderEvents();
        this.bindSidebarEvents();
        this.bindAuthorEvents();
        this.bindPostEvents();
        this.bindDataEvents();
    }

    /**
     * Ресайзер сайдбара (drag-to-resize).
     */
    bindResizer() {
        const $layout = $('.content-layout');
        const $sidebar = $('.authors-sidebar');
        const $resizer = $('.sidebar-resizer');
        let isResizing = false;

        $resizer.on('mousedown', function (e) {
            // В свёрнутом виде ширина сайдбара задана CSS, а перетаскивание
            // перезаписывало бы её inline-стилем и записало в localStorage
            // значение, близкое к 44px. После восстановления ширина
            // оказывалась неадекватной, поэтому здесь разделитель только
            // принимает двойной клик (initFullscreen) и не перетаскивается.
            if ($('body').hasClass('fullscreen-mode')) return;

            e.preventDefault();
            isResizing = true;
            $('body').addClass('is-resizing');

            $(document).on('mousemove.sidebarResize', function (e) {
                if (!isResizing) return;
                const width = Math.max(220, Math.min(600, e.clientX - $layout.offset().left));
                $sidebar.css('flex-basis', `${width}px`);
            });

            $(document).on('mouseup.sidebarResize', function () {
                isResizing = false;
                $('body').removeClass('is-resizing');
                $(document).off('.sidebarResize');
                app.store.saveSidebar(Math.round($sidebar.outerWidth()));
            });
        });
    }

    /**
     * Глобальные события: Esc, «наверх», хедер при скролле,
     * меню закладок, клики по строкам произведений.
     */
    bindGlobalEvents() {
        const scrollTopBtn = document.getElementById('scrollTopBtn');
        window.addEventListener('scroll', () => {
            scrollTopBtn.classList.toggle('d-none', window.scrollY <= 300);
        });
        scrollTopBtn.addEventListener('click', () => window.scrollTo({top: 0, behavior: 'smooth'}));

        this.updateSidebarHeight();
        window.addEventListener('scroll', () => {
            const header = document.querySelector('.app-header');
            header?.classList.toggle('scrolled', window.scrollY > 100);
            this.updateSidebarHeight();
        });
        window.addEventListener('resize', () => this.updateSidebarHeight());

        $(document).on('keydown', (e) => {
            // В модалке плейлиста Escape сначала снимает фильтр (обработчик ниже).
            if ((e.key === 'Escape' || e.keyCode === 27) && this.ui.isVideoPlaylistOpen()) return;
            if ((e.key === 'Escape' || e.keyCode === 27) && $('.post-tag-form:not(.d-none)').length) {
                e.preventDefault();
                $('.post-tag-form').addClass('d-none');
                return;
            }

            if ((e.key === 'Escape' || e.keyCode === 27) && !$('#postTagFilterMenu').hasClass('d-none')) {
                e.preventDefault();
                this.closePostTagFilterMenu(true);
                return;
            }

            // Горячие клавиши — только «голая» клавиша, без модификаторов.
            // Иначе мы перехватываем системные сочетания: Ctrl+R — перезагрузка
            // страницы, Alt+←/→ — история браузера, Ctrl+F — поиск. Набирать
            // клавиши можно и в русской раскладке, но всегда без Ctrl/Alt/
            // Shift/Super — они принадлежат браузеру и системе.
            if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;

            if ((e.key === 'Escape' || e.keyCode === 27) && $('#searchInput').val() !== '') {
                e.preventDefault();
                this.resetSearchQuery();
                this.refresh(true);
            } else if ((e.key === 'Escape' || e.keyCode === 27) && this.store.selectedPostTag) {
                e.preventDefault();
                this.clearPostTagFilter();
                this.store.selectedPostId = null;
                this.refresh(false);
            }

            // Не мешаем вводу: пропускаем любой редактируемый элемент,
            // а не только строку поиска — иначе «B» в поле заметки
            // не поставил бы закладку, а переписал букву.
            const $target = $(e.target);
            const isEditing = $target.is('input, textarea, select, [contenteditable="true"]');

            if (isEditing || $('.modal.show').length) return;

            switch (e.key) {
                case 'ArrowRight':
                    if (this.navigatePoem(1)) e.preventDefault();
                    break;
                case 'ArrowLeft':
                    if (this.navigatePoem(-1)) e.preventDefault();
                    break;
                case 'b':
                case 'B':
                case 'ь':
                case 'Ь':
                    // Русская раскладка: B идёт по той же физической клавише
                    if (this.toggleCurrentPostBookmark()) e.preventDefault();
                    break;
                case 'r':
                case 'R':
                case 'к':
                case 'К':
                    if (this.showRandomPoem()) e.preventDefault();
                    break;
                case 'f':
                case 'F':
                case 'а':
                case 'А':
                    e.preventDefault();
                    $('#searchInput').focus();
                    break;
            }
        });

        $(document).on('click', '#validateLibraryBtn', async () => {
            const $overlay = $(`
                <div id="libraryCheckOverlay" style="position:fixed; inset:0; background:rgba(0,0,0,.6); z-index:9999; display:flex; align-items:center; justify-content:center; color:#fff;">
                    <div class="bg-dark p-4 rounded shadow text-center border border-secondary" style="width:320px;">
                        <div class="fw-bold mb-2">Проверка библиотеки...</div>
                        <div id="libraryCheckPercent" class="small mb-1">0%</div>
                        <div class="progress" style="height:18px;"><div id="libraryCheckProgress" class="progress-bar progress-bar-striped progress-bar-animated bg-accent" style="width:0"></div></div>
                    </div>
                </div>`).appendTo('body');
            $('body').css('cursor', 'wait');
            try {
                this.libraryErrorScanner = new LibraryErrorScanner();
                this.libraryErrorIssues = await this.libraryErrorScanner.scanAsync(this.store.data, percent => {
                    const value = Math.min(100, Math.max(0, percent));
                    $('#libraryCheckProgress').css('width', `${value}%`);
                    $('#libraryCheckPercent').text(`${value}%`);
                });
                this.libraryErrorScanner.renderResults(this.libraryErrorIssues);
                bootstrap.Modal.getOrCreateInstance(document.getElementById('libraryErrorsModal')).show();
            } catch (err) {
                console.error('Ошибка при проверке библиотеки:', err);
                alert('Не удалось проверить библиотеку. Подробности доступны в консоли.');
            } finally {
                $overlay.remove();
                $('body').css('cursor', 'default');
            }
        });

        $(document).on('click', '.library-error-filter', (e) => {
            const category = e.currentTarget.getAttribute('data-category') || 'all';
            this.libraryErrorScanner?.renderResults(this.libraryErrorIssues || [], category);
        });

        $(document).on('click', '.library-error-open', (e) => {
            const authorId = e.currentTarget.getAttribute('data-author-id');
            const postId = e.currentTarget.getAttribute('data-post-id');
            const author = this.store.data.authors.find(item => item.id === authorId);
            if (!author) return;
            const post = postId ? (author.posts || []).find(item => item.id === postId) : null;
            const modalElement = document.getElementById('libraryErrorsModal');
            modalElement.addEventListener('hidden.bs.modal', () => {
                if (post) this.ui.openPostModal({ ...post, authorId: author.id }, author.id, this.store.data.authors);
                else this.ui.openAuthorModal(author);
            }, { once: true });
            bootstrap.Modal.getOrCreateInstance(modalElement).hide();
        });

        // Меню закладок и навигация по произведениям из дропдауна
        document.addEventListener('click', (e) => {
            const btn = e.target.closest('.js-toggle-bookmarks');
            const wrapper = e.target.closest('.bookmark-dropdown-wrapper');
            const postLink = e.target.closest('.timeline-post-link');

            if (btn) {
                this.ui.toggleBookmarksMenu(wrapper);
            } else if (postLink) {
                const postId = postLink.dataset.postId;
                if (postId) {
                    document.querySelectorAll('.bookmarks-dropdown-container').forEach(el => el.innerHTML = '');
                    const previousAuthorId = this.store.selectedAuthorId;
                    const hadSearch = Boolean($('#searchInput').val());
                    for (const author of this.store.data.authors) {
                        const found = author.posts?.find(p => p.id === postId);
                        if (found) {
                            this.resetSearchQuery();
                            this.store.selectedAuthorId = author.id;
                            this.store.selectedPostId = postId;
                            this.store.markAsViewed(author.id);
                            this.updatePoemSelection(previousAuthorId,
                                hadSearch || this.store.authorSortMode === SORT_AUTHORS.RECENT);
                            this.ui.scrollToPost(author.id, postId);
                            break;
                        }
                    }
                }
            } else if (!e.target.closest('.bookmarks-dropdown-container')) {
                document.querySelectorAll('.bookmarks-dropdown-container').forEach(el => el.innerHTML = '');
            }
        });

        // Закладка на строку произведения (click toggle) с синхронизацией колонок
        $(document).on('click', '.poem-line', (e) => {
            let $line = $(e.target).closest('.poem-line');
            let $card = $line.closest('.poem-card');
            const $search = $('#searchInput');
            const postId = $card.data('post-id');
            const authorId = $card.data('author-id');

            if (authorId && postId) {
                if ($search.length && $search.val()) {
                    const lineIndex = $line.data('line-index');
                    this.store.selectedPostId = postId;
                    this.store.selectedAuthorId = authorId;
                    this.resetSearchQuery();
                    this.refresh(false);

                    const renderedCard = [...document.querySelectorAll('.poem-card')]
                        .find(card => card.dataset.postId === postId);
                    const renderedLine = [...(renderedCard?.querySelectorAll('.poem-line') || [])]
                        .find(line => Number(line.dataset.lineIndex) === Number(lineIndex));
                    if (renderedLine) {
                        $line = $(renderedLine);
                        $card = $line.closest('.poem-card');
                    }
                }

                this.store.markAsViewed(authorId);
                if (this.store.selectedPostId) this.ui.scrollSidebarPostIntoView(authorId, postId);
                else this.ui.focusSidebarPost(authorId, postId);
            }

            const $pair = this.getLinePair($card, $line);
            if ($pair.first().hasClass('active-bookmark')) {
                $pair.removeClass('active-bookmark');
                return;
            }
            $card.find('.poem-line.active-bookmark').removeClass('active-bookmark');
            $pair.addClass('active-bookmark');
        });

        $(document).on('mouseenter mouseleave', '.poem-line', (e) => {
            const $line = $(e.currentTarget);
            const $card = $line.closest('.poem-card');
            if (!$card[0]?.querySelector('.poem-parallel-container')) return;

            const $pair = this.getLinePair($card, $line);
            $pair.toggleClass('hover', e.type === 'mouseenter');
        });
    }

    /** Привязка кнопок общего плейлиста YouTube. */
    bindVideoPlaylistEvents() {
        $('#videoPlaylistBtn').on('click', () => {
            this.ui.openVideoPlaylist(this.store.data.authors);
            this.updateUrlState();
        });
        $('#videoPlaylistPrev').on('click', () => {
            this.ui.previousVideoPlaylistItem();
            this.updateUrlState();
        });
        $('#videoPlaylistNext').on('click', () => {
            this.ui.nextVideoPlaylistItem();
            this.updateUrlState();
        });
        $(document).on('change', 'input[name="videoPlaylistMode"]', (e) => {
            this.ui.setVideoPlaylistMode(e.currentTarget.value);
            this.updateUrlState();
        });
        // Нативный hidden приходит после обработчика PoemUI, который снимает
        // флаг открытого плейлиста; иначе URL сохранял старые playlist/video.
        document.getElementById('videoPlaylistModal').addEventListener('hidden.bs.modal', () => this.updateUrlState());
        $(document).on('change', '.video-playlist-selection-input', (e) => {
            this.ui.setVideoPlaylistSelection(e.currentTarget.dataset.playlistKey, e.currentTarget.checked);
        });
        $(document).on('click', '.video-playlist-item', (e) => {
            const orderIndex = Number(e.currentTarget.dataset.playlistIndex);
            this.ui.selectVideoPlaylistCursor(orderIndex);
            this.updateUrlState();
        });
        // Клик по автору или произведению в шапке плейлиста переводит к нему
        // в библиотеке, не закрывая окно плейлиста.
        $(document).on('click', '.video-playlist-title-link', (e) => {
            const link = e.currentTarget;
            this.navigateToLibraryItem(link.dataset.authorId, link.dataset.postId || null);
        });
        $('#videoPlaylistSearchInput').on('input', (e) => {
            this.ui.setVideoPlaylistFilter(e.currentTarget.value);
        });
        $('#videoPlaylistSearchClear').on('click', () => {
            this.ui.resetVideoPlaylistFilter();
            this.ui.renderVideoPlaylistItems();
            $('#videoPlaylistSearchInput').trigger('focus');
        });
        $(document).on('keydown', (e) => {
            if (e.key !== 'Escape') return;
            if (this.ui.handleVideoPlaylistEscape()) {
                e.preventDefault();
                e.stopImmediatePropagation();
            }
        });
        this.bindVideoPlaylistDrag();
    }

    /** Переход к автору или произведению из шапки плейлиста без его закрытия. */
    navigateToLibraryItem(authorId, postId = null) {
        const author = authorId ? this.store.getAuthorById(authorId) : null;
        if (!author) return;
        const previousAuthorId = this.store.selectedAuthorId;
        const hadSearch = Boolean($('#searchInput').val());
        if (hadSearch) this.resetSearchQuery();
        this.store.selectedAuthorId = author.id;
        this.store.selectedPostId = postId && (author.posts || []).some(p => p.id === postId) ? postId : null;
        this.store.markAsViewed(author.id);
        this.updatePoemSelection(previousAuthorId,
            hadSearch || this.store.authorSortMode === SORT_AUTHORS.RECENT);
        if (this.store.selectedPostId) this.ui.scrollToPost(author.id, this.store.selectedPostId);
        else this.ui.scrollToAuthor(author.id);
    }

    /** Перетаскивание окна плейлиста за свободное место в хедере. */
    bindVideoPlaylistDrag() {
        const modal = document.getElementById('videoPlaylistModal');
        const dialog = modal.querySelector('.modal-dialog');
        let dragOrigin = null;
        let offsetX = 0;
        let offsetY = 0;

        modal.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            if (!e.target.closest('.video-playlist-drag-area')) return;
            if (e.target.closest('button, a, input, select, label')) return;
            e.preventDefault();
            dragOrigin = { x: e.clientX - offsetX, y: e.clientY - offsetY };
            dialog.classList.add('is-dragging');
        });
        $(document).on('pointermove.videoPlaylistDrag', (e) => {
            if (!dragOrigin) return;
            offsetX = e.clientX - dragOrigin.x;
            offsetY = e.clientY - dragOrigin.y;
            dialog.style.transform = `translate(${offsetX}px, ${offsetY}px)`;
        });
        $(document).on('pointerup.videoPlaylistDrag pointercancel.videoPlaylistDrag', () => {
            dragOrigin = null;
            dialog.classList.remove('is-dragging');
        });
        modal.addEventListener('hidden.bs.modal', () => {
            dragOrigin = null;
            offsetX = 0;
            offsetY = 0;
            dialog.style.transform = '';
            dialog.classList.remove('is-dragging');
        });
    }

     getLinePair($card, $line) {
        if (!$card[0]?.querySelector('.poem-parallel-container')) return $line;

        const lineIndex = Number($line.data('line-index'));
        if (isNaN(lineIndex)) return $line;

        const isTranslation = $line.hasClass('poem-line--translation');
        const targetClass = isTranslation ? '.poem-line--original' : '.poem-line--translation';
        const $target = $card.find(`${targetClass}[data-line-index="${lineIndex}"]`).first();

        return $target.length ? $line.add($target) : $line;
    }

    /**
     * События шапки: логотип, поиск, шрифт, колонки.
     */
    bindHeaderEvents() {
        $('.clickable-logo').on('click', () => {
            this.applyRandomPoeticTitle();
            this.resetTitleChangeTimer();
        });

        $('#searchInput').on('input', () => {
            clearTimeout(this.searchTimer);
            this.searchTimer = setTimeout(() => this.refresh(), 400);
            this.toggleClearButton();
        });

        $('#searchInput').on('focus', function () {
            $(this).select();
        });

        $('#clearSearchBtn').on('click', () => {
            this.resetSearchQuery();
            $('#searchInput').trigger('input').focus();
        });

        $(document).on('change', 'input[name="fontSize"]', (e) => {
            localStorage.setItem(STORAGE_KEYS.FONT_SIZE, $(e.target).val());
            this.applyFontSize();
        });

        $(document).on('change', 'input[name="columns"]', (e) => {
            const wasParallel = localStorage.getItem(STORAGE_KEYS.COLUMNS) === COLUMNS.PARALLEL;
            const isParallel = $(e.target).val() === COLUMNS.PARALLEL;
            localStorage.setItem(STORAGE_KEYS.COLUMNS, $(e.target).val());
            if (wasParallel || isParallel) this.refreshMainContent();
            else {
                this.applyColumns();
                this.updatePoemLineBreakMarkers();
            }
        });
    }

    /**
     * События сайдбара: выбор автора, переход к произведению, сортировка.
     */
    bindSidebarEvents() {
        $(document).on('click', '.author-card', (e) => {
            e.preventDefault();
            const id = $(e.currentTarget).data('id');
            this.store.selectedAuthorId = id;
            this.store.selectedPostId = null;
            this.store.markAsViewed(id);
            this.refresh();
        });

        $(document).on('click', '.author-post-item', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const postId = $(e.currentTarget).data('post-id');
            const authorId = $(e.currentTarget).closest('.author-card-wrapper').find('.author-card').data('id');
            const previousAuthorId = this.store.selectedAuthorId;
            if (authorId) {
                this.store.selectedAuthorId = authorId;
                this.store.markAsViewed(authorId);
            }
            this.store.selectedPostId = postId || null;
            this.updatePoemSelection(previousAuthorId,
                Boolean(authorId && this.store.authorSortMode === SORT_AUTHORS.RECENT));
            this.ui.scrollToPost(authorId, postId);
        });

        $(document).on('change', 'input[name="authorSort"]', (e) => {
            this.store.authorSortMode = $(e.target).val();
            this.store.saveSettings();
            this.refresh();
        });
    }

    /**
     * События авторов: добавление, редактирование, удаление, фото, парсинг ФИО.
     */
    bindAuthorEvents() {
        $('#addAuthorBtn').on('click', () => this.ui.openAuthorModal());

        $(document).on('click', '#editAuthorBtn', () => {
            const author = this.store.getAuthorById(this.store.selectedAuthorId);
            if (author) this.ui.openAuthorModal(author);
        });

        // Двойной клик по аватару Hero — редактировать автора
        $(document).on('dblclick', '.hero-avatar-img', () => {
            const author = this.store.getAuthorById(this.store.selectedAuthorId);
            if (author) this.ui.openAuthorModal(author);
        });

        // Одиночный клик по аватару Hero — прокрутить сайдбар к автору
        $(document).on('click', '.hero-avatar-img', (e) => {
            e.preventDefault();
            if ($('#searchInput').val()) {
                this.resetSearchQuery();
                this.refresh();
            }
            const author = this.store.getAuthorById(this.store.selectedAuthorId);
            if (author) this.ui.scrollToAuthor(author.id);
        });

        // Клик по имени автора выполняет то же действие, что и клик по аватару Hero
        $(document).on('click', '.hero-author-name-button', (e) => {
            e.preventDefault();
            $('.hero-avatar-img').trigger('click');
        });

        // «Смотреть все» — сброс поиска и фокус в сайдбаре
        $(document).on('click', 'a.view-all', (e) => {
            e.preventDefault();
            this.clearPostTagFilter();
            this.resetSearchQuery();
            this.store.selectedPostId = null;
            this.refresh(false);
            const author = this.store.getAuthorById(this.store.selectedAuthorId);
            if (author) {
                this.ui.scrollToAuthor(author.id);
                this.store.markAsViewed(author.id);
            }
        });

        // Двойной клик по аватару в сайдбаре — редактировать автора
        $(document).on('dblclick', '.author-avatar-img', (e) => {
            e.stopPropagation();
            const authorId = $(e.currentTarget).closest('.author-card').data('id');
            const author = this.store.getAuthorById(authorId);
            if (author) {
                this.store.selectedAuthorId = authorId;
                this.refresh();
                this.ui.openAuthorModal(author);
            }
        });

        // Парсинг ФИО и дат из буфера обмена
        $('#parseClipboardBtn').on('click', async () => {
            try {
                let text = await navigator.clipboard.readText();
                if (!text) {
                    alert('Буфер обмена пуст!');
                    return;
                }

                text = normalizeUnicode(text);
                const parsed = this._parseAuthorText(text);
                const order = $('input[name="nameOrder"]:checked').val();
                const distributed = this._distributeNameParts(parsed.parts, order);

                $('#authorForm').data('parsedParts', parsed.parts);
                if (distributed.lastName) $('#authorLastName').val(distributed.lastName);
                if (distributed.firstName) $('#authorFirstName').val(distributed.firstName);
                if (distributed.surName) $('#authorSurName').val(distributed.surName);
                if (parsed.birthYear) $('#authorBirthYear').val(parsed.birthYear);
                if (parsed.deathYear) $('#authorDeathYear').val(parsed.deathYear);
            } catch {
                alert('Не удалось прочитать буфер обмена. Разрешите доступ в браузере.');
            }
        });

        // Переключатель порядка ФИО
        $(document).on('change', 'input[name="nameOrder"]', () => {
            const parts = $('#authorForm').data('parsedParts');
            if (!parts?.length) return;
            const distributed = this._distributeNameParts(parts, $('input[name="nameOrder"]:checked').val());
            $('#authorLastName').val(distributed.lastName);
            $('#authorFirstName').val(distributed.firstName);
            $('#authorSurName').val(distributed.surName);
        });

        // Переключение источника фото: файл / URL / буфер
        $('input[name="photoSourceMode"]').on('change', (e) => {
            const mode = $(e.target).val();
            $('#photoFileInputContainer').toggleClass('d-none', mode !== 'file');
            $('#photoUrlInputContainer').toggleClass('d-none', mode !== 'url');
            $('#photoBufferInputContainer').toggleClass('d-none', mode !== 'buffer');
        });

        // Загрузка фото из буфера обмена (кнопка)
        $('#pastePhotoFromBufferBtn').on('click', async () => {
            try {
                if (!navigator.clipboard?.read) {
                    alert('Ваш браузер не поддерживает чтение файлов из буфера обмена.');
                    return;
                }
                const items = await navigator.clipboard.read();
                let imageFile = null;
                for (const item of items) {
                    const type = item.types.find(t => t.startsWith('image/'));
                    if (type) {
                        imageFile = new File([await item.getType(type)], 'clipboard_image.png', {type});
                        break;
                    }
                }
                if (!imageFile) {
                    alert('В буфере обмена нет изображения!');
                    return;
                }
                await this._setPhotoFromFile(imageFile);
            } catch (err) {
                console.error(err);
                alert('Не удалось прочитать изображение из буфера.');
            }
        });

        // Автовставка картинки по Ctrl+V в модалке автора
        $('#authorModal').on('paste', async (e) => {
            const items = e.originalEvent.clipboardData?.items;
            if (!items) return;
            for (const item of items) {
                if (item.type.startsWith('image/')) {
                    e.preventDefault();
                    const file = item.getAsFile();
                    if (file) {
                        try {
                            await this._setPhotoFromFile(file);
                            $('#photoModeBuffer').prop('checked', true).trigger('change');
                        } catch {
                            alert('Ошибка сжатия изображения');
                        }
                    }
                    break;
                }
            }
        });

        // Загрузка фото по URL
        $('#loadPhotoFromUrlBtn').on('click', async () => {
            const url = $('#authorPhotoUrlInput').val().trim();
            if (!url) {
                alert('Введите URL картинки!');
                return;
            }
            const $btn = $('#loadPhotoFromUrlBtn').prop('disabled', true).text('Загрузка...');
            try {
                const base64 = await imageUrlToBase64(url, 300, 300, 0.8);
                this._applyPhotoToForm(base64);
            } catch (err) {
                alert('Ошибка загрузки по URL: ' + err.message);
            } finally {
                $btn.prop('disabled', false).text('Загрузить');
            }
        });

        // Удаление фото
        $('#removePhotoBtn').on('click', () => {
            const placeholder = "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><circle cx='50' cy='50' r='50' fill='%23d8c8b8'/><text x='50%' y='55%' font-size='35' text-anchor='middle' dominant-baseline='middle' fill='%235c4a3e'>📷</text></svg>";
            $('#authorPhotoInput').val('');
            $('#authorPhotoUrlInput').val('');
            $('#authorPhotoBase64').val('');
            $('#authorPhotoPreview').attr('src', placeholder);
            $('#removePhotoBtn').addClass('d-none');
        });

        $('#authorModal').on('shown.bs.modal', () => $('#authorLastName').focus());

        // Сохранение формы автора
        $('#authorForm').on('submit', (e) => {
            e.preventDefault();
            const cleanInt = (id) => {
                const v = this._cleanNumericValue($(`#${id}`).val());
                return v ? parseInt(v, 10) : null;
            };
            const {id: newId, isModified} = this.store.saveAuthor({
                id: $('#authorId').val() || null,
                lastName: $('#authorLastName').val().trim(),
                firstName: $('#authorFirstName').val().trim(),
                surName: $('#authorSurName').val().trim(),
                birthYear: cleanInt('authorBirthYear'),
                deathYear: cleanInt('authorDeathYear'),
                photo: $('#authorPhotoBase64').val() || ''
            });
            this.store.selectedAuthorId = newId;
            this.ui.closeAuthorModal();
            if (isModified) this.refresh();
        });

        // Удаление автора
        $('#deleteAuthorBtn').on('click', () => {
            const authorId = $('#authorId').val();
            if (!authorId) return;
            if (confirm('Вы уверены, что хотите удалить автора и все его произведения?')) {
                this.store.deleteAuthor(authorId);
                this.ui.closeAuthorModal();
                this.refresh();
            }
        });

        // Очистка мусора при вставке во все текстовые поля модалок
        $('#authorModal input[type="text"], #authorModal textarea, #postModal input[type="text"], #postModal textarea')
            .on('paste', function (e) {
                const text = (e.originalEvent.clipboardData || window.clipboardData).getData('text/plain');
                if (!text) return;
                e.preventDefault();
                const input = this;
                const start = input.selectionStart || 0;
                const end = input.selectionEnd || 0;
                const cleaned = cleanPastedText(text);
                const newVal = $(input).val().substring(0, start) + cleaned + $(input).val().substring(end);
                $(input).val(newVal);
                input.setSelectionRange(start + cleaned.length, start + cleaned.length);
                $(input).trigger('input');
            });
    }

    /**
     * Сжимает файл изображения и устанавливает его в форму автора.
     * @private
     */
    async _setPhotoFromFile(file) {
        const base64 = await compressImage(file, 300, 300, 0.8);
        this._applyPhotoToForm(base64);
    }

    /**
     * Устанавливает base64-фото в поля формы автора.
     * @private
     */
    _applyPhotoToForm(base64) {
        $('#authorPhotoBase64').val(base64);
        $('#authorPhotoPreview').attr('src', base64);
        $('#removePhotoBtn').removeClass('d-none');
    }

    /**
     * События произведений: добавление, редактирование, удаление,
     * ссылки, закладки, HTML-режим, случайное произведение.
     */
    bindPostEvents() {
        $(document).on('click', '.memorize-mode-btn', (e) => {
            e.preventDefault();
            this.toggleMemorizeMode($(e.currentTarget).closest('.poem-card'));
        });
        $(document).on('change', '.memorize-level-input', (e) => {
            this.setMemorizeLevel($(e.currentTarget).closest('.poem-card'), Number(e.currentTarget.value));
        });
        $(document).on('click', '.memorize-line', (e) => {
            $(e.currentTarget).toggleClass('is-revealed');
        });
        $(document).on('keydown', '.memorize-line', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            $(e.currentTarget).toggleClass('is-revealed');
        });

        $(document).on('input', '#postTitle', (e) => {
            const limitedTitle = this._limitPostTitle(e.currentTarget.value);
            if (limitedTitle !== e.currentTarget.value) {
                e.currentTarget.value = limitedTitle;
                e.currentTarget.setSelectionRange(limitedTitle.length, limitedTitle.length);
            }
        });

        $(document).on('click', '#addPostBtn', () => {
            if (!this.store.selectedAuthorId) {
                alert('Сначала выберите или создайте автора!');
                return;
            }
            this.ui.openPostModal(null, this.store.selectedAuthorId, this.store.data.authors);
        });

        $(document).on('click', '.edit-post-btn', (e) => {
            const postId = $(e.currentTarget).data('post-id');
            let post = null, postAuthorId = null;
            for (const author of this.store.data.authors) {
                const found = author.posts?.find(p => p.id === postId);
                if (found) {
                    post = found;
                    postAuthorId = author.id;
                    break;
                }
            }
            if (post) {
                post.authorId = postAuthorId;
                this.ui.openPostModal(post, this.store.selectedAuthorId, this.store.data.authors);
            }
        });

        $(document).on('input', '#postAuthorSearch', () => {
            this.ui.renderAuthorSearchDropdown(this.store.data.authors, $('#postAuthorSearch').val());
        });
        $(document).on('focus', '#postAuthorSearch', function () {
            $(this).select();
        });

        $(document).on('click', '.author-search-item', (e) => {
            const author = this.store.getAuthorById($(e.currentTarget).data('author-id'));
            if (author) {
                $('#postAuthorId').val(author.id);
                $('#postAuthorSearch').val(`${author.lastName} ${author.firstName}`);
                $('#authorSearchDropdown').addClass('d-none');
            }
        });

        $(document).on('click', (e) => {
            if (!$(e.target).closest('.author-search-wrapper').length) $('#authorSearchDropdown').addClass('d-none');
        });

        $('#useHtmlToggle').on('change', (e) => {
            const isHtml = $(e.target).is(':checked');
            $('#plainTextContainer').toggleClass('d-none', isHtml);
            $('#htmlTextContainer').toggleClass('d-none', !isHtml);
        });

        $('#addLinkRowBtn').on('click', () => this.ui.addLinkRow('', '', true));
        $(document).on('click', '.remove-link-btn', (e) => $(e.currentTarget).closest('.link-row').remove());
        $('#addFootnoteRowBtn').on('click', () => {
            const usedNumbers = $('#footnotesListContainer .footnote-number-input').map((_, el) => Number($(el).val())).get();
            let nextNumber = 1;
            while (usedNumbers.includes(nextNumber)) nextNumber++;
            this.ui.addFootnoteRow(String(nextNumber), '', true);
        });
        $(document).on('click', '.post-optional-toggle', (e) => {
            const $button = $(e.currentTarget);
            const target = $button.data('target');
            const $section = $(target);
            const expanded = $section.hasClass('d-none');
            $section.toggleClass('d-none', !expanded);
            $button.attr('aria-expanded', String(expanded)).find('.optional-toggle-icon').text(expanded ? '－' : '＋');
        });
        $(document).on('click', '.remove-footnote-btn', (e) => $(e.currentTarget).closest('.footnote-row').remove());
        $(document).on('click', '.poem-footnote-ref, .poem-footnote-backref', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const card = e.currentTarget.closest('.poem-card');
            const targetId = e.currentTarget.getAttribute('data-footnote-target');
            if (!card || !targetId) return;

            const target = Array.from(card.querySelectorAll('[id]')).find(element => element.id === targetId);
            if (!target) return;

            target.scrollIntoView({ behavior: 'smooth', block: 'center' });
            target.classList.add('footnote-target-active');
            window.setTimeout(() => target.classList.remove('footnote-target-active'), 1400);
        });
        $(document).on('click', '.copy-poem-link-btn', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            const $button = $(e.currentTarget);
            const url = String($button.attr('data-url') || '');
            try {
                if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(url);
                } else {
                    const textarea = document.createElement('textarea');
                    textarea.value = url;
                    textarea.style.position = 'fixed';
                    textarea.style.opacity = '0';
                    document.body.appendChild(textarea);
                    textarea.select();
                    const copied = document.execCommand('copy');
                    textarea.remove();
                    if (!copied) throw new Error('Буфер обмена недоступен');
                }
                $button.attr('title', 'Ссылка скопирована');
                window.setTimeout(() => $button.attr('title', 'Скопировать ссылку'), 1500);
            } catch (error) {
                alert('Не удалось скопировать ссылку.');
            }
        });

        $(document).on('click', '.bookmark-btn', (e) => {
            e.stopPropagation();
            const $btn = $(e.currentTarget);
            const postId = $btn.data('post-id');
            if (!postId) return;
            const isBookmarked = !this.store.getPostBookmark(postId);
            this.store.toggleBookmark(postId, isBookmarked);
            this.updateBookmarkDisplay(postId, isBookmarked);
        });

        $('#postTagFilter').on('click', () => {
            if ($('#postTagFilterMenu').hasClass('d-none')) this.openPostTagFilterMenu();
            else this.closePostTagFilterMenu();
        }).on('keydown', (e) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            e.preventDefault();
            if ($('#postTagFilterMenu').hasClass('d-none')) this.openPostTagFilterMenu(true);
            else this.movePostTagFilterFocus(e.key === 'ArrowDown' ? 1 : -1);
        });

        $(document).on('click', '.post-tag-filter-option', (e) => {
            this.selectPostTagFilter(String($(e.currentTarget).attr('data-value') || ''));
        });

        $(document).on('keydown', '.post-tag-filter-option', (e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                this.movePostTagFilterFocus(e.key === 'ArrowDown' ? 1 : -1);
            } else if (e.key === 'Home' || e.key === 'End') {
                e.preventDefault();
                this.movePostTagFilterFocus(0, e.key === 'Home' ? 'first' : 'last');
            }
        });

        $(document).on('click', (e) => {
            if (!$(e.target).closest('.post-tag-filter-wrapper').length) this.closePostTagFilterMenu();
        });

        $(document).on('click', '#clearPostTagFilter', (e) => {
            e.preventDefault();
            if (!this.clearPostTagFilter()) return;
            this.closePostTagFilterMenu();
            this.store.selectedPostId = null;
            this.refresh(false);
        });

        $(document).on('click', '.clear-post-tag-filter', () => {
            this.store.selectedPostTag = '';
            this.store.selectedPostId = null;
            this.store.saveSettings();
            this.refresh(false);
        });

        $(document).on('click', '.post-tag-add', (e) => {
            e.stopPropagation();
            const $control = $(e.currentTarget).closest('.post-tags-control');
            $('.post-tag-form').not($control.find('.post-tag-form')).addClass('d-none');
            $control.find('.post-tag-form').toggleClass('d-none');
            $control.find('.post-tag-input').trigger('focus');
        });

        $(document).on('click', (e) => {
            const $target = $(e.target);
            if ($target.closest('.post-tag-form, .post-tag-add').length) return;
            $('.post-tag-form').addClass('d-none');
        });

        $(document).on('click', '.post-tag-remove', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const $button = $(e.currentTarget);
            this.updatePostTag($button.data('post-id'), $button.data('tag'), false);
        });

        $(document).on('change', '.post-tag-existing', (e) => {
            const $form = $(e.currentTarget).closest('.post-tag-form');
            if ($(e.currentTarget).val()) $form.find('.post-tag-input').val('');
        });

        $(document).on('input', '.post-tag-input', (e) => {
            if ($(e.currentTarget).val()) $(e.currentTarget).closest('.post-tag-form').find('.post-tag-existing').val('');
        });

        $(document).on('submit', '.post-tag-form', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const $form = $(e.currentTarget);
            const tag = $form.find('.post-tag-existing').val() || $form.find('.post-tag-input').val();
            const postId = $form.closest('.post-tags-control').data('post-id');
            if (this.updatePostTag(postId, tag, true)) return;
            else $form.find('.post-tag-input').trigger('focus');
        });

        // Сохранение формы произведения
        $('#postForm').on('submit', async (e) => {
            e.preventDefault();
            const isHtml = $('#useHtmlToggle').is(':checked');
            const contentText = $('#postContent').val().trim();
            const contentHtml = $('#postContentHtml').val().trim();
            const authorId = $('#postAuthorId').val();

            if (!isHtml && !contentText) {
                alert('Заполните текст произведения!');
                return;
            }
            if (isHtml && !contentHtml) {
                alert('Заполните HTML код произведения!');
                return;
            }
            if (!authorId) {
                alert('Выберите автора!');
                return;
            }

            const rawTitle = $('#postTitle').val().trim();
            const title = this._limitPostTitle(rawTitle || this._extractFirstLine(isHtml ? contentHtml : contentText, isHtml));
            const yearRaw = this._cleanNumericValue($('#postYear').val());

            const links = [];
            $('#linksListContainer .link-row').each((_, el) => {
                const url = $(el).find('.link-url-input').val().trim();
                if (url) links.push({title: $(el).find('.link-title-input').val().trim(), url});
            });

            const footnotes = {};
            let invalidFootnote = false;
            $('#footnotesListContainer .footnote-row').each((_, el) => {
                const number = $(el).find('.footnote-number-input').val().trim();
                const text = $(el).find('.footnote-text-input').val().trim();
                if (!number && !text) return;
                if (!/^\d+$/.test(number) || Number(number) < 1 || !text || Object.hasOwn(footnotes, String(Number(number)))) {
                    invalidFootnote = true;
                    return false;
                }
                footnotes[String(Number(number))] = text;
            });
            if (invalidFootnote) {
                alert('У каждой сноски должен быть уникальный положительный номер и текст.');
                return;
            }

            const contentForFootnotes = isHtml
                ? new DOMParser().parseFromString(contentHtml, 'text/html').body.textContent || ''
                : contentText;
            const epigraph = $('#postEpigraph').val().trim();
            const referencedFootnotes = new Set(
                Array.from(`${epigraph}\n${contentForFootnotes}`.matchAll(/\[(\d+)\]/g), match => match[1])
            );
            const definedFootnotes = new Set(Object.keys(footnotes));
            const warnings = [];
            for (const number of referencedFootnotes) {
                if (!definedFootnotes.has(number)) warnings.push(`В тексте или эпиграфе есть [${number}], но сноска №${number} не создана.`);
            }
            for (const number of definedFootnotes) {
                if (!referencedFootnotes.has(number)) warnings.push(`Сноска №${number} не используется в тексте или эпиграфе.`);
            }

            const selectedAuthor = this.store.getAuthorById(authorId);
            const year = yearRaw ? parseInt(yearRaw, 10) : null;
            if (year && selectedAuthor) {
                const birthYear = Number(selectedAuthor.birthYear) || null;
                const deathYear = Number(selectedAuthor.deathYear) || null;
                if (birthYear && year < birthYear) warnings.push(`Год написания (${year}) раньше года рождения автора (${birthYear}).`);
                if (deathYear && year > deathYear) warnings.push(`Год написания (${year}) позже года смерти автора (${deathYear}).`);
            }

            if (warnings.length && !await this.showPostValidationWarnings(warnings)) {
                return;
            }

            const postData = {
                id: $('#postId').val() || null,
                title,
                year,
                epigraph,
                note: $('#postNote').val().trim(),
                footnotes,
                links,
                content: isHtml ? '' : contentText,
                contentHtml: isHtml ? contentHtml : ''
            };

            let {id: postId, isModified} = this.store.savePost(authorId, postData);
            let authorChanged = false;
            const originalPostId = $('#postId').val();

            if (originalPostId) {
                for (const author of this.store.data.authors) {
                    if (author.id !== authorId && author.posts) {
                        const idx = author.posts.findIndex(p => p.id === originalPostId);
                        if (idx !== -1) {
                            author.posts.splice(idx, 1);
                            authorChanged = true;
                            break;
                        }
                    }
                }
            }

            this.ui.closePostModal();
            if (isModified || authorChanged) {
                this.store.save();
                this.store.selectedPostId = postId;
                this.store.selectedAuthorId = authorId;
                this.refresh();
            }
        });

        $('#deletePostBtn').on('click', () => {
            const postId = $('#postId').val();
            const authorId = $('#postAuthorId').val();
            if (!postId || !authorId) return;
            if (confirm('Удалить это произведение?')) {
                this.store.deletePost(authorId, postId);
                this.ui.closePostModal();
                this.refresh();
            }
        });

        // Случайное произведение
        $('#randBtn').on('click', () => {
            const previousAuthorId = this.store.selectedAuthorId;
            const hadSearch = Boolean($('#searchInput').val());
            this.resetSearchQuery();
            const allPosts = this.store.data.authors.flatMap(a =>
                (a.posts || []).map(p => ({post: p, authorId: a.id}))
            );
            if (!allPosts.length) {
                alert('Нет ни одного произведения!');
                return;
            }
            const {post, authorId} = allPosts[Math.floor(Math.random() * allPosts.length)];
            this.store.selectedAuthorId = authorId;
            this.store.selectedPostId = post.id;
            this.store.markAsViewed(authorId);
            this.updatePoemSelection(previousAuthorId,
                hadSearch || this.store.authorSortMode === SORT_AUTHORS.RECENT);
            window.scrollTo({top: 0, behavior: 'smooth'});
        });

        $('#oneLineQuizBtn').on('click', () => this.showOneLineQuiz());
        $('#oneLineQuizNextBtn').on('click', () => this.showOneLineQuiz());
        $('#oneLineQuizRevealBtn').on('click', () => this.revealOneLineQuiz());
        const toggleOneLineQuizTarget = (target) => {
            $(target).toggleClass('is-revealed');
            this.syncOneLineQuizRevealState();
        };
        $('#oneLineQuizModal').on('click', '.one-line-quiz-line, .one-line-quiz-author, .one-line-quiz-title', (e) => {
            toggleOneLineQuizTarget(e.currentTarget);
        });
        $('#oneLineQuizModal').on('keydown', '.one-line-quiz-line, .one-line-quiz-author, .one-line-quiz-title', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            toggleOneLineQuizTarget(e.currentTarget);
        });
        $(document).on('change', '.one-line-quiz-level-input', (e) => {
            this.setQuizLevel(Number(e.currentTarget.value));
        });

        $('#oneLineQuizTagToggle').on('click', () => {
            const $menu = $('#oneLineQuizTagMenu');
            const willOpen = $menu.hasClass('d-none');
            $menu.toggleClass('d-none', !willOpen);
            $('#oneLineQuizTagToggle').attr('aria-expanded', String(willOpen));
        });
        $(document).on('change', '.one-line-quiz-tag-checkbox', () => {
            this.syncQuizTagFilterFromMenu();
        });
        $(document).on('click', (e) => {
            const $filter = $(e.target).closest('.one-line-quiz-tag-filter');
            if ($filter.length) return;
            $('#oneLineQuizTagMenu').addClass('d-none');
            $('#oneLineQuizTagToggle').attr('aria-expanded', 'false');
        });
        $('#oneLineQuizOpenPost').on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const $link = $(e.currentTarget);
            const authorId = $link.attr('data-author-id');
            const postId = $link.attr('data-post-id');
            if (!authorId || !postId) return;

            const previousAuthorId = this.store.selectedAuthorId;
            const hadSearch = Boolean($('#searchInput').val());
            this.resetSearchQuery();
            this.store.selectedAuthorId = authorId;
            this.store.selectedPostId = postId;
            this.store.markAsViewed(authorId);
            this.updatePoemSelection(previousAuthorId,
                hadSearch || this.store.authorSortMode === SORT_AUTHORS.RECENT);
            window.scrollTo({top: 0, behavior: 'smooth'});
        });

        const $quizModal = $('#oneLineQuizModal');
        const $quizDialog = $quizModal.find('.modal-dialog');
        let dragOrigin = null;
        let dragOffsetX = 0;
        let dragOffsetY = 0;

        $quizModal.on('pointerdown', '.one-line-quiz-drag-handle', (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            dragOrigin = {x: e.clientX - dragOffsetX, y: e.clientY - dragOffsetY};
            $quizDialog.addClass('is-dragging');
        });
        $(document).on('pointermove.oneLineQuizDrag', (e) => {
            if (!dragOrigin) return;
            dragOffsetX = e.clientX - dragOrigin.x;
            dragOffsetY = e.clientY - dragOrigin.y;
            $quizDialog.css('transform', `translate(${dragOffsetX}px, ${dragOffsetY}px)`);
        });
        $(document).on('pointerup.oneLineQuizDrag pointercancel.oneLineQuizDrag', () => {
            dragOrigin = null;
            $quizDialog.removeClass('is-dragging');
        });
        $quizModal.on('hidden.bs.modal', () => {
            dragOffsetX = 0;
            dragOffsetY = 0;
            $quizDialog.css('transform', '').removeClass('is-dragging');
            $('#oneLineQuizTagMenu').addClass('d-none');
            $('#oneLineQuizTagToggle').attr('aria-expanded', 'false');
        });
    }

    /**
     * События данных: экспорт JSON, экспорт EPUB, импорт JSON.
     */
    bindDataEvents() {
        // Вложенное меню тем требует autoClose="outside" у кнопки-бутерброда,
        // поэтому закрываем меню сами при выборе обычного пункта.
        $('#mainMenu').on('click', '.dropdown-item:not([data-bs-toggle="dropdown"])', () => {
            bootstrap.Dropdown.getOrCreateInstance(document.getElementById('mainMenuToggle')).hide();
        });
        $(window).on('blur', () => {
            bootstrap.Dropdown.getInstance(document.getElementById('themeToggleBtn'))?.hide();
            bootstrap.Dropdown.getInstance(document.getElementById('mainMenuToggle'))?.hide();
        });

        $('#exportBtn').on('click', () => {
            this.openLibraryTransferOptions('export');
        });

        $('#exportEpubBtn').on('click', () => this.openEpubAuthorsModal());

        $('#importBtn').on('click', () => $('#importFileInput').click());

        this.libraryTransferModal = new bootstrap.Modal(document.getElementById('libraryTransferModal'));
        $('#libraryTransferModal').on('hidden.bs.modal', () => {
            this.pendingLibraryImport = null;
            this.libraryTransferMode = null;
        });
        $('#confirmLibraryTransferBtn').on('click', () => {
            const options = {
                includeTags: $('#transferTagsCheckbox').is(':checked'),
                includeBookmarks: $('#transferBookmarksCheckbox').is(':checked')
            };

            try {
                if (this.libraryTransferMode === 'export') {
                    this.store.exportJson(options);
                    this.store.markAsExported();
                } else if (this.libraryTransferMode === 'import' && this.pendingLibraryImport) {
                    this.store.importJson(this.pendingLibraryImport, options);
                    this.refresh();
                }
            } catch {
                alert(this.libraryTransferMode === 'import' ? 'Ошибка загрузки файла JSON' : 'Не удалось сохранить файл JSON');
                return;
            }

            this.libraryTransferModal.hide();
        });

        // Очистка хранилища с предупреждением
        $('#clearStorageBtn').on('click', () => {
            const authors = this.store.data.authors.length;
            const posts = this.store.data.authors.reduce((s, a) => s + (a.posts?.length || 0), 0);

            if (authors === 0) {
                alert('Хранилище уже пусто.');
                return;
            }

            const msg = 'Удалить всех авторов и произведения из хранилища?\n\n'
                + `Будёт удалено: авторов — ${authors}, произведений — ${posts}.\n`
                + 'Действие нельзя отменить. Рекомендуем сначала сохранить копию («Сохранить...»).';

            if (!confirm(msg)) return;

            this.store.clearAll();
            this.refresh();
        });

        // Загрузка демонстрационного файла из подсказки пустого хранилища.
        // Кнопка перерисовывается при каждом refresh, поэтому делегируем на document.
        $(document).on('click', '#loadExampleBtn', async (e) => {
            e.preventDefault();
            try {
                const res = await fetch('example.json');
                if (!res.ok) throw new Error('not found');
                this.openLibraryTransferOptions('import', await res.json());
            } catch {
                alert('Не удалось загрузить example.json.\n\n'
                    + 'Откройте приложение через локальный сервер (npx serve .) '
                    + 'или загрузите файл вручную через «Данные → Загрузить...».');
            }
        });

        $('#importFileInput').on('change', (e) => {
            const file = e.target.files[0];
            if (!file) return;
            e.target.value = '';
            const reader = new FileReader();
            reader.onload = (evt) => {
                try {
                    this.openLibraryTransferOptions('import', JSON.parse(evt.target.result));
                } catch {
                    alert('Ошибка чтения файла JSON');
                }
            };
            reader.readAsText(file);
        });
    }

    /** Открывает выбор полей библиотеки для сохранения или загрузки. */
    openLibraryTransferOptions(mode, importData = null) {
        if (mode === 'import' && !Array.isArray(importData) && !Array.isArray(importData?.authors)) {
            throw new Error('JSON не содержит список авторов библиотеки');
        }
        this.libraryTransferMode = mode;
        this.pendingLibraryImport = mode === 'import' ? importData : null;
        const isExport = mode === 'export';

        $('#libraryTransferModalLabel').text(isExport ? 'Сохранение библиотеки' : 'Загрузка библиотеки');
        $('#libraryTransferHelp').text(isExport
            ? 'Выберите, включать ли теги и закладки в файл библиотеки.'
            : 'Выберите, загружать ли теги и закладки из файла.');
        $('#transferTagsLabel').text(isExport ? 'Включить теги в файл' : 'Загрузить теги из файла');
        $('#transferBookmarksLabel').text(isExport ? 'Включить закладки в файл' : 'Загрузить закладки из файла');
        $('#confirmLibraryTransferBtn').text(isExport ? 'Сохранить файл' : 'Загрузить библиотеку');
        $('#transferTagsCheckbox, #transferBookmarksCheckbox').prop('checked', true);
        this.libraryTransferModal.show();
    }

    /* ==========================================================================
       6.1 Модальное окно выбора авторов для EPUB
       ========================================================================== */

    /**
     * Открывает модальное окно выбора авторов для экспорта в EPUB.
     * Загружает сохранённый выбор из localStorage.
     */
    openEpubAuthorsModal() {
        const allAuthors = this.store.data.authors || [];

        // Загружаем сохранённый выбор
        let savedSelection = null;
        try {
            const raw = localStorage.getItem(STORAGE_KEYS.EPUB_AUTHORS);
            if (raw) savedSelection = JSON.parse(raw);
        } catch { /* повреждённое значение — считаем, что выбора не было */ }

        // Если сохранённый выбор есть и это массив — используем его, иначе все авторы
        const selectedIds = (Array.isArray(savedSelection) && savedSelection.length > 0)
            ? new Set(savedSelection)
            : new Set(allAuthors.map(a => a.id));

        // Название и подзаголовок из прошлого экспорта
        $('#epubBookTitle').val(localStorage.getItem(STORAGE_KEYS.EPUB_TITLE) || EPUB_DEFAULT_TITLE);
        $('#epubBookSubtitle').val(localStorage.getItem(STORAGE_KEYS.EPUB_SUBTITLE) || EPUB_DEFAULT_SUBTITLE);

        // Формируем список авторов с чекбоксами
        const listEl = $('#epubAuthorsList');
        listEl.empty();

        allAuthors.forEach(author => {
            const fullName = `${author.lastName} ${author.firstName} ${author.surName || ''}`.trim();
            const postsCount = (author.posts || []).length;
            const isChecked = selectedIds.has(author.id) ? 'checked' : '';

            const item = $(`
                <div class="form-check epub-author-item">
                    <input class="form-check-input epub-author-checkbox" type="checkbox"
                           id="epub_author_${author.id}" value="${author.id}" ${isChecked}>
                    <label class="form-check-label d-flex justify-content-between align-items-center w-100"
                           for="epub_author_${author.id}">
                        <span>${escapeHtml(fullName)}</span>
                        <span class="badge bg-secondary">${postsCount}</span>
                    </label>
                </div>
            `);
            listEl.append(item);
        });

        const updateEpubSummary = () => {
            const selectedAuthors = $('.epub-author-checkbox:checked');
            let selectedPostsCount = 0;
            selectedAuthors.each((_, checkbox) => {
                const author = allAuthors.find(item => item.id === $(checkbox).val());
                selectedPostsCount += author?.posts?.length || 0;
            });
            $('#epubSelectionSummary').text(`В EPUB попадут: авторов — ${selectedAuthors.length}, произведений — ${selectedPostsCount}`);
        };
        listEl.off('change.epubSummary').on('change.epubSummary', '.epub-author-checkbox', updateEpubSummary);
        updateEpubSummary();

        // Обработчик «Выбрать всех»
        $('#epubSelectAllBtn').off('click').on('click', () => {
            $('.epub-author-checkbox').prop('checked', true);
            updateEpubSummary();
        });

        // Обработчик «Снять всех»
        $('#epubDeselectAllBtn').off('click').on('click', () => {
            $('.epub-author-checkbox').prop('checked', false);
            updateEpubSummary();
        });

        // Обработчик «Скачать»
        $('#epubDownloadBtn').off('click').on('click', () => {
            // Собираем выбранных авторов
            const checkedIds = [];
            $('.epub-author-checkbox:checked').each(function () {
                checkedIds.push($(this).val());
            });

            if (checkedIds.length === 0) {
                alert('Выберите хотя бы одного автора для экспорта.');
                return;
            }

            // Название и подзаголовок — поля модалки, а не prompt(): два
            // системных диалога подряд выглядят как ошибка, да и отмену
            // второго не отличить от отмены первого.
            const title = $('#epubBookTitle').val().trim() || EPUB_DEFAULT_TITLE;
            const subtitle = $('#epubBookSubtitle').val().trim() || EPUB_DEFAULT_SUBTITLE;

            localStorage.setItem(STORAGE_KEYS.EPUB_TITLE, title);
            localStorage.setItem(STORAGE_KEYS.EPUB_SUBTITLE, subtitle);
            localStorage.setItem(STORAGE_KEYS.EPUB_AUTHORS, JSON.stringify(checkedIds));

            const modal = bootstrap.Modal.getInstance(document.getElementById('epubAuthorsModal'));
            if (modal) modal.hide();

            this.store.exportToEpub(checkedIds);
        });

        // Показываем модалку
        const modalEl = document.getElementById('epubAuthorsModal');
        const modal = new bootstrap.Modal(modalEl);
        modal.show();
    }


    /* ==========================================================================
       7. Статические данные / Static Data
       ========================================================================== */

    /**
     * Список случайных заголовков приложения.
     * Используется только в applyRandomPoeticTitle().
     */
    static poeticTitles = [
        'Фонд хранения авторских мучений', 'Гении на хранении', 'Рифмы и последствия',
        'Шедевры местного значения', 'Архив возвышенного', 'Склад рифм',
        'Полка прекрасного', 'Полка великих и не очень', 'Полка душевного барахла',
        'Полка подозрительной поэзии', 'Полка поэтических происшествий',
        'Цех по переработке чувств', 'Кладбище хороших рифм', 'Государственный фонд страданий',
        'Гениальность на хранении', 'Рифмованные страдания', 'Стихи, которые мы заслужили',
        'Глубокие мысли мелким шрифтом', 'Зачем-то написанное', 'Не трогать, это искусство',
        'Пушкин, выйди', 'Опять эти стихи', 'Стихи. Много.', 'Контролируемая поэзия',
        'Поэты и их последствия', 'Последнее прибежище рифмы', 'Место массового вдохновения',
        'Здесь опять Пушкин', 'Пушкин бы одобрил', 'Пушкин не одобрил',
        'Великие творения неизвестно кого', 'Музей великих заблуждений', 'Парад метафор',
        'Цитаты, которых никто не просил', 'Миллион рифм — и все зря',
        'Высокое искусство низкого давления', 'Слова закончились, остались стихи',
        'Рифмопровод', 'Рифмохранилище', 'Метафорный склад', 'Склад эмоционального лома',
        'Литературный холодильник', 'Поэтический пылесос', 'Пункт приёма метафор',
        'Поэзия времён хранения', 'Утилизация прозы', 'Реактор возвышенных состояний',
        'Инкубатор бессмертия', 'Поэтическая полка', 'Кладовка поэзии', 'Заповедник рифм',
        'Резервуар прекрасного', 'Хранилище вдохновения', 'Склад душевных терзаний',
        'Шкафчик возвышенного', 'Уголок страдающих авторов', 'Комната поэтических мучений',
        'Накопитель стихов', 'Депо прекрасного', 'Страдания на рифме', 'Рифмоприёмник',
        'Поэтический склад № 1', 'Гараж для гениев', 'Музей несбывшихся метафор',
        'Министерство рифм', 'Комбинат по производству прекрасного',
        'Отдел по производству стихов', 'Управление по делам рифм',
        'Департамент возвышенных мыслей', 'Министерство поэтических дел',
        'Реестр рифмованных граждан', 'Архив особо ценных метафор',
        'Отдел учёта вдохновения', 'Картотека душевных переживаний',
        'Единый реестр стихотворений', 'Комиссия по особо важным рифмам',
        'Государственное хранилище рифм', 'Бюро по учёту прекрасного',
        'Главное управление метафор', 'Центральный архив поэзии',
        'Департамент стихотворных происшествий', 'Отдел рифмованного имущества',
        'Комитет по возвышенным вопросам', 'Управление по борьбе с белым стихом',
        'Инвентаризация вдохновения', 'Картотека великих мыслей',
        'Хранилище литературных ценностей', 'Фонд особо выдающихся рифм',
        'Научно-исследовательский склад поэзии', 'Центр хранения душевных состояний',
        'Кладбище невинных глаголов', 'Мусороперерабатывающий завод чувств',
        'Архив напрасно потраченных чернил', 'Заповедник непризнанных гениев',
        'Кунсткамера душевных порывов', 'Приют несъедобных рифм',
        'Департамент упущенного смысла', 'Завод по розливу экзистенциальной тоски',
        'Институт недосказанной ерунды', 'Склад просроченных метафор',
        'Центр утилизации рифмы «кровь-любовь»', 'Сборник рифмованных извинений',
        'Выставка достижений графомании', 'Палата № 6 имени Есенина',
        'Поэзия средней паршивости', 'Бюро бессмысленных откровений',
        'Комитет по завышенной самооценке', 'Супермаркет сопливых метафор',
        'Цех по сборке душевной драмы', 'Музей пыльной драмы',
        'Жертвы школьной программы', 'Обитель сомнительных талантов',
        'Бюро выдачи липового вдохновения', 'Лаборатория потешных страданий',
        'Реестр напрасных надежд', 'Отдел списания шедевров',
        'Заповедник глагольных рифм', 'Фонд спасения тонущего смысла',
        'Спецхранилище сомнительной лирики', 'Фабрика картонных слёз',
        'Стихи. Опять.', 'Текст в столбик', 'Ну, рифмы', 'Строчки с переносом',
        'Опять про любовь, наверное', 'Буквы по центру', 'Поэзия. В ассортименте.',
        'Снова эти ваши рифмы', 'Графомания. Свежее.', 'Рифмы. Оптом.',
        'Стихотворения (к сожалению)', 'Лирика. Зачем-то.', 'Стихи. Снова.',
        'Очередной шедевр. Честно.', 'Кто-то это написал', 'Рифма есть. Смысла нет.',
        'Так получилось', 'Слова. Много слов.', 'Поэзия. Пачка.',
        'Пачка рифмованной бумаги', 'Зачем-то стихи', 'Опять наболело',
        'Написалось и лежит', 'Рифмованные строчки. Разные.', 'Кусок лирики',
        'Просто рифмы', 'Стихи. Разборчиво.', 'Ещё немного бреда',
        'Набор слов с рифмой', 'Шедевры (нет)'
    ];

    /**
     * Список случайных подзаголовков приложения.
     * Используется только в applyRandomPoeticTitle().
     */
    static poeticSubtitles = [
        'Центр контроля за ямбом', 'Архив особо ценных метафор', 'Отдел учёта вдохновения',
        'Министерство поэтических дел', 'Картотека душевных переживаний',
        'Рифмы на ответственном хранении', 'Комиссия по особо важным рифмам',
        'Реестр рифмованных граждан', 'Отдел по производству стихов',
        'Не трогать, это искусство', 'Здесь рождается бессмертие',
        'Бессмертие временно недоступно', 'Место массового вдохновения',
        'Последнее прибежище метафор', 'Центр по борьбе с ямбом',
        'Слова закончились, остались стихи', 'Ответственность за прочитанное не предусмотрена',
        'Территория возвышенных переживаний', 'Место, где рифмуют', 'Контроль качества метафор',
        'Учёт душевных терзаний', 'Пункт приёма рифм', 'Рифмы принимаются круглосуточно',
        'Выдача вдохновения по талонам', 'Отдел особо возвышенных случаев',
        'Хранилище эмоционального имущества', 'Глубина мысли не гарантируется',
        'Содержание может вызывать вдохновение', 'Все совпадения с поэзией случайны',
        'Возможны следы высокого искусства', 'Не является медицинской помощью',
        'Принимать по одному стихотворению', 'Перед употреблением ознакомиться с рифмой',
        'Не смешивать с прозой', 'Хранить вдали от критиков', 'Беречь от литературоведов',
        'Не подвергать редактуре', 'Исправлению не подлежит', 'Автор за последствия не отвечает',
        'Смысл может отсутствовать', 'Метафоры могут быть неожиданными',
        'Рифма обнаружена', 'Ямб под наблюдением', 'Хорей временно недоступен',
        'Размер установлен условно', 'Страдание соответствует норме', 'Уровень пафоса повышен',
        'Пафос под контролем', 'Возвышенность в пределах нормы', 'Эмоциональный фон нестабилен',
        'Здесь опять эти стихи', 'Пушкин бы одобрил', 'Пушкин не одобрил', 'Пушкин, выйди',
        'Гений временно занят', 'Гениальность подтверждается документально',
        'Шедевр находится на хранении', 'Местное значение подтверждено',
        'Склад работает без выходных', 'Вход свободный, выход через рифму',
        'Рифмованное имущество учтено', 'Метафоры пересчитаны', 'Все стихи пронумерованы',
        'Вдохновение инвентаризировано', 'Душевные муки зарегистрированы',
        'Авторские страдания поставлены на учёт', 'Литературный лом принят',
        'Проза временно не принимается', 'Белый стих находится под наблюдением',
        'Свободная рифма разрешена', 'Стихотворные работы ведутся',
        'Производство прекрасного не остановлено', 'Ведётся накопление бессмертия',
        'Глубокие мысли — мелким шрифтом', 'Неизвестно зачем, но красиво',
        'Смысл будет найден позднее', 'Продолжение следует', 'Всё уже было сказано',
        'Но мы попробуем ещё раз', 'Осторожно: высокое напряжение пафоса',
        'Перед прочтением отключите логику', 'Одобрено вашей бывшей',
        'Смысловая нагрузка не предусмотрена базовой комплектацией',
        'Протестировано на котах (коты в шоке)',
        'Ни один настоящий поэт при создании не пострадал',
        'Сделано на коленке в три часа ночи',
        'Осторожно, повышенная концентрация глагольных рифм',
        'Не рекомендуется лицам со здравым смыслом',
        'В случае душевного тонуса закрыть немедленно',
        'Гарантия литературной ценности аннулирована', 'Смысл утонул во втором куплете',
        'Пафос зашкаливает, пристегните ремни', 'Разработано без участия здравого смысла',
        'Основано на реальных соплях', 'Содержит повышенный уровень экзистенциального кринжа',
        'За последствия для вашего вкуса автор ответственности не несёт',
        'Все совпадения с поэзией — чистая случайность',
        'Не пытайтесь повторить это в трезвом уме',
        'Рекомендовано для поднятия самооценки других авторов',
        'Принимать строго по одной строчке, запивая водой',
        'Хранить в сухом месте, подальше от критиков',
        'Автор сам не понял, но получилось красиво', 'Литературоведам вход строго воспрещён',
        'Возможны побочные эффекты в виде нервного смешка',
        'Содержание соответствию реальности не подлежит',
        'Написано ради трёх лайков и одного комментария',
        'Бессмертие откладывается на неопределённый срок',
        'Вход по пропускам, выход по рифме',
        'Качество метафор гарантировано только автором'
    ];

    /**
     * Переключение полноэкранного режима чтения.
     *
     * Сайдбар не скрывается через .hide(), потому что карточки авторов
     * перерисовываются на каждом refresh() и скрытие слетело бы. Вместо
     * этого вешается класс на <body>, а ширину сайдбара описано в CSS
     * (см. .fullscreen-mode).
     *
     * Состояние намеренно НЕ сохраняется в localStorage: режим включается
     * двойным кликом по разделителю как действие на текущий сеанс, и после
     * перезагрузки схлопнутый сайдбар был бы неожиданностью.
     *
     * @param {boolean} state - true = войти в полноэкранный режим, false = выйти
     */
    toggleFullscreen(state) {
        $('body').toggleClass('fullscreen-mode', Boolean(state));
    }

    /**
     * Полноэкранный режим включается двойным кликом по разделителю
     * и выключается кликом по самой свёрнутой полосе.
     */
    initFullscreen() {
        $('.sidebar-resizer').on('dblclick', (e) => {
            // Не срабатывает в начале перетаскивания: двойной клик там —
            // это не намерение свернуть, а случайность.
            if (e.detail > 2) return;

            e.preventDefault();
            this.toggleFullscreen(!$('body').hasClass('fullscreen-mode'));
        });

        // Свёрнутый сайдбар — узкая полоса, клик по ней возвращает список.
        // stopPropagation обязателен: в обычном режиме по этому же элементу
        // выбирается автор, и без остановки клик ушёл бы дальше по цепочке.
        $('.authors-sidebar').on('click', (e) => {
            if (!$('body').hasClass('fullscreen-mode')) return;

            e.preventDefault();
            e.stopPropagation();
            this.toggleFullscreen(false);
        });
    }
}


/* ==========================================================================
   Старт приложения
   ========================================================================== */

$(document).ready(() => {
    window.app = new PoemApp();
    window.app.init();

});






