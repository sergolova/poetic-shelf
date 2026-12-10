'use strict';

/**
 * Общая логика хранения библиотеки для Node-сервера и MCP-сервера.
 *
 * Оба сервера работают с одним и тем же набором файлов:
 * - poetic_shelf_data.json — основной файл;
 * - poetic_shelf_data.previous.json — точка отката на одну правку назад;
 * - poetic_shelf_backup_YYYY-MM-DD.json — дневной снимок состояния до изменений.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MAIN_LIBRARY_FILENAME = 'poetic_shelf_data.json';
const PREVIOUS_LIBRARY_FILENAME = 'poetic_shelf_data.previous.json';
const BACKUP_FILE_PATTERN = /^poetic_shelf_backup_.*\.json$/i;
// Имя содержит дату, а у ручных снимков ещё и время: YYYY-MM-DD_HHMMSSmmm.
const BACKUP_DATE_PATTERN = /^poetic_shelf_backup_(\d{4}-\d{2}-\d{2})(?:_\d+)?\.json$/i;
// Датированные снимки старше этого срока удаляются при сохранении.
const BACKUP_RETENTION_DAYS = 14;

/** Возвращает пути к файлам библиотеки внутри каталога проекта. */
function libraryPaths(projectRoot) {
    return {
        projectRoot,
        library: path.join(projectRoot, MAIN_LIBRARY_FILENAME),
        previous: path.join(projectRoot, PREVIOUS_LIBRARY_FILENAME)
    };
}

/** Пустая библиотека для случая, когда данных ещё нет. */
function emptyLibrary() {
    return {
        meta: {
            appName: 'Поэтическая Полка',
            version: '1.0',
            createdAt: new Date().toISOString()
        },
        authors: []
    };
}

/** Приводит произвольную структуру к виду { meta?, authors }. */
function normalizeLibrary(value) {
    const candidate = Array.isArray(value)
        ? { authors: value }
        : (value?.data && !Array.isArray(value.authors) ? value.data : value);

    if (!candidate || !Array.isArray(candidate.authors)) {
        throw new Error('JSON должен содержать массив authors.');
    }

    return {
        ...(candidate.meta && typeof candidate.meta === 'object' ? { meta: candidate.meta } : {}),
        authors: candidate.authors
    };
}

/**
 * Обновляет meta перед сохранением.
 *
 * @param {object} library Библиотека в любой поддерживаемой форме.
 * @param {{ modifiedBy?: string }} options Кто сохраняет: 'user' или 'agent'.
 * @returns {object} Новая библиотека с обновлённым meta.
 */
function updateMetadata(library, { modifiedBy = 'user' } = {}) {
    const data = JSON.parse(JSON.stringify(normalizeLibrary(library)));
    const now = new Date().toISOString();
    data.meta = {
        appName: data.meta?.appName || 'Поэтическая Полка',
        version: data.meta?.version || '1.0',
        createdAt: data.meta?.createdAt || now,
        ...data.meta,
        modifiedAt: now,
        modifiedBy,
        authorsCount: data.authors.length,
        postsCount: data.authors.reduce((count, author) => count + (author.posts?.length || 0), 0)
    };
    return data;
}

/** Сериализует библиотеку так же, как её ожидает веб-приложение. */
function encodeLibrary(library) {
    return JSON.stringify(library, null, 2) + '\n';
}

/** Возвращает дату в формате YYYY-MM-DD по локальному времени. */
function localDateStamp(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/** Возвращает дату на указанное число дней раньше, тоже в формате YYYY-MM-DD. */
function dateStampDaysAgo(days, now = new Date()) {
    const date = new Date(now);
    date.setDate(date.getDate() - days);
    return localDateStamp(date);
}

/** Время для имени ручного снимка: HHMMSSmmm по локальному времени. */
function localTimeStamp(date = new Date()) {
    const pad = (value, length = 2) => String(value).padStart(length, '0');
    return `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}${pad(date.getMilliseconds(), 3)}`;
}

/** Атомарно заменяет файл через временный файл в том же каталоге. */
async function atomicWrite(filePath, contents) {
    const temporaryPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
        await fs.writeFile(temporaryPath, contents, { encoding: 'utf8', flag: 'wx' });
        await fs.rename(temporaryPath, filePath);
    } catch (error) {
        await fs.rm(temporaryPath, { force: true }).catch(() => {});
        throw error;
    }
}

