/**
 * Проверка целостности библиотеки стихотворений.
 * Находит ошибки структуры и содержания, которые можно исправить через UI.
 */
class LibraryErrorScanner {
    constructor() {
        this.categories = {
            footnotes: 'Сноски',
            dates: 'Даты',
            content: 'Названия и тексты',
            structure: 'Структура',
            links: 'Ссылки и теги',
            duplicates: 'Дубликаты'
        };
    }

    /** Возвращает текст активной версии произведения. */
    getPostText(post) {
        if (post.contentHtml) {
            const doc = new DOMParser().parseFromString(post.contentHtml, 'text/html');
            return doc.body.textContent || '';
        }
        return String(post.content || '');
    }

    /** Запускает все проверки и возвращает список замечаний. */
    scan(data) {
        const issues = [];
        const authors = Array.isArray(data?.authors) ? data.authors : [];
        const seenAuthorIds = new Set();
        const seenPostIds = new Set();
        const authorIdSet = new Set(authors.map(author => author?.id).filter(Boolean));

        const addIssue = (severity, category, code, message, author, post = null) => {
            const authorName = [author?.lastName, author?.firstName, author?.surName].filter(Boolean).join(' ').trim();
            issues.push({
                severity,
                category,
                code,
                message,
                authorId: author?.id || '',
                authorName: authorName || 'Автор без имени',
                postId: post?.id || '',
                postTitle: String(post?.title || '').trim()
            });
        };

        if (!Array.isArray(data?.authors)) {
            addIssue('error', 'structure', 'authors-not-array', 'В библиотеке отсутствует список авторов в формате массива.', null);
            return issues;
        }
        if (!authors.length) {
            addIssue('error', 'structure', 'library-empty', 'Библиотека не содержит авторов и произведений.', null);
            return issues;
        }

        authors.forEach((author, authorIndex) => {
            if (!author || typeof author !== 'object' || Array.isArray(author)) {
                addIssue('error', 'structure', 'invalid-author', `Запись автора №${authorIndex + 1} имеет неверный формат.`, null);
                return;
            }

            const name = [author.lastName, author.firstName, author.surName].filter(Boolean).join(' ').trim();
            const nameParts = [author.lastName, author.firstName, author.surName].map(value => String(value || '').trim());
            if (!nameParts.some(Boolean)) {
                addIssue('error', 'content', 'author-name-missing', 'Не указаны имя, фамилия или псевдоним автора.', author);
            } else if (!nameParts[0] || !nameParts[1]) {
                addIssue('info', 'content', 'author-name-partial', 'Указаны не все поля ФИО.', author);
            }
            if (!author.id) {
                addIssue('error', 'structure', 'author-id-missing', 'У автора отсутствует ID.', author);
            } else if (seenAuthorIds.has(author.id)) {
                addIssue('error', 'structure', 'author-id-duplicate', `ID автора «${name || author.id}» повторяется в библиотеке.`, author);
            }
            if (author.id) seenAuthorIds.add(author.id);

            const birthYear = this.readYear(author.birthYear);
            const deathYear = this.readYear(author.deathYear);
            if (author.birthYear == null || author.birthYear === '') {
                addIssue('info', 'dates', 'author-birth-missing', 'Не указан год рождения автора.', author);
            } else if (birthYear === null) {
                addIssue('error', 'dates', 'author-birth-invalid', 'Год рождения автора должен быть целым числом.', author);
            }
            if (author.deathYear != null && author.deathYear !== '' && deathYear === null) {
                addIssue('error', 'dates', 'author-death-invalid', 'Год смерти автора должен быть целым числом.', author);
            }
            if (birthYear !== null && deathYear !== null && birthYear > deathYear) {
                addIssue('error', 'dates', 'author-life-range', `Год рождения (${birthYear}) позже года смерти (${deathYear}).`, author);
            } else if (birthYear !== null && deathYear !== null && deathYear - birthYear < 13) {
                addIssue('error', 'dates', 'author-life-too-short', `Между годами рождения и смерти только ${deathYear - birthYear} лет; минимальный срок жизни — 13 лет.`, author);
            }

            if (!Array.isArray(author.posts)) {
                addIssue('error', 'structure', 'posts-not-array', 'Список произведений автора имеет неверный формат.', author);
                return;
            }

            (author.posts || []).forEach((post, postIndex) => {
                if (!post || typeof post !== 'object' || Array.isArray(post)) {
                    addIssue('error', 'structure', 'invalid-post', `Запись произведения №${postIndex + 1} имеет неверный формат.`, author);
                    return;
                }

                if (!post.id) {
                    addIssue('error', 'structure', 'post-id-missing', 'У произведения отсутствует ID.', author, post);
                } else if (seenPostIds.has(post.id)) {
                    addIssue('error', 'structure', 'post-id-duplicate', `ID произведения «${post.title || post.id}» повторяется в библиотеке.`, author, post);
                }
                if (post.id) seenPostIds.add(post.id);

                if (!String(post.title || '').trim()) {
                    addIssue('error', 'content', 'title-missing', 'Не указано название произведения.', author, post);
                }

                const postText = this.getPostText(post);
                if (!postText.trim()) {
                    addIssue('error', 'content', 'text-missing', 'У произведения отсутствует текст.', author, post);
                }

                if (post.year == null || post.year === '') {
                    addIssue('warning', 'dates', 'post-year-missing', 'Не указан год произведения.', author, post);
                } else {
                    const postYear = this.readYear(post.year);
                    if (postYear === null) {
                        addIssue('error', 'dates', 'post-year-invalid', 'Год произведения должен быть целым числом.', author, post);
                    } else {
                        if (birthYear !== null && postYear < birthYear) {
                            addIssue('error', 'dates', 'post-before-birth', `Год произведения (${postYear}) раньше года рождения автора (${birthYear}).`, author, post);
                        } else if (birthYear !== null && postYear - birthYear <= 10) {
                            addIssue('error', 'dates', 'post-author-too-young', `К году произведения автору было ${postYear - birthYear} лет; произведение должно быть написано после 10-летнего возраста.`, author, post);
                        }
                        if (deathYear !== null && postYear > deathYear) {
                            addIssue('error', 'dates', 'post-after-death', `Год произведения (${postYear}) позже года смерти автора (${deathYear}).`, author, post);
                        }
                    }
                }

                // Произведение принадлежит автору по вложенности в author.posts.
                // post.authorId необязателен; если он сохранён, сверяем его с родителем.
                if (post.authorId != null && post.authorId !== '') {
                    if (!authorIdSet.has(post.authorId)) {
                        addIssue('error', 'structure', 'post-author-unknown', 'Произведение ссылается на отсутствующего автора.', author, post);
                    } else if (post.authorId !== author.id) {
                        addIssue('error', 'structure', 'post-author-mismatch', 'ID автора в произведении не совпадает с автором, в разделе которого оно хранится.', author, post);
                    }
                }

                this.scanFootnotes(post, `${post.epigraph || ''}\n${postText}`, author, addIssue);
                this.scanLinksAndTags(post, author, addIssue);

                if (typeof post.bookmarked !== 'undefined' && typeof post.bookmarked !== 'boolean') {
                    addIssue('error', 'structure', 'bookmark-invalid', 'Значение закладки должно быть true или false.', author, post);
                }
            });
        });

        if (data.meta && typeof data.meta === 'object') {
            const actualPostsCount = authors.reduce((count, author) => count + (Array.isArray(author?.posts) ? author.posts.length : 0), 0);
            if (data.meta.authorsCount != null && data.meta.authorsCount !== '' && Number.isFinite(Number(data.meta.authorsCount)) && Number(data.meta.authorsCount) !== authors.length) {
                addIssue('warning', 'structure', 'meta-author-count', `В метаданных указано авторов: ${data.meta.authorsCount}, фактически: ${authors.length}.`, null);
            }
            if (data.meta.postsCount != null && data.meta.postsCount !== '' && Number.isFinite(Number(data.meta.postsCount)) && Number(data.meta.postsCount) !== actualPostsCount) {
                addIssue('warning', 'structure', 'meta-post-count', `В метаданных указано произведений: ${data.meta.postsCount}, фактически: ${actualPostsCount}.`, null);
            }
        }

        return issues;
    }

