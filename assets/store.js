/**
 * ==========================================================================
 * assets/store.js
 * Хранилище данных приложения (PoemStore).
 *
 * Также содержит модульные хелперы поиска isAuthorMatch / isPostMatch,
 * т.к. они являются функциями фильтрации данных модели и используются
 * как внутри PoemStore.getAuthors(), так и в PoemUI при рендере.
 * ==========================================================================
 */

/** Зарезервированное значение фильтра для произведений без тегов. */
const POST_TAG_FILTER_WITHOUT_TAGS = '__without_tags__';

/* ==========================================================================
   Хелперы поиска по данным модели
   (используются PoemStore.getAuthors, PoemUI.renderAuthorsList,
    PoemUI.renderAuthorSearchDropdown, PoemApp.refresh)
   ========================================================================== */

/**
 * Проверяет, соответствует ли ФИО автора поисковому запросу.
 * @param {Object} author - Объект автора.
 * @param {string} q - Поисковый запрос (нижний регистр).
 * @returns {boolean}
 */
function isAuthorMatch(author, q) {
    const fullName = `${author.lastName} ${author.firstName} ${author.surName || ''}`.toLowerCase();
    return fullName.includes(q);
}

/**
 * Проверяет, соответствуют ли поля произведения поисковому запросу.
 * @param {Object} post - Объект произведения.
 * @param {string} q - Поисковый запрос (нижний регистр).
 * @returns {boolean}
 */
function isPostMatch(post, q) {
    const title       = (post.title       || '').toLowerCase();
    const content     = (post.content     || '').toLowerCase();
    const contentHtml = (post.contentHtml || '').toLowerCase();
    const epigraph    = (post.epigraph    || '').toLowerCase();
    const note        = (post.note        || '').toLowerCase();
    return title.includes(q) || content.includes(q) || contentHtml.includes(q) || epigraph.includes(q) || note.includes(q);
}


/* ==========================================================================
   Класс PoemStore
   ========================================================================== */

class PoemStore {

    /* ==========================================================================
       1. Конструктор и Инициализация / Constructor & Init
       ========================================================================== */

    constructor() {
        this.data = { authors: [] };
        this.selectedAuthorId = null;
        this.selectedPostId = null;
        this.authorSortMode = SORT_AUTHORS.NONE;  // см. SORT_AUTHORS в storage-keys.js
        this.lastViewed = {};           // { authorId: timestamp }
        this.postBookmarks = {};        // { postId: true }
        this.selectedPostTag = '';
        this.fileStorageMode = false;
        this.fileStorageError = false;
        this.fileStorageErrorNotified = false;
        this.localCacheError = false;
        this.fileSyncMarkerError = false;
        this.fileStoragePending = 0;
        this.fileStorageQueue = Promise.resolve();
        this.fileSavePulseTimer = null;
    }

    /** Инициализирует хранилище из файла проекта или localStorage. */
    async init() {
        this.authorSortMode = localStorage.getItem(STORAGE_KEYS.AUTHOR_SORT) || SORT_AUTHORS.NONE;
        this.selectedPostTag = localStorage.getItem(STORAGE_KEYS.POST_TAG_FILTER) || '';

        try {
            const v = JSON.parse(localStorage.getItem(STORAGE_KEYS.LAST_VIEWED));
            this.lastViewed = (v && typeof v === 'object') ? v : {};
        } catch { this.lastViewed = {}; }

        try {
            const v = JSON.parse(localStorage.getItem(STORAGE_KEYS.POST_BOOKMARKS));
            this.postBookmarks = (v && typeof v === 'object') ? v : {};
        } catch { this.postBookmarks = {}; }
        const legacyBookmarksRaw = localStorage.getItem(STORAGE_KEYS.POST_BOOKMARKS);

        const localData = this.readLocalLibrary();
        this.fileStorageMode = await this.detectProjectFileStorage();

        if (this.fileStorageMode) {
            try {
                const response = await fetch('/api/library', { cache: 'no-store' });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const remote = await response.json();
                try {
                    localStorage.setItem(STORAGE_KEYS.FILE_SYNC_LINKED, '1');
                    this.fileSyncMarkerError = false;
                } catch (error) {
                    this.fileSyncMarkerError = true;
                    console.warn('Не удалось сохранить отметку связи с файлом проекта:', error);
                }
                const hasPendingLocalChanges = localStorage.getItem(STORAGE_KEYS.FILE_SYNC_PENDING) === '1';

                if (hasPendingLocalChanges && localData) {
                    // Восстанавливаем изменения, которые не успели сохраниться в предыдущем сеансе.
                    this.data = localData;
                    this.cacheLibrary();
                    await this.queueFileSave(JSON.stringify(this.data));
                } else if (remote.source === 'project-file') {
                    this.data = this.normalizeLibrary(remote.data) || { authors: [] };
                    this.cacheLibrary();
                    localStorage.removeItem(STORAGE_KEYS.FILE_SYNC_PENDING);
                } else if (localData) {
                    // Первое подключение: переносим библиотеку текущего браузера в файл проекта.
                    this.data = localData;
                    this.cacheLibrary();
                    await this.queueFileSave(JSON.stringify(this.data));
                } else {
                    this.data = this.normalizeLibrary(remote.data) || { authors: [] };
                    this.cacheLibrary();
                    await this.queueFileSave(JSON.stringify(this.data));
                }
            } catch (e) {
                console.error('Ошибка подключения к файлу проекта:', e);
                this.fileStorageMode = false;
                this.fileStorageError = true;
                this.data = localData || { authors: [] };
                if (!localData) await this.loadDefaultJson({ persist: false });
            }
        } else if (localData) {
            this.data = localData;
        } else {
            await this.loadDefaultJson();
        }

        // Переносим прежние закладки из отдельной настройки в данные библиотеки.
        for (const author of this.data.authors || []) {
            for (const post of author.posts || []) {
                if (typeof post.bookmarked === 'boolean') {
                    if (post.bookmarked) this.postBookmarks[post.id] = true;
                    else delete this.postBookmarks[post.id];
                } else if (this.postBookmarks[post.id]) {
                    post.bookmarked = true;
                }
            }
        }
        if (legacyBookmarksRaw !== null) {
            this.cacheLibrary();
            localStorage.removeItem(STORAGE_KEYS.POST_BOOKMARKS);
            if (this.fileStorageMode) {
                await this.queueFileSave(JSON.stringify(this.data));
            }
        }
        this.updateStorageStatus();
    }

