/**
 * ==========================================================================
 * assets/storage-keys.js
 * Ключи localStorage и значения настроек в одном месте.
 *
 * Раньше ключи писались строкой прямо в коде ('appTheme', 'columns',
 * 'unsavedChangesCount', …), и опечатка в любом из 33 обращений тихо
 * ломала настройку без единой ошибки. Здесь имена и допустимые значения
 * объявлены явно, а index.html подключает этот файл ПЕРВЫМ — раньше
 * jquery и остальных скриптов.
 *
 * ВАЖНО: файл не ES-модуль, а обычный <script> с глобальными константами
 * (как остальной проект). Не добавлять export/import — их здесь не
 * поддерживает сборка (сборщика в проекте нет).
 * ==========================================================================
 */

/** Ключи, под которыми приложение пишет в localStorage. */
const STORAGE_KEYS = {
    /** Основные данные библиотеки (авторы + произведения). */
    DATA: 'poetic_shelf_data',

    /** Флаг несохранённых изменений в файле проекта. */
    FILE_SYNC_PENDING: 'poetic_shelf_file_sync_pending',

    /** Браузер ранее подключался к JSON-файлу проекта. */
    FILE_SYNC_LINKED: 'poetic_shelf_file_sync_linked',

    /** Тема оформления: значения THEME.DARK / THEME.DARK_2 / THEME.LIGHT / THEME.AUTO. */
    THEME: 'appTheme',

    /** Размер шрифта: значения FONT_SIZE.* */
    FONT_SIZE: 'fontSize',

    /** Число колонок. Значение COLUMNS.PARALLEL включает режим
     *  «оригинал | перевод» для произведений, распознанных как перевод
     *  (см. detectTranslationPattern в ui.js). */
    COLUMNS: 'columns',

    /** Режим сортировки авторов: SORT_AUTHORS.* */
    AUTHOR_SORT: 'authorSortMode',

    /** Метки времени последнего просмотра: { authorId: timestamp }. */
    LAST_VIEWED: 'lastViewed',

    /** Устаревший ключ закладок; читается только для переноса в данные библиотеки. */
    POST_BOOKMARKS: 'postBookmarks',

    /** Выбранный фильтр тегов произведений. */
    POST_TAG_FILTER: 'postTagFilter',

    /** Выбранный автор (id). */
    SELECTED_AUTHOR: 'selectedAuthorId',

    /** Выбранное произведение (id). */
    SELECTED_POST: 'selectedPostId',

    /** Вид временной шкалы: TIMELINE_VIEWS.* */
    TIMELINE_VIEW: 'timelineView',

    /** Начальный год временной шкалы (число, необязательно). */
    TIMELINE_START_YEAR: 'timelineStartYear',

    /** Ширина сайдбара со списком авторов, в пикселях. */
    SIDEBAR_WIDTH: 'authorsSidebarWidth',

    /** Счётчик несохранённых изменений (для бейджа в шапке). */
    UNSAVED_COUNT: 'unsavedChangesCount',

    /** Метка времени последнего изменения данных. */
    LAST_CHANGE: 'lastChangeTimestamp',

    /** Кэш результатов поиска дубликатов для текущей версии библиотеки. */
    LIBRARY_DUPLICATE_CACHE: 'libraryDuplicateScanCache',

    /** Метка времени последнего экспорта (сбрасывает счётчик). */
    LAST_EXPORT: 'lastExportTimestamp',

    /** ID авторов, отобранных для экспорта в EPUB: string[]. */
    EPUB_AUTHORS: 'epubSelectedAuthors',

    /** Название книги для EPUB. */
    EPUB_TITLE: 'epubBookTitle',

    /** Подзаголовок для EPUB. */
    EPUB_SUBTITLE: 'epubBookSubtitle',

    /** Позиции прокрутки по произведениям: { postId: scrollY }. */
    SCROLL_POSITIONS: 'poemScrollPositions',

    /** Индекс последнего показанного поэтического заголовка. */
    TITLE_INDEX: 'poeticTitleIndex',

    /** Индекс последнего показанного поэтического подзаголовка. */
    SUBTITLE_INDEX: 'poeticSubtitleIndex',

    /** Последний выбранный уровень заучивания (1..6). */
    MEMORIZE_LEVEL: 'memorizeLevel',

    /** Теги для отбора в режиме «Стихи сами себя не вспомнят»: string[] | null. */
    QUIZ_TAGS: 'oneLineQuizTags',

    /** Громкость встроенного YouTube-плеера (0..100). */
    YT_VOLUME: 'ytPlayerVolume',

    /** ID последнего запущенного YouTube-видео (карточка или общий плейлист). */
    YT_LAST_VIDEO: 'ytLastVideoId',

    /** Ширина встроенного YouTube-плеера (px). */
    YT_PLAYER_WIDTH: 'ytPlayerWidth',

    /** Высота встроенного YouTube-плеера (px). */
    YT_PLAYER_HEIGHT: 'ytPlayerHeight',

    /** Видео плейлиста, выключенные пользователем: string[]. */
    VIDEO_PLAYLIST_EXCLUDED: 'videoPlaylistExcluded',

    /** Режим воспроизведения плейлиста: VIDEO_PLAYLIST_MODES.* */
    VIDEO_PLAYLIST_MODE: 'videoPlaylistMode',

    /** Кеш превью YouTube: { [videoId]: dataURL }. */
    YT_THUMB_CACHE: 'ytThumbCache',

    /** Кеш названий YouTube-видео и каналов: { [videoId]: { title, author } }. */
    YT_TITLE_CACHE: 'ytTitleCache'
};