    /** Формирует версию библиотеки, к которой привязывается кэш дублей. */
    getLibraryRevision(data) {
        const authors = Array.isArray(data?.authors) ? data.authors : [];
        const postsCount = authors.reduce((count, author) => count + (Array.isArray(author?.posts) ? author.posts.length : 0), 0);
        let localChange = '';
        try {
            localChange = localStorage.getItem(STORAGE_KEYS.LAST_CHANGE) || '';
        } catch {
            // Если хранилище браузера недоступно, используем метаданные файла.
        }

        const modifiedAt = data?.meta?.modifiedAt || data?.meta?.lastModified || '';
        if (!modifiedAt && !localChange) return null;
        return `${modifiedAt}|${localChange}|${authors.length}|${postsCount}`;
    }

    /** Читает сохранённый результат сравнения, если версия библиотеки совпадает. */
    readDuplicateCache(revision) {
        if (!revision) return null;
        try {
            const cached = JSON.parse(localStorage.getItem(STORAGE_KEYS.LIBRARY_DUPLICATE_CACHE) || 'null');
            return cached?.version === 1 && cached.revision === revision && Array.isArray(cached.issues)
                ? cached.issues
                : null;
        } catch {
            return null;
        }
    }

    /** Сохраняет поиск дублей для повторной проверки неизменённой библиотеки. */
    writeDuplicateCache(revision, issues) {
        if (!revision) return;
        try {
            localStorage.setItem(STORAGE_KEYS.LIBRARY_DUPLICATE_CACHE, JSON.stringify({ version: 1, revision, issues }));
        } catch {
            // Кэш необязателен: при его недоступности дубликаты будут найдены снова.
        }
    }

