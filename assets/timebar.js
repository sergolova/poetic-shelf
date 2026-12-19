/**
 * ==========================================================================
 * assets/timebar.js
 * Компонент временной шкалы (TimelineBar).
 *
 * Поддерживает два вида: гистограмму по годам и прежние кружки с количеством.
 * Вид и начальный год хранятся в localStorage, панель настроек — справа.
 * ==========================================================================
 */

class TimelineBar {

    /* ==========================================================================
       1. Конструктор / Constructor
       ========================================================================== */

    /**
     * @param {string} containerId - ID контейнера в DOM.
     * @param {PoemStore} store - Ссылка на хранилище данных.
     * @param {{ onPostClick?: function }} options
     */
    constructor(containerId, store, options = {}) {
        this.container   = document.getElementById(containerId);
        this.store       = store;
        this.onPostClick = options.onPostClick || null;

        this.view         = this.readStoredView();
        this.startYear    = this.readStoredStartYear();
        this.lastArgs     = null;
        this.stage        = null;
        this.isSettingsOpen = false;

        this.availableStartYear = null;
        this.availableEndYear   = null;

        // Закрываем панель настроек кликом вне шкалы.
        this.handleDocumentClick = event => {
            if (!this.isSettingsOpen) return;
            if (this.container && this.container.contains(event.target)) return;
            this.isSettingsOpen = false;
            this.syncSettingsState();
        };
        document.addEventListener('click', this.handleDocumentClick);

        // После изменения ширины окна подписи лет нужно расставить заново.
        this.resizeTimer = null;
        this.handleResize = () => {
            clearTimeout(this.resizeTimer);
            this.resizeTimer = setTimeout(() => this.layoutLabels(), 100);
        };
        window.addEventListener('resize', this.handleResize);
    }


    /* ==========================================================================
       2. Настройки / Settings
       ========================================================================== */

    /** Читает сохранённый вид шкалы. */
    readStoredView() {
        const stored = localStorage.getItem(STORAGE_KEYS.TIMELINE_VIEW);
        return stored === TIMELINE_VIEWS.DOTS
            ? TIMELINE_VIEWS.DOTS
            : STORAGE_DEFAULTS.TIMELINE_VIEW;
    }

    /** Читает сохранённый начальный год; null означает «с самого начала». */
    readStoredStartYear() {
        const stored = Number(localStorage.getItem(STORAGE_KEYS.TIMELINE_START_YEAR));
        return Number.isFinite(stored) && stored > 0
            ? Math.round(stored)
            : STORAGE_DEFAULTS.TIMELINE_START_YEAR;
    }

    /** Ограничивает начальный год доступным диапазоном библиотеки. */
    resolveStartYear() {
        const fallback = this.availableStartYear ?? 0;
        const value    = this.startYear ?? fallback;
        return Math.min(this.availableEndYear ?? value, Math.max(fallback, value));
    }

    /** Переключает вид шкалы и сохраняет выбор. */
    setView(view) {
        if (view === this.view) return;
        if (view !== TIMELINE_VIEWS.HISTOGRAM && view !== TIMELINE_VIEWS.DOTS) return;

        this.view = view;
        localStorage.setItem(STORAGE_KEYS.TIMELINE_VIEW, view);

        this.container.querySelectorAll('.timeline-view-option').forEach(option => {
            option.classList.toggle('active', option.dataset.timelineView === view);
        });

        const wrapper = this.container.querySelector('.timeline-bar-wrapper');
        if (wrapper) wrapper.classList.toggle('view-dots', view === TIMELINE_VIEWS.DOTS);

        this.renderStage();
    }

    /** Синхронизирует открытое состояние панели с разметкой. */
    syncSettingsState() {
        if (!this.container) return;

        const button = this.container.querySelector('.timeline-settings-btn');
        const menu   = this.container.querySelector('.timeline-settings-menu');
        const panel  = this.container.querySelector('.timeline-controls');

        if (button) {
            button.classList.toggle('is-open', this.isSettingsOpen);
            button.setAttribute('aria-expanded', String(this.isSettingsOpen));
        }
        if (menu) menu.classList.toggle('show', this.isSettingsOpen);
        if (panel) panel.classList.toggle('is-open', this.isSettingsOpen);
    }


    /* ==========================================================================
       3. Отрисовка шкалы / Rendering
       ========================================================================== */