/** Читает и нормализует файл библиотеки. */
async function readLibraryFile(filePath) {
    const contents = await fs.readFile(filePath, 'utf8');
    return normalizeLibrary(JSON.parse(contents));
}

/** Проверяет существование файла без исключения. */
async function fileExists(filePath) {
    try {
        await fs.access(filePath);
        return true;
    } catch {
        return false;
    }
}

/**
 * Находит источник библиотеки в порядке приоритета:
 * основной файл → предыдущая версия → самый свежий исправный бэкап → data.json.
 *
 * @param {string} projectRoot Каталог проекта.
 * @returns {Promise<{data: object, source: string, filePath: string|null}>}
 */
async function findLibrarySource(projectRoot) {
    const paths = libraryPaths(projectRoot);

    if (await fileExists(paths.library)) {
        try {
            return {
                data: await readLibraryFile(paths.library),
                source: 'project-file',
                filePath: paths.library
            };
        } catch (error) {
            console.warn(`Основной файл библиотеки повреждён, ищу бэкап: ${error.message}`);
        }
    }

    // Предыдущая версия свежее дневного снимка, поэтому проверяем её первой.
    if (await fileExists(paths.previous)) {
        try {
            return {
                data: await readLibraryFile(paths.previous),
                source: 'previous-version',
                filePath: paths.previous
            };
        } catch (error) {
            console.warn(`Предыдущая версия библиотеки повреждена: ${error.message}`);
        }
    }

    let backupNames = [];
    try {
        backupNames = await fs.readdir(projectRoot);
    } catch (error) {
        console.warn(`Не удалось прочитать каталог проекта: ${error.message}`);
    }

    const backupsByDate = (await Promise.all(
        backupNames
            .filter(name => BACKUP_FILE_PATTERN.test(name))
            .map(async name => {
                const filePath = path.join(projectRoot, name);
                try {
                    return { filePath, modifiedAt: (await fs.stat(filePath)).mtimeMs };
                } catch {
                    // Файл могли удалить между readdir и stat — пропускаем.
                    return null;
                }
            })
    )).filter(Boolean);
    backupsByDate.sort((a, b) => b.modifiedAt - a.modifiedAt);

    for (const backup of backupsByDate) {
        try {
            return {
                data: await readLibraryFile(backup.filePath),
                source: 'legacy-backup',
                filePath: backup.filePath
            };
        } catch {
            // Если последний бэкап повреждён, пробуем следующий.
        }
    }

    const legacyPath = path.join(projectRoot, 'data.json');
    try {
        return {
            data: await readLibraryFile(legacyPath),
            source: 'data-json',
            filePath: legacyPath
        };
    } catch (error) {
        if (error.code !== 'ENOENT') {
            console.warn(`Не удалось загрузить data.json: ${error.message}`);
        }
    }

    return { data: emptyLibrary(), source: 'empty', filePath: null };
}

/**
 * Создаёт дневной снимок основного файла при первой записи за день.
 * Снимок хранит состояние ДО изменений этого дня.
 */
async function makeDailySnapshot(projectRoot) {
    const { library } = libraryPaths(projectRoot);
    if (!(await fileExists(library))) return;

    const snapshotPath = path.join(projectRoot, `poetic_shelf_backup_${localDateStamp()}.json`);
    if (await fileExists(snapshotPath)) return;

    let existingContents;
    try {
        existingContents = await fs.readFile(library, 'utf8');
        normalizeLibrary(JSON.parse(existingContents));
    } catch {
        // Не сохраняем повреждённый основной файл поверх исправного бэкапа.
        return;
    }
    await atomicWrite(snapshotPath, existingContents);
}

/**
 * Сохраняет текущее содержимое основного файла как точку отката
 * на одну правку назад. Перезаписывается при каждом сохранении.
 */
async function savePreviousVersion(projectRoot) {
    const paths = libraryPaths(projectRoot);
    if (!(await fileExists(paths.library))) return;

    try {
        const contents = await fs.readFile(paths.library, 'utf8');
        // Копируем только заведомо валидный файл, чтобы не размножать порчу.
        normalizeLibrary(JSON.parse(contents));
        await atomicWrite(paths.previous, contents);
    } catch (error) {
        console.warn(`Не удалось обновить предыдущую версию библиотеки: ${error.message}`);
    }
}