    /** Дополняет проверки целостности поиском похожих авторов и произведений. */
    async scanAsync(data, onProgress = () => {}) {
        const issues = this.scan(data);
        const revision = this.getLibraryRevision(data);
        const cachedDuplicates = this.readDuplicateCache(revision);
        if (cachedDuplicates) {
            onProgress(100);
            return issues.concat(cachedDuplicates);
        }

        const detector = new DuplicateDetector({ threshold: 0.90 });
        const duplicates = await detector.detectAsync(data, onProgress);
        const duplicateIssues = [];

        for (const pair of duplicates.authorDuplicates) {
            duplicateIssues.push({
                severity: 'warning',
                category: 'duplicates',
                code: 'author-duplicate-candidate',
                message: `Похожие авторы: «${pair.authorA.name}» и «${pair.authorB.name}» (сходство ${pair.similarityPercentage}%).`,
                authorId: pair.authorA.id,
                authorName: pair.authorA.name,
                relatedAuthorId: pair.authorB.id,
                relatedAuthorName: pair.authorB.name,
                postId: '',
                postTitle: ''
            });
        }

        for (const pair of duplicates.postDuplicates) {
            duplicateIssues.push({
                severity: 'warning',
                category: 'duplicates',
                code: 'post-duplicate-candidate',
                message: `Похожие произведения: «${pair.postA.title}» — ${pair.postA.authorName} и «${pair.postB.title}» — ${pair.postB.authorName} (сходство ${pair.similarityPercentage}%).`,
                authorId: pair.postA.authorId,
                authorName: pair.postA.authorName,
                postId: pair.postA.postId,
                postTitle: pair.postA.title,
                relatedAuthorId: pair.postB.authorId,
                relatedAuthorName: pair.postB.authorName,
                relatedPostId: pair.postB.postId,
                relatedPostTitle: pair.postB.title,
                isSameAuthor: pair.isSameAuthor
            });
        }

        this.writeDuplicateCache(revision, duplicateIssues);
        return issues.concat(duplicateIssues);
    }

    /** Преобразует год к целому числу; пустые и неверные значения возвращают null. */
    readYear(value) {
        if (value == null || value === '') return null;
        if (typeof value === 'string' && !value.trim()) return null;
        const number = Number(value);
        return Number.isInteger(number) ? number : null;
    }