    /**
     * Рендерит временную шкалу.
     * @param {Array} allPosts - Все произведения (с полем authorId).
     * @param {string|null} activeAuthorId - Выбранный автор.
     * @param {Array} authors - Список всех авторов.
     * @param {string|null} activePostId - Выбранное произведение.
     */
    render(allPosts, activeAuthorId, authors, activePostId = null) {
        if (!this.container) return;

        this.lastArgs = { allPosts, activeAuthorId, authors, activePostId };

        const validPosts = (allPosts || []).filter(post => {
            const year = Number(post.year);
            return Number.isFinite(year) && year > 0;
        });
        if (validPosts.length === 0) {
            this.container.innerHTML = '';
            this.lastArgs = null;
            return;
        }

        const years = validPosts.map(post => Number(post.year));
        this.availableStartYear = Math.min(...years);
        this.availableEndYear   = Math.max(...years);
        this.startYear          = this.resolveStartYear();

        this.renderShell();
        this.renderStage();
    }

    /** Обновляет выделение текущего произведения, не пересоздавая шкалу. */
    updateSelection(activeAuthorId, activePostId) {
        if (!this.lastArgs) return true;
        const authorChanged = this.lastArgs.activeAuthorId !== activeAuthorId;

        this.lastArgs.activeAuthorId = activeAuthorId;
        this.lastArgs.activePostId = activePostId;
        if (authorChanged) {
            this.renderStage();
            return true;
        }

        const postsById = new Map(this.lastArgs.allPosts.map(post => [String(post.id), post]));
        this.container.querySelectorAll('.timeline-year-marker').forEach(marker => {
            const postIds = [...marker.querySelectorAll('.timeline-post-link')]
                .map(link => link.dataset.postId);
            const isActive = postIds.some(id => postsById.get(String(id))?.authorId === activeAuthorId);
            const isCurrent = postIds.some(id => String(id) === String(activePostId));
            marker.classList.toggle('active', isActive);
            marker.querySelector('.timeline-bar, .timeline-dot')
                ?.classList.toggle('is-current-post', isCurrent);
        });
        return true;
    }

    /** Создаёт каркас: сцену шкалы и панель настроек справа. */
    renderShell() {
        const start = this.startYear;
        const min   = this.availableStartYear;
        const max   = this.availableEndYear;

        this.container.innerHTML = `
          <div class="timeline-bar-wrapper w-100${this.view === TIMELINE_VIEWS.DOTS ? ' view-dots' : ''}">
            <div class="timeline-stage"></div>
            <div class="timeline-controls${this.isSettingsOpen ? ' is-open' : ''}">
              <button type="button" class="timeline-settings-btn${this.isSettingsOpen ? ' is-open' : ''}"
                      aria-expanded="${this.isSettingsOpen}" aria-controls="timeline-settings-menu"
                      title="Настройки временной шкалы" aria-label="Настройки временной шкалы">
                <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24"
                     fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                  <line x1="4" y1="6" x2="20" y2="6"></line>
                  <line x1="4" y1="12" x2="20" y2="12"></line>
                  <line x1="4" y1="18" x2="20" y2="18"></line>
                  <circle cx="9" cy="6" r="2"></circle>
                  <circle cx="15" cy="12" r="2"></circle>
                  <circle cx="7" cy="18" r="2"></circle>
                </svg>
              </button>
              <div class="timeline-settings-menu${this.isSettingsOpen ? ' show' : ''}" id="timeline-settings-menu">
                <div class="timeline-settings-title">Временная шкала</div>
                <div class="timeline-settings-row">
                  <span class="timeline-settings-label">Вид</span>
                  <div class="timeline-view-switch" role="group" aria-label="Вид временной шкалы">
                    <button type="button" class="timeline-view-option${this.view === TIMELINE_VIEWS.HISTOGRAM ? ' active' : ''}"
                            data-timeline-view="${TIMELINE_VIEWS.HISTOGRAM}">Гистограмма</button>
                    <button type="button" class="timeline-view-option${this.view === TIMELINE_VIEWS.DOTS ? ' active' : ''}"
                            data-timeline-view="${TIMELINE_VIEWS.DOTS}">Кружки</button>
                  </div>
                </div>
                <div class="timeline-settings-row timeline-settings-row-column">
                  <div class="timeline-settings-label-row">
                    <span class="timeline-settings-label">Начальный год</span>
                    <span class="timeline-start-value">${start}</span>
                  </div>
                  <input type="range" class="timeline-start-range" min="${min}" max="${max}" step="1"
                         value="${start}" aria-label="Начальный год временной шкалы">
                </div>
              </div>
            </div>
          </div>`;

        this.stage = this.container.querySelector('.timeline-stage');
        this.bindControlEvents();
    }