/** Допустимые значения THEME. */
const THEME = {
    DARK: 'dark',
    DARK_2: 'dark-2',
    LIGHT: 'light',
    AUTO: 'auto'
};

/** Допустимые значения FONT_SIZE. */
const FONT_SIZE = {
    SMALL: 'small',
    NORMAL: 'normal',
    LARGE: 'large'
};

/** Допустимые значения COLUMNS: 1..4 либо PARALLEL. */
const COLUMNS = {
    ONE: '1',
    TWO: '2',
    THREE: '3',
    FOUR: '4',
    /** Две колонки «оригинал | перевод» вместо числовых колонок. */
    PARALLEL: 'parallel'
};

/** Допустимые значения AUTHOR_SORT (выбираются в панели настроек). */
const SORT_AUTHORS = {
    NONE: 'none',
    ALPHABET: 'az',
    BIRTHDAY: 'birthday',
    POSTS_COUNT: 'len',
    RECENT: 'recent',
    /** По количеству закладок среди произведений автора. */
    BOOKMARKS_COUNT: 'bm'
};

/** Допустимые значения вида временной шкалы. */
const TIMELINE_VIEWS = {
    /** Гистограмма по годам. */
    HISTOGRAM: 'histogram',
    /** Прежние кружки с количеством произведений. */
    DOTS: 'dots'
};

/** Допустимые значения режима воспроизведения общего плейлиста YouTube. */
const VIDEO_PLAYLIST_MODES = {
    LINEAR: 'linear',
    REPEAT: 'repeat',
    RANDOM: 'random'
};

/** Значение по умолчанию для ключа, когда оно ещё не записано. */
const STORAGE_DEFAULTS = {
    THEME: THEME.LIGHT,
    FONT_SIZE: FONT_SIZE.NORMAL,
    COLUMNS: COLUMNS.ONE,
    AUTHOR_SORT: SORT_AUTHORS.ALPHABET,
    TIMELINE_VIEW: TIMELINE_VIEWS.HISTOGRAM,
    TIMELINE_START_YEAR: null,
    MEMORIZE_LEVEL: 1,
    QUIZ_TAGS: null,
    YT_VOLUME: 100,
    YT_PLAYER_WIDTH: null,
    YT_PLAYER_HEIGHT: null,
    VIDEO_PLAYLIST_MODE: VIDEO_PLAYLIST_MODES.LINEAR
};

/** Название и подзаголовок книги по умолчанию (прежние захардкоженные). */
const EPUB_DEFAULT_TITLE = 'Буквы по центру';
const EPUB_DEFAULT_SUBTITLE = 'Ещё буквы';