    /** Возвращает нормализованный объект библиотеки или null. */
    normalizeLibrary(value) {
        const candidate = Array.isArray(value)
            ? { authors: value }
            : (value?.data && !Array.isArray(value.authors) ? value.data : value);
        if (!candidate || !Array.isArray(candidate.authors)) return null;
        for (const author of candidate.authors) {
            for (const post of author.posts || []) this.migratePostFootnotes(post);
        }
        return {
            ...(candidate.meta && typeof candidate.meta === 'object' ? { meta: candidate.meta } : {}),
            authors: candidate.authors
        };
    }

    /** Переносит нумерованные строки старой заметки в отдельные сноски. */
    migratePostFootnotes(post) {
        if (!post || typeof post.note !== 'string' || post.footnotes) return false;
        const footnotes = {};
        const remaining = [];
        for (const line of post.note.split(/\r?\n/)) {
            // Четырёхзначные диапазоны лет (например, 1592 - 1599) остаются заметками.
            const match = line.match(/^\s*(\d{1,3})\s*(?:[.．:—–-]\s*|\s+)(\S.*)$/);
            const dateLike = match && /^(?:(?:январ|феврал|март|апрел|ма[яй]|июн|июл|август|сентябр|октябр|ноябр|декабр|січн|лют|берез|квіт|трав|черв|лип|серп|верес|жовт|листопад|грудн)\w*|\d{1,2}\.\d{1,2})/i.test(match[2].trim());
            if (match && !dateLike) footnotes[match[1]] = match[2].trim();
            else remaining.push(line);
        }
        if (!Object.keys(footnotes).length) return false;
        post.footnotes = footnotes;
        post.note = remaining.join('\n').trim();
        return true;
    }

    /** Читает библиотеку из прежнего браузерного хранилища. */
    readLocalLibrary() {
        const local = localStorage.getItem(STORAGE_KEYS.DATA);
        if (!local) return null;
        try {
            return this.normalizeLibrary(JSON.parse(local));
        } catch (e) {
            console.error('Ошибка чтения localStorage:', e);
            return null;
        }
    }

    /** Проверяет, запущено ли приложение через локальный Node-сервер. */
    async detectProjectFileStorage() {
        try {
            const response = await fetch('/api/status', { cache: 'no-store' });
            if (!response.ok) return false;
            const status = await response.json();
            return status.storage === 'project-json';
        } catch {
            return false;
        }
    }

    /** Обновляет резервную копию библиотеки в localStorage. */
    cacheLibrary() {
        try {
            localStorage.setItem(STORAGE_KEYS.DATA, JSON.stringify({ data: this.data }));
            this.localCacheError = false;
            return true;
        } catch (error) {
            if (!this.fileStorageMode) throw error;
            this.localCacheError = true;
            console.warn('Не удалось обновить резервную копию в localStorage:', error);
            this.updateStorageStatus();
            return false;
        }
    }

    /** Помечает браузерный кэш как ожидающий переноса в файл проекта. */
    setFileSyncPending() {
        try {
            localStorage.setItem(STORAGE_KEYS.FILE_SYNC_PENDING, '1');
            this.fileSyncMarkerError = false;
            return true;
        } catch (error) {
            this.fileSyncMarkerError = true;
            console.warn('Не удалось пометить библиотеку для переноса в файл проекта:', error);
            this.updateStorageStatus();
            return false;
        }
    }