    /** Перерисовывает только шкалу, не трогая открытую панель настроек. */
    renderStage() {
        if (!this.stage || !this.lastArgs) return;

        const { allPosts, activeAuthorId, activePostId } = this.lastArgs;
        const startYear = this.startYear;

        const visiblePosts = (allPosts || []).filter(post => {
            const year = Number(post.year);
            return Number.isFinite(year) && year >= startYear;
        });
        if (visiblePosts.length === 0) {
            this.stage.innerHTML = '';
            return;
        }

        const postsByYear = visiblePosts.reduce((acc, post) => {
            const year = Number(post.year);
            if (!acc[year]) acc[year] = { posts: [], authorIds: new Set() };
            acc[year].posts.push(post);
            if (post.authorId) acc[year].authorIds.add(post.authorId);
            return acc;
        }, {});

        const years    = Object.keys(postsByYear).map(Number).sort((a, b) => a - b);
        const lastYear = years[years.length - 1];

        // Начало шкалы — выбранный год, даже если произведений в нём нет.
        let rangeStart = startYear;
        let rangeEnd   = lastYear;
        if (rangeEnd <= rangeStart) {
            rangeStart = startYear - 1;
            rangeEnd   = startYear + 1;
        }
        const totalRange = rangeEnd - rangeStart;

        const lifeRangeHtml = this.buildLifeRange(activeAuthorId, rangeStart, rangeEnd, totalRange);
        const markersHtml   = this.view === TIMELINE_VIEWS.DOTS
            ? this.buildDots(postsByYear, years, rangeStart, totalRange, activeAuthorId, activePostId)
            : this.buildHistogram(postsByYear, years, rangeStart, totalRange, activeAuthorId, activePostId);
        const labelsHtml    = years.map(year =>
            `<div class="timeline-year-label" data-left-pct="${((year - rangeStart) / totalRange) * 100}" style="left:${((year - rangeStart) / totalRange) * 100}%;">${year}</div>`
        ).join('');

        this.stage.innerHTML = `
          <div class="container-fluid position-relative px-4">
            <div class="timeline-line"></div>
            <div class="timeline-bars-container">
              ${lifeRangeHtml}${markersHtml}${labelsHtml}
            </div>
          </div>`;

        this.bindStageEvents();
        this.layoutLabels();
    }

    /**
     * Строит столбики гистограммы.
     * Высота растёт как корень из количества: иначе год с 12 произведениями
     * «съедает» остальные.
     */
    buildHistogram(postsByYear, years, startYear, totalRange, activeAuthorId, activePostId) {
        // Линия проходит на 40 px, сверху остаётся 3 px для самого высокого столбика.
        const BAR_MAX_HEIGHT = 37;
        const maxCount = Math.max(...years.map(year => postsByYear[year].posts.length));
        const barHeight = count => Math.max(
            3,
            Math.round((Math.sqrt(count) / Math.sqrt(maxCount)) * BAR_MAX_HEIGHT)
        );

        return years.map((year, index) => {
            const { posts, authorIds } = postsByYear[year];
            const xPct     = ((year - startYear) / totalRange) * 100;
            const prevX    = index > 0
                ? ((years[index - 1] - startYear) / totalRange) * 100
                : 0;
            const nextX    = index < years.length - 1
                ? ((years[index + 1] - startYear) / totalRange) * 100
                : 100;

            // Область наведения — от середины до соседнего года: у редких
            // годов остаётся широкая зона, у соседних области не перекрываются.
            const leftPct  = index === 0 ? 0 : (prevX + xPct) / 2;
            const rightPct = index === years.length - 1 ? 100 : (xPct + nextX) / 2;
            const widthPct = Math.max(rightPct - leftPct, 0.01);
            const barLeft  = ((xPct - leftPct) / widthPct) * 100;

            const isActive  = activeAuthorId && authorIds.has(activeAuthorId);
            const isCurrent = this.isCurrentYear(posts, activePostId);
            const edgeClass = this.markerEdgeClass(index, years.length);

            sortPosts(posts);

            return `<div class="timeline-year-marker timeline-bar-column${isActive ? ' active' : ''}${edgeClass}"
                         style="left:${leftPct}%;width:${widthPct}%;">
              <div class="timeline-bar${isCurrent ? ' is-current-post' : ''}"
                   style="left:${barLeft}%;height:${barHeight(posts.length)}px;"></div>
              <div class="timeline-dropdown-menu shadow-sm" style="left:${barLeft}%;">
                <div class="timeline-dropdown-header">${year} · ${this.formatPostCount(posts.length)}</div>
                <ul class="list-unstyled mb-0">${this.buildMenuItems(posts)}</ul>
              </div>
            </div>`;
        }).join('');
    }