    /** Проверяет ссылки между маркерами произведения и сносками. */
    scanFootnotes(post, text, author, addIssue) {
        const markers = new Set(Array.from(text.matchAll(/\[(\d+)\]/g), match => match[1]));
        const footnotes = post.footnotes;
        if (footnotes != null && (typeof footnotes !== 'object' || Array.isArray(footnotes))) {
            addIssue('error', 'footnotes', 'footnotes-invalid', 'Сноски должны храниться в виде объекта с номерами и текстом.', author, post);
        }
        const entries = footnotes && typeof footnotes === 'object' && !Array.isArray(footnotes)
            ? Object.entries(footnotes)
            : [];
        const validNumbers = new Set();
        const normalizedNumbers = new Set();

        for (const [number, noteText] of entries) {
            const normalized = Number(number);
            if (!/^\d+$/.test(number) || !Number.isInteger(normalized) || normalized < 1) {
                addIssue('error', 'footnotes', 'footnote-number-invalid', `Некорректный номер сноски «${number}».`, author, post);
                continue;
            }
            if (normalizedNumbers.has(normalized)) {
                addIssue('error', 'footnotes', 'footnote-number-duplicate', `Номер сноски ${normalized} записан в нескольких форматах.`, author, post);
            }
            normalizedNumbers.add(normalized);
            validNumbers.add(number);
            if (typeof noteText !== 'string' || !noteText.trim()) {
                addIssue('error', 'footnotes', 'footnote-text-missing', `У сноски [${number}] отсутствует текст.`, author, post);
            }
        }

        for (const number of markers) {
            if (!validNumbers.has(number)) {
                addIssue('error', 'footnotes', 'footnote-target-missing', `В тексте или эпиграфе есть маркер [${number}], но соответствующая сноска не создана.`, author, post);
            }
        }
        for (const number of validNumbers) {
            if (!markers.has(number)) {
                addIssue('warning', 'footnotes', 'footnote-unused', `Сноска [${number}] не используется в тексте или эпиграфе произведения.`, author, post);
            }
        }
    }