    /** Отправляет снимок библиотеки в локальный Node-сервер. */
    queueFileSave(snapshot) {
        this.setFileSyncPending();
        this.fileStoragePending += 1;
        this.updateStorageStatus();
        this.triggerFileSavePulse();

        const save = this.fileStorageQueue.catch(() => {}).then(async () => {
            const response = await fetch('/api/library', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ data: JSON.parse(snapshot) })
            });
            if (!response.ok) {
                const result = await response.json().catch(() => ({}));
                throw new Error(result.error || `HTTP ${response.status}`);
            }
            this.fileStorageError = false;
            this.fileStorageErrorNotified = false;
            this.fileSyncMarkerError = false;
            return true;
        }).catch(error => {
            console.error('Не удалось сохранить JSON-файл проекта:', error);
            this.fileStorageError = true;
            if (!this.fileStorageErrorNotified) {
                this.fileStorageErrorNotified = true;
                alert('Не удалось сохранить библиотеку в файл проекта. Данные в текущей вкладке не пропали. Проверьте локальный сервер и скачайте дополнительную копию через «Данные → Сохранить…».');
            }
            return false;
        }).finally(() => {
            this.fileStoragePending -= 1;
            if (this.fileStoragePending === 0 && !this.fileStorageError) {
                localStorage.removeItem(STORAGE_KEYS.FILE_SYNC_PENDING);
            }
            this.updateStorageStatus();
            this.updateExportWarningStatus();
        });

        this.fileStorageQueue = save;
        return save;
    }

    /** Коротко анимирует метку один раз при начале записи в файл. */
    triggerFileSavePulse() {
        if (this.fileStorageError) {
            this.updateExportWarningStatus();
            return;
        }

        this.updateExportWarningStatus();

        const $icon = $('#fileSavingIndicator');
        if ($icon.length) {
            $icon.removeClass('d-none');
            $icon.removeClass('file-save-pulse');
            void $icon[0].offsetWidth;
            $icon.addClass('file-save-pulse');
        }

        clearTimeout(this.fileSavePulseTimer);
        this.fileSavePulseTimer = setTimeout(() => {
            this.fileSavePulseTimer = null;
            $icon.removeClass('file-save-pulse').addClass('d-none');
        }, 520);
    }

    /** Обновляет подсказку о текущем месте хранения. */
    updateStorageStatus() {
        const status = document.getElementById('libraryStorageStatus');
        if (!status) return;
        const setupHelp = document.getElementById('serverSetupHelpItem');
        if (setupHelp) setupHelp.classList.toggle('d-none', this.fileStorageMode);

        let message;
        let tone;

        if (this.fileStorageError) {
            message = this.fileStorageMode
                ? (this.localCacheError
                    ? 'Не удалось записать файл; скачайте копию из этой вкладки.'
                    : 'Ошибка записи файла; резервная копия осталась в браузере.')
                : 'Файл проекта недоступен; сейчас используется браузерное хранилище.';
            tone = 'danger';
        } else if (this.fileStoragePending > 0) {
            message = 'Сохранение библиотеки в файл проекта…';
            tone = 'warning';
        } else if (this.localCacheError || this.fileSyncMarkerError) {
            message = this.fileStorageMode
                ? 'Файл проекта доступен, но браузерная копия не обновилась.'
                : 'Изменения пока только в браузере; скачайте резервную копию.';
            tone = this.fileStorageMode ? 'warning' : 'danger';
        } else {
            const hasPendingLocalChanges = localStorage.getItem(STORAGE_KEYS.FILE_SYNC_PENDING) === '1';
            if (this.fileStorageMode) {
                message = 'Библиотека хранится в JSON-файле проекта.';
                tone = 'success';
            } else if (hasPendingLocalChanges) {
                message = 'Изменения пока в браузере; ожидают переноса в файл проекта.';
                tone = 'warning';
            } else {
                message = 'Библиотека хранится только в этом браузере.';
                tone = 'warning';
            }
        }

        status.textContent = message;
        status.classList.remove('storage-status-success', 'storage-status-warning', 'storage-status-danger');
        status.classList.add(`storage-status-${tone}`);
    }

    /**
     * Загружает файл библиотеки как начальные данные в запасном режиме.
     *
     * Пробует основной JSON-файл и затем необязательный data.json.
     * В запасном режиме статический сервер может отдать эти файлы только
     * для чтения; изменения всё равно сохраняются в localStorage.
     *
     * @returns {Promise<void>}
     */
    async loadDefaultJson({ persist = true } = {}) {
        for (const fileName of ['poetic_shelf_data.json', 'data.json']) {
            try {
                const response = await fetch(fileName, { cache: 'no-store' });
                if (!response.ok) continue;
                const library = this.normalizeLibrary(await response.json());
                if (!library) continue;

                this.data = library;
                if (fileName === 'poetic_shelf_data.json') {
                    localStorage.setItem(STORAGE_KEYS.FILE_SYNC_LINKED, '1');
                }
                if (persist) this.saveData();
                return;
            } catch {
                // Продолжаем со следующим допустимым источником.
            }
        }
        this.data = { authors: [] };
    }


    /* ==========================================================================
       2. Работа с хранилищем и Настройками / Storage & Settings
       ========================================================================== */

    /** Сохраняет библиотеку в резервное хранилище браузера и, при наличии, в файл проекта. */
    saveData() {
        const postsCount = (this.data.authors || []).reduce((sum, a) => sum + (a.posts?.length || 0), 0);

        if (!this.data.meta) {
            this.data.meta = {
                appName: 'Поэтическая Полка',
                version: '1.0',
                createdAt: new Date().toISOString()
            };
        }

        this.data.meta.modifiedAt = new Date().toISOString();
        this.data.meta.modifiedBy = 'user';
        this.data.meta.authorsCount = (this.data.authors || []).length;
        this.data.meta.postsCount = postsCount;

        this.cacheLibrary();
        if (this.fileStorageMode) {
            this.queueFileSave(JSON.stringify(this.data));
        } else if (localStorage.getItem(STORAGE_KEYS.FILE_SYNC_LINKED) === '1') {
            // Если пользователь переключился на запасной режим, не теряем эти изменения
            // при следующем запуске Node-сервера.
            this.setFileSyncPending();
            this.updateStorageStatus();
        }
        this.markAsChanged();
        this.updateExportWarningStatus();
    }

    /** Сохраняет данные + настройки. */
    save() {
        this.saveData();
        this.saveSettings();
    }

    /** Сохраняет пользовательские настройки и состояние просмотров. */
    saveSettings() {
        localStorage.setItem(STORAGE_KEYS.LAST_VIEWED,    JSON.stringify(this.lastViewed));
        localStorage.setItem(STORAGE_KEYS.AUTHOR_SORT,    this.authorSortMode);
        localStorage.setItem(STORAGE_KEYS.POST_TAG_FILTER, this.selectedPostTag);
    }

    /** Сохраняет ширину сайдбара. */
    saveSidebar(width) {
        localStorage.setItem(STORAGE_KEYS.SIDEBAR_WIDTH, width);
    }

    /** Загружает ширину сайдбара. */
    loadSidebar() {
        return parseInt(localStorage.getItem(STORAGE_KEYS.SIDEBAR_WIDTH), 10);
    }

    /** Помечает данные как изменённые. */
    markAsChanged() {
        localStorage.setItem(STORAGE_KEYS.UNSAVED_COUNT, this.getUnsavedChangesCount() + 1);
        localStorage.setItem(STORAGE_KEYS.LAST_CHANGE, Date.now());
        this.updateExportWarningStatus();
    }

    /** Помечает данные как экспортированные (сбрасывает счётчик). */
    markAsExported() {
        localStorage.setItem(STORAGE_KEYS.UNSAVED_COUNT, '0');
        localStorage.setItem(STORAGE_KEYS.LAST_EXPORT, Date.now());
        this.updateExportWarningStatus();
    }

    /** Возвращает true, если есть несохранённые изменения. */
    hasUnsavedChanges() {
        return this.getUnsavedChangesCount() > 0;
    }

    /** Возвращает количество несохранённых изменений. */
    getUnsavedChangesCount() {
        return parseInt(localStorage.getItem(STORAGE_KEYS.UNSAVED_COUNT) || '0', 10) || 0;
    }

    /** Показывает риск несохранения и напоминание о резервном экспорте. */
    updateExportWarningStatus() {
        const count = this.getUnsavedChangesCount();
        const $dataButton = $('#dataActionsDropdown');
        const $saveBadge = $('#unsavedChangesBadge');
        let $dataBadge = $dataButton.find('.unsaved-badge');

        if (count <= 0) {
            $dataBadge.remove();
            $saveBadge.addClass('d-none').removeAttr('title').text('');
            return;
        }

        let badgeTitle = `Изменений с последнего экспорта: ${count}.`;
        if (this.fileStorageMode && this.fileStorageError) {
            badgeTitle += ' Не удалось сохранить файл проекта; скачайте резервную копию.';
        } else if (!this.fileStorageMode) {
            badgeTitle += ' Библиотека хранится только в этом браузере.';
        } else {
            badgeTitle += ' Библиотека автоматически сохраняется в файл проекта.';
        }

        if (this.fileStorageMode) {
            $dataBadge.remove();
            $saveBadge.removeClass('d-none')
                .text(count > 99 ? '99+' : String(count))
                .attr('title', badgeTitle);
            return;
        }

        $saveBadge.addClass('d-none').removeAttr('title').text('');
        if (!$dataBadge.length) {
            $dataBadge = $('<span class="unsaved-badge badge rounded-pill bg-danger position-absolute top-0 start-100 translate-middle"></span>');
            $dataButton.append($dataBadge);
        }
        $dataBadge.text(count > 99 ? '99+' : String(count)).attr('title', badgeTitle);
    }


    /* ==========================================================================
       3. Закладки произведений / Post Bookmarks
       ========================================================================== */

    /**
     * Переключает закладку произведения.
     * @param {string} postId
     * @param {boolean} state
     */
    toggleBookmark(postId, state = true) {
        const post = (this.data.authors || []).flatMap(author => author.posts || []).find(item => item.id === postId);
        if (!post) return;
        if (state) {
            this.postBookmarks[postId] = true;
            post.bookmarked = true;
        } else {
            delete this.postBookmarks[postId];
            delete post.bookmarked;
        }
        this.save();
    }

    /** @param {string} postId @returns {boolean} */
    getPostBookmark(postId) {
        return Boolean(this.postBookmarks[postId]);
    }

    /**
     * Считает закладки автора по всем его произведениям.
     * @param {Object} author
     * @returns {number}
     */
    countAuthorBookmarks(author) {
        return (author.posts || []).filter(p => this.getPostBookmark(p.id)).length;
    }

    /** Возвращает число произведений с каждым тегом. */
    getPostTagCounts() {
        const counts = new Map();
        for (const author of this.data.authors || []) {
            for (const post of author.posts || []) {
                for (const tag of this.getPostTags(post)) counts.set(tag, (counts.get(tag) || 0) + 1);
            }
        }
        return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b, 'ru'));
    }

    /** Возвращает число произведений без тегов. */
    getUntaggedPostCount() {
        return (this.data.authors || []).reduce((count, author) =>
            count + (author.posts || []).filter(post => this.getPostTags(post).length === 0).length, 0);
    }

    /** Проверяет, соответствует ли произведение выбранному фильтру тегов. */
    matchesSelectedPostTag(post) {
        if (!this.selectedPostTag) return true;
        const tags = this.getPostTags(post);
        if (this.selectedPostTag === POST_TAG_FILTER_WITHOUT_TAGS) return tags.length === 0;
        const selectedTag = this.selectedPostTag.toLocaleLowerCase();
        return tags.some(tag => tag.toLocaleLowerCase() === selectedTag);
    }

    /** @param {Object} post @returns {string[]} */
    getPostTags(post) {
        return Array.isArray(post?.tags) ? post.tags.filter(tag => typeof tag === 'string' && tag.trim()) : [];
    }

    /** Добавляет или удаляет тег произведения и сохраняет библиотеку. */
    updatePostTag(postId, tag, add = true) {
        const post = (this.data.authors || []).flatMap(a => a.posts || []).find(p => p.id === postId);
        const cleanTag = String(tag || '').trim().replace(/^#+/, '').trim().slice(0, 40);
        if (!post || !cleanTag) return false;
        const tags = this.getPostTags(post);
        const existing = tags.find(value => value.toLocaleLowerCase() === cleanTag.toLocaleLowerCase());
        if (add && !existing) tags.push(cleanTag);
        else if (!add && existing) tags.splice(tags.indexOf(existing), 1);
        else return false;
        post.tags = tags;
        this.save();
        return true;
    }


    /* ==========================================================================
       4. Операции с Авторами / Author CRUD
       ========================================================================== */

    /**
     * Возвращает список авторов с фильтрацией и сортировкой.
     * @param {string} searchQuery
     * @returns {Array<Object>}
     */
    getAuthors(searchQuery = '') {
        let authors = searchQuery.trim()
            ? this.data.authors.filter(author => {
                const q = searchQuery.toLowerCase().trim();
                return isAuthorMatch(author, q) ||
                    (author.posts || []).some(post => isPostMatch(post, q));
            })
            : [...this.data.authors];

        if (this.selectedPostTag) {
            authors = authors.filter(author => (author.posts || []).some(post => {
                return this.matchesSelectedPostTag(post) && (!searchQuery.trim() || isPostMatch(post, searchQuery.toLowerCase().trim()) || isAuthorMatch(author, searchQuery.toLowerCase().trim()));
            }));
        }

        switch (this.authorSortMode) {
            case SORT_AUTHORS.BIRTHDAY:
                authors.sort((a, b) => {
                    if (!a.birthYear && !b.birthYear) return sortAZ(a, b);
                    return (a.birthYear || 9999) - (b.birthYear || 9999) || sortAZ(a, b);
                });
                break;
            case SORT_AUTHORS.POSTS_COUNT:
                authors.sort((a, b) => {
                    const la = a.posts?.length || 0;
                    const lb = b.posts?.length || 0;
                    return lb - la || sortAZ(a, b);
                });
                break;
            case SORT_AUTHORS.BOOKMARKS_COUNT:
                authors.sort((a, b) => {
                    const ba = this.countAuthorBookmarks(a);
                    const bb = this.countAuthorBookmarks(b);
                    return bb - ba || sortAZ(a, b);
                });
                break;
            case SORT_AUTHORS.ALPHABET:
                authors.sort(sortAZ);
                break;
            case SORT_AUTHORS.RECENT:
                authors.sort((a, b) => {
                    const ta = this.lastViewed[a.id] || 0;
                    const tb = this.lastViewed[b.id] || 0;
                    if (!ta && !tb) return sortAZ(a, b);
                    return tb - ta;
                });
                break;
        }

        return authors;
    }

    /** Помечает автора как просмотренного. */
    markAsViewed(authorId) {
        this.lastViewed[authorId] = Date.now();
        this.saveSettings();
    }

    /**
     * Возвращает автора по ID.
     * @param {string} id
     * @returns {Object|undefined}
     */
    getAuthorById(id) {
        return this.data.authors.find(a => a.id === id);
    }

    /**
     * Создаёт или обновляет автора.
     * @param {Object} authorData
     * @returns {{ id: string, isModified: boolean }}
     */
    saveAuthor(authorData) {
        let isModified = false;

        if (authorData.id) {
            const idx = this.data.authors.findIndex(a => a.id === authorData.id);
            if (idx !== -1) {
                const current = this.data.authors[idx];
                const hasChanges = Object.keys(authorData).some(k =>
                    k !== 'posts' && JSON.stringify(current[k]) !== JSON.stringify(authorData[k])
                );
                if (hasChanges) {
                    this.data.authors[idx] = { ...current, ...authorData };
                    isModified = true;
                }
            }
        } else {
            authorData.id = 'author_' + Date.now();
            authorData.posts = authorData.posts || [];
            this.data.authors.push(authorData);
            isModified = true;
        }

        if (isModified) this.save();
        return { id: authorData.id, isModified };
    }

    /**
     * Удаляет автора и все его произведения.
     * @param {string} id
     */
    deleteAuthor(id) {
        this.data.authors = this.data.authors.filter(a => a.id !== id);
        if (this.selectedAuthorId === id) {
            this.selectedAuthorId = this.data.authors.length > 0 ? this.data.authors[0].id : null;
        }
        this.save();
    }


    /* ==========================================================================
       5. Операции с Произведениями / Post CRUD
       ========================================================================== */

    /**
     * Возвращает произведение по ID автора и ID поста.
     * @param {string} authorId
     * @param {string} postId
     * @returns {Object|null}
     */
    getPostById(authorId, postId) {
        const author = this.getAuthorById(authorId);
        return author?.posts?.find(p => p.id === postId) ?? null;
    }

    /**
     * Создаёт или обновляет произведение.
     * @param {string} authorId
     * @param {Object} postData
     * @returns {{ id: string, isModified: boolean }}
     */
    savePost(authorId, postData) {
        const author = this.getAuthorById(authorId);
        if (!author) return { id: null, isModified: false };

        if (!author.posts) author.posts = [];
        let isModified = false;

        if (postData.id) {
            const idx = author.posts.findIndex(p => p.id === postData.id);
            if (idx !== -1) {
                const hasChanges = Object.keys(postData).some(k =>
                    JSON.stringify(author.posts[idx][k]) !== JSON.stringify(postData[k])
                );
                if (hasChanges) {
                    author.posts[idx] = { ...author.posts[idx], ...postData };
                    isModified = true;
                }
            }
        } else {
            postData.id = 'post_' + Date.now();
            author.posts.unshift(postData);
            isModified = true;
        }

        if (isModified) this.save();
        return { id: postData.id, isModified };
    }

    /**
     * Удаляет произведение автора.
     * @param {string} authorId
     * @param {string} postId
     */
    deletePost(authorId, postId) {
        const author = this.getAuthorById(authorId);
        if (!author?.posts) return;
        author.posts = author.posts.filter(p => p.id !== postId);
        this.save();
    }


    /* ==========================================================================
       6. Импорт и Экспорт / Import & Export
       ========================================================================== */

    /**
     * Вспомогательный метод: извлекает plain-text из HTML для EPUB.
     * @param {string} html
     * @returns {string}
     */
    stripTags(html) {
        return new DOMParser().parseFromString(html, 'text/html').body.textContent || '';
    }

    /**
     * Подготавливает HTML произведения к вставке в XHTML-файл EPUB.
     * Сохраняет абзацы и переносы строк, удаляя атрибуты и неподдерживаемую разметку.
     * @param {string} html
     * @returns {string}
     */
    formatEpubHtml(html, footnoteOptions = null) {
        const document = new DOMParser().parseFromString(html, 'text/html');
        const allowedTags = new Set([
            'p', 'div', 'br', 'blockquote', 'ul', 'ol', 'li',
            'em', 'strong', 'i', 'b', 'u', 'sub', 'sup'
        ]);

        const serializeNode = (node) => {
            if (node.nodeType === Node.TEXT_NODE) {
                const text = escapeHtml(node.nodeValue || '');
                return footnoteOptions ? this.formatEpubFootnoteMarkers(text, footnoteOptions) : text;
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return '';

            const tagName = node.tagName.toLowerCase();
            const children = Array.from(node.childNodes, serializeNode).join('');
            if (!allowedTags.has(tagName)) return children;
            if (tagName === 'br') return '<br />';
            return `<${tagName}>${children}</${tagName}>`;
        };

        return Array.from(document.body.childNodes, serializeNode).join('');
    }

    /** Связывает маркеры произведения со сносками в XHTML EPUB. */
    formatEpubFootnoteMarkers(escapedText, options) {
        const { postId, footnotes, references } = options;
        return escapedText.replace(/\[(\d+)\]/g, (marker, number) => {
            const footnote = footnotes?.[number];
            if (!footnote) return marker;
            const ids = references[number] || (references[number] = []);
            const refId = `epub-footnote-ref-${postId}-${number}-${ids.length + 1}`;
            const targetId = `epub-footnote-${postId}-${number}`;
            ids.push(refId);
            return `<a id="${escapeHtml(refId)}" href="#${escapeHtml(targetId)}" title="${escapeHtml(footnote)}">[${number}]</a>`;
        });
    }

    async cropImageToCircle(base64Data) {
        return new Promise((resolve) => {
            const img = new Image();
            img.crossOrigin = 'Anonymous';

            img.onload = () => {
                const canvas = document.createElement('canvas');
                const ctx = canvas.getContext('2d', { alpha: true }); // Включаем прозрачность явно

                const size = Math.min(img.width, img.height);
                canvas.width = size;
                canvas.height = size;

                const offsetX = (img.width - size) / 2;
                const offsetY = (img.height - size) / 2;

                // КРИТИЧНО: Полностью очищаем холст до абсолютной прозрачности (RGBA 0,0,0,0)
                ctx.clearRect(0, 0, size, size);

                // Настройка сглаживания краев
                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';

                // Рисуем круговую маску
                ctx.beginPath();
                ctx.arc(size / 2, size / 2, size / 2 - 1, 0, Math.PI * 2); // -1px от края убирает лесенку
                ctx.closePath();
                ctx.clip();

                ctx.drawImage(img, offsetX, offsetY, size, size, 0, 0, size, size);

                // Экспортируем ЧИСТЫЙ PNG с поддержкой альфа-канала
                resolve(canvas.toDataURL('image/png'));
            };

            img.onerror = () => resolve(base64Data);
            img.src = base64Data;
        });
    }
    
    /**
     * Преобразует Base64-изображение в градацию серого (Grayscale)
     */
    async convertToGrayscale(base64Data) {
        return new Promise((resolve) => {
            const img = new Image();
            img.crossOrigin = 'Anonymous';

            img.onload = () => {
                const canvas = document.createElement('canvas');
                const ctx = canvas.getContext('2d');

                canvas.width = img.width;
                canvas.height = img.height;

                // Используем нативный фильтр Canvas для максимальной производительности
                ctx.filter = 'grayscale(100%)';
                ctx.drawImage(img, 0, 0);

                resolve(canvas.toDataURL('image/png'));
            };

            img.onerror = () => resolve(base64Data);
            img.src = base64Data;
        });
    }

    /**
     * Экспортирует библиотеку в формат EPUB.
     * @param {string[]} [selectedAuthorIds] - ID выбранных авторов. Если не указано — экспортируются все.
     */
    async exportToEpub(selectedAuthorIds) {
        const data = JSON.parse(JSON.stringify(this.data));
        const zip = new JSZip();
        const mainTitle = localStorage.getItem(STORAGE_KEYS.EPUB_TITLE) || EPUB_DEFAULT_TITLE;
        const mainSubtitle = localStorage.getItem(STORAGE_KEYS.EPUB_SUBTITLE) || EPUB_DEFAULT_SUBTITLE;

        zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });

        zip.folder('META-INF').file('container.xml',
            `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`);

        const oebps = zip.folder('OEBPS');
        let sortedAuthors = (data.authors || []).sort(sortAZ);

        // Фильтруем авторов, если передан список выбранных ID
        if (Array.isArray(selectedAuthorIds) && selectedAuthorIds.length > 0) {
            const selectedSet = new Set(selectedAuthorIds);
            sortedAuthors = sortedAuthors.filter(a => selectedSet.has(a.id));
        }

        const manifestItems = [
            '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
            '<item id="cover" href="cover.html" media-type="application/xhtml+xml"/>',
            '<item id="authors_page" href="authors.html" media-type="application/xhtml+xml"/>',
            '<item id="toc_page" href="toc.html" media-type="application/xhtml+xml"/>',
        ];
        const spineItems = [
            '<itemref idref="cover" linear="yes"/>',
            '<itemref idref="authors_page" linear="yes"/>',
            '<itemref idref="toc_page" linear="yes"/>',
        ];
        let navIndex = 1;
        const navPoints = [
            { id: 'cover',       order: navIndex++, title: 'Титульная страница', src: 'cover.html' },
            { id: 'authors_page',order: navIndex++, title: 'Список авторов',     src: 'authors.html' },
            { id: 'toc_page',    order: navIndex++, title: 'Оглавление',         src: 'toc.html' },
        ];

        let authorsListHtml = '';
        let tocHtmlItems    = '';

        for (let aIdx = 0; aIdx < sortedAuthors.length; aIdx++) {
            const author = sortedAuthors[aIdx];
            const authorFullName = `${author.lastName} ${author.firstName} ${author.surName || ''}`.trim();
            const authorId       = `author_${aIdx}`;
            const authorFileName = `${authorId}.html`;
            const postsCount     = (author.posts || []).length;
            let imageFilename    = null;

            authorsListHtml += `<li><a href="${authorFileName}">${escapeHtml(authorFullName)}</a> <span class="count">(${postsCount})</span></li>`;

            if (author.photo && author.photo.includes('base64,')) {
                const bwPhoto = await this.convertToGrayscale(author.photo);
                const roundBase64 = await this.cropImageToCircle(bwPhoto);

                const parts = roundBase64.split('base64,');
                const mimeType = 'image/png';
                const ext = 'png';

                imageFilename = `img_${authorId}.${ext}`;

                oebps.file(`images/${imageFilename}`, parts[1], { base64: true });
                manifestItems.push(`<item id="img_${authorId}" href="images/${imageFilename}" media-type="${mimeType}"/>`);
            }

            const hideYears = !author.birthYear && !author.deathYear;

            oebps.file(authorFileName, `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <title>${escapeHtml(authorFullName)}</title>
  <style>
    body { font-family: serif; margin: 5%; text-align: center; }
    .author-photo-wrapper { width: 180px; height: 180px; margin: 0 auto 1em; display: block; }
    .author-photo { display: block; width: 180px; height: 180px; border-radius: 50%; -webkit-border-radius: 50%; clip-path: circle(50%); object-fit: cover; filter: grayscale(100%) }
    h1 { margin-bottom: 0.2em; }
    .years { color: #555; font-style: italic; display: block; font-size: 0.8em}
  </style>
</head>
<body>
  ${imageFilename ? `<div class="author-photo-wrapper"><img src="images/${imageFilename}" alt="${escapeHtml(authorFullName)}" class="author-photo"></div>` : ''}
  <h1>${escapeHtml(authorFullName)}</h1>
  <h2 class="years" ${hideYears ? 'style="display:none"' : ''}>${author.birthYear || ''} — ${author.deathYear || 'наст.вр.'}</h2>
</body>
</html>`);
            manifestItems.push(`<item id="${authorId}" href="${authorFileName}" media-type="application/xhtml+xml"/>`);
            spineItems.push(`<itemref idref="${authorId}"/>`);

            const authorNavPoint = { id: authorId, order: navIndex++, title: authorFullName, src: authorFileName, children: [] };
            let postsTocHtml = '';

            (author.posts || []).forEach((post, pIdx) => {
                const postId   = `post_${aIdx}_${pIdx}`;
                const footnoteReferences = {};
                const footnoteOptions = { postId, footnotes: post.footnotes || {}, references: footnoteReferences };
                let postBody;

                if (post.contentHtml) {
                    postBody = this.formatEpubHtml(post.contentHtml, footnoteOptions);
                } else {
                    postBody = post.content || '';
                }

                if (postBody && !post.contentHtml) {
                    postBody = postBody.split(/\n\s*\n/).map(stanza =>
                        `<div class="stanza">${stanza.trim().split(/\n/).map(l => `<span class="line">${this.formatEpubFootnoteMarkers(escapeHtml(l), footnoteOptions)}</span>`).join('')}</div>`
                    ).join('\n');
                }

                const epigraphBody = post.epigraph
                    ? this.formatEpubFootnoteMarkers(escapeHtml(post.epigraph), footnoteOptions)
                    : '';
                const footnotesHtml = Object.entries(post.footnotes || {}).map(([number, text]) => {
                    const targetId = `epub-footnote-${postId}-${number}`;
                    const firstReference = footnoteReferences[number]?.[0];
                    const numberHtml = firstReference
                        ? `<a href="#${escapeHtml(firstReference)}">${escapeHtml(number)}.</a>`
                        : `${escapeHtml(number)}.`;
                    return `<p id="${escapeHtml(targetId)}"><strong>${numberHtml}</strong> ${escapeHtml(text)}</p>`;
                }).join('');

                const postFileName = `${postId}.html`;
                oebps.file(postFileName, `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <title>${escapeHtml(post.title)}</title>
  <style>
    body { font-family: serif; margin: 5% 2%; padding: 0; line-height: 1.4; }
    h2 { text-align: center; }
    .note, .p_year { font-size: 0.85em; color: #666; font-style: italic; }
    .note { white-space: pre-wrap; }
    .stanza { margin: 0 0 1.2em; font-style: normal }
    .line { display: block; font-style: normal }
    .content p { margin: 0 0 1em; }
    .epigraph { white-space: pre-wrap; font-style: italic; margin: 1em 0; }
    .content blockquote { margin: 1em 2em; }
    .content ul, .content ol { margin: 1em 0; padding-left: 2em; }
    .footnotes { margin-top: 1.5em; padding-top: .75em; border-top: 1px solid #aaa; font-size: .9em; }
    .footnotes p { margin: 0 0 .6em; }
  </style>
</head>
<body>
  <h2>${escapeHtml(post.title)}</h2>
  ${epigraphBody ? `<p class="epigraph">${epigraphBody}</p>` : ''}
  <div class="content">${postBody}</div>
  ${footnotesHtml ? `<div class="footnotes">${footnotesHtml}</div>` : ''}
  ${(post.year && (!post.note || !post.note.includes(String(post.year)))) ? `<p class="p_year">${post.year}</p>` : ''}
  ${post.note ? `<p class="note">${escapeHtml(post.note)}</p>` : ''}
</body>
</html>`);
                manifestItems.push(`<item id="${postId}" href="${postFileName}" media-type="application/xhtml+xml"/>`);
                spineItems.push(`<itemref idref="${postId}"/>`);
                authorNavPoint.children.push({ id: postId, order: navIndex++, title: post.title, src: postFileName });
                postsTocHtml += `<li><a href="${postFileName}">• ${escapeHtml(post.title)}</a></li>`;
            });

            navPoints.push(authorNavPoint);
            tocHtmlItems += `<li><a href="${authorFileName}"><strong>${escapeHtml(authorFullName)}:</strong></a>${postsTocHtml ? `<ul>${postsTocHtml}</ul>` : ''}</li>`;
        }

        const xhtmlHead = (title, style) =>
            `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>${title}</title><style>${style}</style></head>`;

        oebps.file('cover.html', xhtmlHead(mainTitle,
            'body{font-family:serif;text-align:center;margin:20% 5%} h1{font-size:2.2em} h2{font-size:1.5em; color:#555;font-style:normal;text-align:center}')
            + `<body><h1>${mainTitle}</h1><h2>${mainSubtitle}</h2></body></html>`);

        oebps.file('authors.html', xhtmlHead('Список авторов',
            'body{font-family:serif;margin:5%;line-height:1.6} ul{list-style:none;padding:0} li{margin-bottom:.8em;border-bottom:1px dashed #ccc;padding-bottom:.4em} a{color:#000;font-weight:bold} .count{color:#666;font-size:.9em;font-weight:normal}')
            + `<body><h1>Список авторов</h1><ul>${authorsListHtml}</ul></body></html>`);

        oebps.file('toc.html', xhtmlHead('Оглавление',
            'body{font-family:serif;margin:5%;line-height:1.5} ul{list-style:none;padding-left:1.2em} ul.root-toc{padding-left:0} a{color:#000;text-decoration:none}')
            + `<body><h1>Оглавление</h1><ul class="root-toc">${tocHtmlItems}</ul></body></html>`);

        oebps.file('content.opf', `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="BookId" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${escapeHtml(mainTitle)}</dc:title>
    <dc:language>ru</dc:language>
    <dc:identifier id="BookId">urn:uuid:${Date.now()}</dc:identifier>
  </metadata>
  <manifest>${manifestItems.join('\n    ')}</manifest>
  <spine toc="ncx">${spineItems.join('\n    ')}</spine>
  <guide>
    <reference type="title-page" title="Титульная страница" href="cover.html"/>
    <reference type="toc" title="Оглавление" href="toc.html"/>
  </guide>
</package>`);

        const renderNavPoint = (np) => {
            const children = (np.children || []).map(renderNavPoint).join('');
            return `<navPoint id="${np.id}" playOrder="${np.order}">
      <navLabel><text>${escapeHtml(np.title)}</text></navLabel>
      <content src="${np.src}"/>${children}
    </navPoint>`;
        };

        oebps.file('toc.ncx', `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN" "http://www.daisy.org/z3986/2005/ncx-2005-1.dtd">
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="urn:uuid:${Date.now()}"/>
    <meta name="dtb:depth" content="2"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${mainTitle}</text></docTitle>
  <navMap>${navPoints.map(renderNavPoint).join('\n    ')}</navMap>
</ncx>`);

        const content = await zip.generateAsync({ type: 'blob', mimeType: 'application/epub+zip' });
        saveAs(content, `authors_collection_${new Date().toISOString().slice(0, 10)}.epub`);
    }

    /**
     * Экспортирует библиотеку в JSON-файл (с нормализацией Unicode).
     */
    exportJson(options = {}) {
        const includeTags = options.includeTags !== false;
        const includeBookmarks = options.includeBookmarks !== false;
        const normalizedData = JSON.parse(JSON.stringify(this.data));

        for (const author of normalizedData.authors || []) {
            for (const post of author.posts || []) {
                if (!includeTags) delete post.tags;
                if (!includeBookmarks) delete post.bookmarked;
            }
        }

        const normalizeObj = (obj) => {
            if (!obj || typeof obj !== 'object') return;
            for (const key in obj) {
                if (typeof obj[key] === 'string') {
                    obj[key] = normalizeUnicode(obj[key]);
                } else if (typeof obj[key] === 'object') {
                    normalizeObj(obj[key]);
                }
            }
            if (typeof obj.title === 'string' && obj.title === obj.url) obj.title = '';
        };

        normalizeObj(normalizedData);

        const postsCount = (normalizedData.authors || []).reduce((sum, a) => sum + (a.posts?.length || 0), 0);

        if (!normalizedData.meta) {
            normalizedData.meta = {
                appName:      'Поэтическая Полка',
                version:      '1.0',
                createdAt:    new Date().toISOString()
            };
        }
        normalizedData.meta.modifiedAt = new Date().toISOString();
        normalizedData.meta.modifiedBy = 'user';
        normalizedData.meta.authorsCount = (normalizedData.authors || []).length;
        normalizedData.meta.postsCount = postsCount;

        const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(normalizedData, null, 2));
        const a = document.createElement('a');
        a.href = dataStr;
        a.download = `poetic_shelf_backup_${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
    }

    /**
     * Импортирует библиотеку из JSON-файла.
     * @param {Object} jsonData
     */
    importJson(jsonData, options = {}) {
        const includeTags = options.includeTags !== false;
        const includeBookmarks = options.includeBookmarks !== false;
        if (jsonData.authors) {
            this.data = {
                meta: jsonData.meta || null,
                authors: jsonData.authors
            };
        } else {
            this.data = {
                authors: Array.isArray(jsonData) ? jsonData : (jsonData.authors || [])
            };
        }
        this.postBookmarks = {};
        for (const author of this.data.authors || []) {
            for (const post of author.posts || []) {
                if (!includeTags) delete post.tags;
                if (includeBookmarks && post.bookmarked === true) {
                    this.postBookmarks[post.id] = true;
                } else {
                    delete post.bookmarked;
                }
            }
        }
        localStorage.removeItem(STORAGE_KEYS.POST_BOOKMARKS);
        this.selectedAuthorId = this.data.authors.length > 0 ? this.data.authors[0].id : null;
        this.save();
    }

    /**
     * Полностью очищает библиотеку: удаляет всех авторов и произведения.
     *
     * Настройки (тема, шрифт, колонки, ширина сайдбара) не трогает —
     * они не являются данными библиотеки. Счётчик несохранённых
     * изменений сбрасывается: после очистки экспортировать нечего.
     */
    clearAll() {
        this.data = { authors: [] };
        this.selectedAuthorId = null;
        this.selectedPostId = null;
        this.postBookmarks = {};
        localStorage.removeItem(STORAGE_KEYS.POST_BOOKMARKS);
        this.lastViewed = {};
        this.save();
        this.markAsExported();
    }
}