/**
 * Создаёт внеплановый снимок основного файла с временем в имени.
 * В отличие от дневного снимка не перезаписывает чужие копии за день
 * и не трогает точку отката `previous`.
 *
 * @param {string} projectRoot Каталог проекта.
 * @returns {Promise<{filePath: string, fileName: string}>}
 */
async function createSnapshot(projectRoot) {
    const { library } = libraryPaths(projectRoot);
    if (!(await fileExists(library))) {
        throw new Error('Основной файл библиотеки не найден.');
    }

    const contents = await fs.readFile(library, 'utf8');
    // Снимок делается только с заведомо исправного файла.
    normalizeLibrary(JSON.parse(contents));

    const now = new Date();
    const baseName = `poetic_shelf_backup_${localDateStamp(now)}_${localTimeStamp(now)}`;
    let fileName = `${baseName}.json`;
    let snapshotPath = path.join(projectRoot, fileName);
    let counter = 1;
    while (await fileExists(snapshotPath)) {
        fileName = `${baseName}_${counter}.json`;
        snapshotPath = path.join(projectRoot, fileName);
        counter += 1;
    }

    await atomicWrite(snapshotPath, contents);
    await pruneOldBackups(projectRoot);
    return { filePath: snapshotPath, fileName };
}

/**
 * Удаляет датированные бэкапы, которые старше срока хранения.
 *
 * @param {string} projectRoot Каталог проекта.
 * @param {number} retentionDays Срок хранения в днях.
 * @returns {Promise<number>} Количество удалённых файлов.
 */
async function pruneOldBackups(projectRoot, retentionDays = BACKUP_RETENTION_DAYS) {
    const cutoff = dateStampDaysAgo(retentionDays);
    let names;
    try {
        names = await fs.readdir(projectRoot);
    } catch (error) {
        console.warn(`Не удалось проверить старые бэкапы: ${error.message}`);
        return 0;
    }

    const oldPaths = names
        .map(name => ({ name, match: BACKUP_DATE_PATTERN.exec(name) }))
        .filter(({ match }) => match && match[1] < cutoff)
        .map(({ name }) => path.join(projectRoot, name));
    if (oldPaths.length === 0) return 0;

    let removed = 0;
    for (const filePath of oldPaths) {
        try {
            await fs.rm(filePath, { force: true });
            removed += 1;
        } catch (error) {
            console.warn(`Не удалось удалить старый бэкап ${path.basename(filePath)}: ${error.message}`);
        }
    }
    if (removed > 0) {
        // Пишем в STDERR: STDOUT MCP-сервера занят JSON-RPC.
        console.error(`Удалено старых бэкапов: ${removed} (старше ${retentionDays} дней).`);
    }
    return removed;
}

/**
 * Сохраняет библиотеку: снимки старого состояния, затем атомарная замена
 * основного файла и чистка бэкапов старше срока хранения.
 *
 * @param {string} projectRoot Каталог проекта.
 * @param {object} input Данные библиотеки в любой поддерживаемой форме.
 * @param {{ modifiedBy?: string }} options Кто сохраняет: 'user' или 'agent'.
 * @returns {Promise<object>} Сохранённая библиотека с обновлённым meta.
 */
async function persistLibrary(projectRoot, input, options = {}) {
    const data = updateMetadata(input, options);
    const serialized = encodeLibrary(data);

    // Порядок важен: сначала фиксируем снимки старого состояния,
    // затем атомарно заменяем основной файл.
    await makeDailySnapshot(projectRoot);
    await savePreviousVersion(projectRoot);
    await atomicWrite(libraryPaths(projectRoot).library, serialized);
    await pruneOldBackups(projectRoot);
    return data;
}

module.exports = {
    MAIN_LIBRARY_FILENAME,
    PREVIOUS_LIBRARY_FILENAME,
    BACKUP_FILE_PATTERN,
    BACKUP_RETENTION_DAYS,
    libraryPaths,
    emptyLibrary,
    normalizeLibrary,
    updateMetadata,
    encodeLibrary,
    localDateStamp,
    dateStampDaysAgo,
    localTimeStamp,
    atomicWrite,
    readLibraryFile,
    fileExists,
    findLibrarySource,
    makeDailySnapshot,
    createSnapshot,
    savePreviousVersion,
    pruneOldBackups,
    persistLibrary
};