    /** Строит прежний вид: кружки с количеством произведений. */
    buildDots(postsByYear, years, startYear, totalRange, activeAuthorId, activePostId) {
        return years.map((year, index) => {
            const { posts, authorIds } = postsByYear[year];
            const leftPct  = ((year - startYear) / totalRange) * 100;
            const isActive = activeAuthorId && authorIds.has(activeAuthorId);
            const isCurrent = this.isCurrentYear(posts, activePostId);
            const edgeClass = this.markerEdgeClass(index, years.length);

            sortPosts(posts);

            return `<div class="timeline-year-marker timeline-dot-wrapper${isActive ? ' active' : ''}${edgeClass}"
                         style="left:${leftPct}%;">
              <div class="timeline-dot${isCurrent ? ' is-current-post' : ''}">
                ${posts.length > 1 ? `<span class="timeline-dot-count">${posts.length}</span>` : ''}
              </div>
              <div class="timeline-dropdown-menu shadow-sm">
                <div class="timeline-dropdown-header">${year} · ${this.formatPostCount(posts.length)}</div>
                <ul class="list-unstyled mb-0">${this.buildMenuItems(posts)}</ul>
              </div>
            </div>`;
        }).join('');
    }

    /** Пункты выпадающего меню года. */
    buildMenuItems(posts) {
        return posts.map(post => {
            const author       = this.store.getAuthorById(post.authorId);
            const isBookmarked = this.store.getPostBookmark(post.id);

            const bookmarkHtml = isBookmarked ? `
                <div class="author-time-item-bookmark">
                  <svg class="bookmark-icon bookmark-filled" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="#e5a051" stroke="#e5a051" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
                  </svg>
                </div>` : '';

            return `<li>
              <div class="dropdown-item timeline-post-link" data-post-id="${post.id}">
                <div class="author-time-item-left">
                  <span class="author-time-item">${author ? escapeHtml(author.lastName) + ':' : ''}</span>
                  <span class="text-truncate">${escapeHtml(post.title)}</span>
                </div>
                ${bookmarkHtml}
              </div>
            </li>`;
        }).join('');
    }

    /** Плашка периода жизни автора. */
    buildLifeRange(activeAuthorId, startYear, endYear, totalRange) {
        if (!activeAuthorId) return '';

        const author = this.store.getAuthorById(activeAuthorId);
        if (!author?.birthYear) return '';

        const birth = Number(author.birthYear);
        const death = author.deathYear ? Number(author.deathYear) : new Date().getFullYear();
        const from  = Math.max(birth, startYear);
        const to    = Math.min(death, endYear);
        if (from > endYear || to < startYear) return '';

        const leftPct  = Math.max(0, ((from - startYear) / totalRange) * 100);
        const rightPct = Math.min(100, ((to - startYear) / totalRange) * 100);

        return `<div class="timeline-life-range" style="left:${leftPct}%;width:${rightPct - leftPct}%;"
                     title="${escapeHtml(author.lastName || '')}: ${birth} — ${author.deathYear || 'н.в.'}"></div>`;
    }

    /** Классы edge-left/edge-right, чтобы меню крайних лет не уходило за экран. */
    markerEdgeClass(index, total) {
        return `${index === 0 ? ' edge-left' : ''}${index === total - 1 ? ' edge-right' : ''}`;
    }

    /** true, если в этом году находится выбранное произведение. */
    isCurrentYear(posts, activePostId) {
        if (!activePostId) return false;
        return posts.some(post => String(post.id) === String(activePostId));
    }