    /** Проверяет формат тегов и внешних ссылок. */
    scanLinksAndTags(post, author, addIssue) {
        if (post.tags != null && !Array.isArray(post.tags)) {
            addIssue('error', 'links', 'tags-invalid', 'Теги должны храниться в виде массива.', author, post);
        } else if (Array.isArray(post.tags)) {
            const seenTags = new Set();
            post.tags.forEach(tag => {
                const value = typeof tag === 'string' ? tag.trim() : '';
                if (!value) addIssue('warning', 'links', 'tag-empty', 'В списке тегов есть пустое или некорректное значение.', author, post);
                else if (seenTags.has(value.toLocaleLowerCase())) addIssue('warning', 'links', 'tag-duplicate', `Тег «${value}» указан несколько раз.`, author, post);
                seenTags.add(value.toLocaleLowerCase());
            });
        }

        if (post.links != null && !Array.isArray(post.links)) {
            addIssue('error', 'links', 'links-invalid', 'Ссылки должны храниться в виде массива.', author, post);
            return;
        }
        const seenUrls = new Set();
        (post.links || []).forEach((link, index) => {
            if (!link || typeof link !== 'object' || Array.isArray(link) || !String(link.url || '').trim()) {
                addIssue('error', 'links', 'link-url-missing', `У внешней ссылки №${index + 1} отсутствует адрес.`, author, post);
                return;
            }
            let parsedUrl;
            try {
                parsedUrl = new URL(link.url);
            } catch {
                addIssue('error', 'links', 'link-url-invalid', `Адрес ссылки «${link.url}» имеет неверный формат.`, author, post);
                return;
            }
            if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
                addIssue('error', 'links', 'link-protocol-invalid', `Ссылка должна использовать HTTP или HTTPS: «${link.url}».`, author, post);
            }
            const normalizedUrl = parsedUrl.href.toLocaleLowerCase();
            if (seenUrls.has(normalizedUrl)) addIssue('warning', 'links', 'link-duplicate', `Одинаковая ссылка «${link.url}» указана несколько раз.`, author, post);
            seenUrls.add(normalizedUrl);
        });
    }

    /** Рисует сводку и список замечаний в окне проверки. */
    renderResults(issues, activeFilter = 'all') {
        const filterEl = document.getElementById('libraryErrorFilters');
        const summaryEl = document.getElementById('libraryErrorsSummary');
        const listEl = document.getElementById('libraryErrorsList');
        const errorCount = issues.filter(issue => issue.severity === 'error').length;
        const warningCount = issues.filter(issue => issue.severity === 'warning').length;
        const infoCount = issues.filter(issue => issue.severity === 'info').length;
        summaryEl.innerHTML = `<div class="d-flex flex-wrap gap-2">
            <span class="badge bg-danger">Ошибок: ${errorCount}</span>
            <span class="badge bg-warning text-dark">Предупреждений: ${warningCount}</span>
            <span class="badge bg-secondary">Справочно: ${infoCount}</span>
            <span class="badge bg-light text-dark border">Всего: ${issues.length}</span>
        </div>`;

        const categoryCounts = {};
        for (const issue of issues) categoryCounts[issue.category] = (categoryCounts[issue.category] || 0) + 1;
        const filters = [{ id: 'all', label: 'Все', count: issues.length },
            ...Object.entries(this.categories).filter(([id]) => categoryCounts[id]).map(([id, label]) => ({ id, label, count: categoryCounts[id] }))];
        filterEl.innerHTML = filters.map(filter => `
            <button type="button" class="btn btn-sm ${activeFilter === filter.id ? 'btn-accent' : 'btn-outline-secondary'} library-error-filter" data-category="${escapeHtml(filter.id)}">
                ${escapeHtml(filter.label)} <span class="badge ${activeFilter === filter.id ? 'bg-light text-dark' : 'bg-secondary'}">${filter.count}</span>
            </button>`).join('');

        const visibleIssues = activeFilter === 'all' ? issues : issues.filter(issue => issue.category === activeFilter);
        if (!visibleIssues.length) {
            listEl.innerHTML = `<div class="alert alert-success m-0">${issues.length ? 'В этой категории замечаний нет.' : 'Ошибок и предупреждений не найдено.'}</div>`;
            return;
        }

        const severityLabels = { error: 'Ошибка', warning: 'Предупреждение', info: 'Справочно' };
        const severityClasses = { error: 'error', warning: 'warning', info: 'info' };
        listEl.innerHTML = visibleIssues.map(issue => {
            const openLink = (authorId, postId, label, bold = false) => {
                if (!authorId) return '';
                return `<button type="button" class="poem-link-badge library-error-open${bold ? ' fw-bold' : ''}" data-author-id="${escapeHtml(authorId)}" ${postId ? `data-post-id="${escapeHtml(postId)}"` : ''}>${escapeHtml(label)}</button>`;
            };
            const location = (authorId, authorName, postId, postTitle) => {
                if (!authorId) return escapeHtml(authorName || '');
                const authorLink = openLink(authorId, '', authorName || 'Автор без имени', true);
                const postLink = postId ? openLink(authorId, postId, postTitle || 'Произведение') : '';
                return `${authorLink}${postLink ? ` <span class="text-muted">·</span> ${postLink}` : ''}`;
            };
            const locations = [location(issue.authorId, issue.authorName, issue.postId, issue.postTitle)];
            if (issue.relatedAuthorId) locations.push(location(issue.relatedAuthorId, issue.relatedAuthorName, issue.relatedPostId, issue.relatedPostTitle));
            return `<article class="card shadow-sm border-0 library-error-card">
                <div class="card-body py-2 px-3">
                    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-1">
                        <span class="badge library-error-severity library-error-severity-${severityClasses[issue.severity]}">${severityLabels[issue.severity]}</span>
                        <small class="text-muted">${escapeHtml(this.categories[issue.category] || issue.category)}</small>
                    </div>
                    <div class="small">${escapeHtml(issue.message)}</div>
                    ${locations.some(Boolean) ? `<div class="small mt-1 d-flex flex-wrap align-items-center gap-2">${locations.map((item, index) => `${index ? '<span class="text-muted">↔</span>' : ''}<span>${item}</span>`).join('')}</div>` : ''}
                </div>
            </article>`;
        }).join('');
    }
}