    /**
     * Склоняет слово «произведение» для заголовка выпадающего меню.
     * @param {number} count - Количество произведений в году.
     * @returns {string}
     */
    formatPostCount(count) {
        const mod10  = count % 10;
        const mod100 = count % 100;
        if (mod10 === 1 && mod100 !== 11) return `${count} произведение`;
        if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} произведения`;
        return `${count} произведений`;
    }


    /* ==========================================================================
       4. Размещение подписей лет / Year Label Layout
       ========================================================================== */

    /**
     * Скрывает перекрывающиеся подписи лет под шкалой.
     */
    layoutLabels() {
        const labels    = this.container.querySelectorAll('.timeline-year-label');
        const container = this.container.querySelector('.timeline-bars-container');
        if (!container || labels.length < 2) return;

        const containerWidth = container.offsetWidth;
        let previousRight    = 0;

        labels.forEach((label, i) => {
            // Процент хранится отдельно: после первой раскладки left уже в px,
            // и без этого повторный вызов (например, при resize) считал бы px за проценты.
            const leftPct = parseFloat(label.dataset.leftPct);
            if (isNaN(leftPct)) return;

            const dotX     = (leftPct / 100) * containerWidth;
            label.style.transform  = 'none';
            label.style.whiteSpace = 'nowrap';
            label.style.display    = '';

            const labelW     = label.offsetWidth;
            const labelLeft  = dotX - labelW / 2;
            const labelRight = labelLeft + labelW;

            if (i === 0 || labelLeft >= previousRight + 2) {
                label.style.left = labelLeft + 'px';
                previousRight    = labelRight;
            } else {
                label.style.display = 'none';
            }
        });
    }


    /* ==========================================================================
       5. Обработка событий / Event Bindings
       ========================================================================== */

    /** Привязывает настройки: панель, переключатель вида и ползунок года. */
    bindControlEvents() {
        const button = this.container.querySelector('.timeline-settings-btn');
        if (button) {
            button.addEventListener('click', () => {
                this.isSettingsOpen = !this.isSettingsOpen;
                this.syncSettingsState();
            });
        }

        this.container.querySelectorAll('.timeline-view-option').forEach(option => {
            option.addEventListener('click', () => this.setView(option.dataset.timelineView));
        });

        const range = this.container.querySelector('.timeline-start-range');
        if (!range) return;

        range.addEventListener('input', () => {
            const value = Number(range.value);
            if (!Number.isFinite(value)) return;

            this.startYear = value;
            localStorage.setItem(STORAGE_KEYS.TIMELINE_START_YEAR, String(value));

            const label = this.container.querySelector('.timeline-start-value');
            if (label) label.textContent = String(value);

            this.renderStage();
        });
    }

    /** Привязывает клики и ховеры к маркерам лет. */
    bindStageEvents() {
        const container = this.container;

        // Клик по конкретному произведению в выпадающем меню
        container.querySelectorAll('.timeline-post-link').forEach(link => {
            link.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const postId = link.getAttribute('data-post-id');
                if (this.onPostClick) this.onPostClick(postId);
            });
        });

        // Если в году один пост — клик по маркеру сразу переходит к нему
        container.querySelectorAll('.timeline-year-marker').forEach(marker => {
            const links = marker.querySelectorAll('.timeline-post-link');
            if (links.length !== 1) return;
            marker.addEventListener('click', (e) => {
                if (e.target.closest('.timeline-dropdown-menu')) return;
                const postId = links[0].getAttribute('data-post-id');
                if (this.onPostClick) this.onPostClick(postId);
            });
        });

        // Ховер с задержкой показывает/скрывает выпадающее меню
        container.querySelectorAll('.timeline-year-marker').forEach(marker => {
            const dropdown = marker.querySelector('.timeline-dropdown-menu');
            if (!dropdown) return;

            let showTimer = null;
            let hideTimer = null;

            const cancel  = () => { clearTimeout(showTimer); clearTimeout(hideTimer); };
            const show    = () => { cancel(); showTimer = setTimeout(() => { dropdown.style.display = 'block'; }, 100); };
            const hide    = () => { cancel(); hideTimer = setTimeout(() => { dropdown.style.display = ''; }, 300); };

            marker.addEventListener('mouseenter',  show);
            marker.addEventListener('mouseleave',  hide);
            dropdown.addEventListener('mouseenter', () => clearTimeout(hideTimer));
            dropdown.addEventListener('mouseleave', hide);
        });
    }
}
