#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
    BACKUP_FILE_PATTERN,
    libraryPaths,
    fileExists,
    findLibrarySource,
    persistLibrary
} = require('./lib/library');
const { getYouTubeVideoInfo } = require('./lib/youtube-titles');

const PROJECT_ROOT = __dirname;
const LIBRARY_PATH = libraryPaths(PROJECT_ROOT).library;
const YT_TITLES_CACHE_PATH = path.join(PROJECT_ROOT, 'youtube_titles_cache.json');
const HOST = 'localhost';
const DISPLAY_HOST = 'localhost';
const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const MAX_BODY_SIZE = 32 * 1024 * 1024;
const STATIC_EXTENSIONS = new Set([
    '.html', '.css', '.js', '.svg', '.png', '.jpg', '.jpeg', '.webp',
    '.gif', '.ico', '.woff', '.woff2', '.ttf', '.otf'
]);
const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf'
};

let writeQueue = Promise.resolve();

function sendJson(response, statusCode, value) {
    const body = JSON.stringify(value);
    response.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body)
    });
    response.end(body);
}

function isLocalRequest(request) {
    const hostHeader = request.headers.host || '';
    const hostName = hostHeader.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
    if (hostName !== 'localhost' && hostName !== '127.0.0.1') return false;

    const origin = request.headers.origin;
    if (!origin) return true;

    try {
        const parsedOrigin = new URL(origin);
        return parsedOrigin.protocol === 'http:' && parsedOrigin.host.toLowerCase() === hostHeader.toLowerCase();
    } catch {
        return false;
    }
}

async function readRequestJson(request) {
    let size = 0;
    const chunks = [];
    for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_BODY_SIZE) {
            const error = new Error('Файл библиотеки слишком большой.');
            error.statusCode = 413;
            throw error;
        }
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function handleApi(request, response, pathname) {
    if (!isLocalRequest(request)) {
        sendJson(response, 403, { error: 'Доступ разрешён только с локального адреса.' });
        return;
    }

    if (pathname === '/api/status' && request.method === 'GET') {
        sendJson(response, 200, {
            storage: 'project-json',
            file: 'poetic_shelf_data.json',
            initialized: await fileExists(LIBRARY_PATH)
        });
        return;
    }

    if (pathname === '/api/youtube-title' && request.method === 'GET') {
        const videoId = new URL(request.url, `http://${request.headers.host || DISPLAY_HOST}`)
            .searchParams.get('videoId');
        const result = await getYouTubeVideoInfo(videoId, { cachePath: YT_TITLES_CACHE_PATH });
        if (result.error) {
            sendJson(response, result.status || 502, { error: result.error });
            return;
        }
        sendJson(response, 200, result);
        return;
    }

    if (pathname === '/api/library' && request.method === 'GET') {
        try {
            const source = await findLibrarySource(PROJECT_ROOT);
            sendJson(response, 200, { data: source.data, source: source.source });
        } catch (error) {
            console.error(`Ошибка чтения библиотеки: ${error.message}`);
            sendJson(response, 500, { error: 'Не удалось прочитать файл библиотеки.' });
        }
        return;
    }

    if (pathname === '/api/library' && request.method === 'PUT') {
        try {
            const body = await readRequestJson(request);
            const task = writeQueue.catch(() => {}).then(() =>
                persistLibrary(PROJECT_ROOT, body.data ?? body, { modifiedBy: 'user' })
            );
            writeQueue = task.catch(() => {});
            const data = await task;
            sendJson(response, 200, { ok: true, file: 'poetic_shelf_data.json', data });
        } catch (error) {
            console.error(`Ошибка записи библиотеки: ${error.message}`);
            sendJson(response, error.statusCode || 400, {
                error: error.statusCode === 413 ? error.message : 'Не удалось сохранить файл библиотеки.'
            });
        }
        return;
    }

    sendJson(response, 404, { error: 'Маршрут API не найден.' });
}

function resolveStaticPath(pathname) {
    let decodedPath;
    try {
        decodedPath = decodeURIComponent(pathname);
    } catch {
        return null;
    }

    if (decodedPath.includes('\\') || decodedPath.includes('\0')) return null;
    if (decodedPath === '/') decodedPath = '/index.html';

    const relativePath = decodedPath.replace(/^\/+/, '');
    const filePath = path.resolve(PROJECT_ROOT, relativePath);
    if (filePath !== PROJECT_ROOT && !filePath.startsWith(PROJECT_ROOT + path.sep)) return null;

    const baseName = path.basename(filePath).toLowerCase();
    if (
        baseName === 'poetic_shelf_data.json' ||
        baseName === 'poetic_shelf_data.previous.json' ||
        BACKUP_FILE_PATTERN.test(baseName) ||
        baseName === 'mcp-server.js' ||
        baseName === 'mcp_server.log'
    ) return null;

    if (baseName === 'example.json') return filePath;
    if (!STATIC_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return null;
    return filePath;
}

async function serveStatic(request, response, pathname) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD' });
        response.end('Method not allowed');
        return;
    }

    const filePath = resolveStaticPath(pathname);
    if (!filePath) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Not found');
        return;
    }

    try {
        const stat = await fs.stat(filePath);
        if (!stat.isFile()) throw new Error('Not a file');
        const contents = await fs.readFile(filePath);
        response.writeHead(200, {
            'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
            'Content-Length': contents.length,
            'Cache-Control': 'no-cache'
        });
        response.end(request.method === 'HEAD' ? undefined : contents);
    } catch {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Not found');
    }
}

function openBrowser(url) {
    let command;
    let args;
    if (process.platform === 'win32') {
        command = 'cmd.exe';
        args = ['/c', 'start', '', url];
    } else if (process.platform === 'darwin') {
        command = 'open';
        args = [url];
    } else {
        command = 'xdg-open';
        args = [url];
    }

    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', error => console.warn(`Не удалось открыть браузер автоматически: ${error.message}`));
    child.unref();
}

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    console.error('Переменная PORT должна содержать число от 1 до 65535.');
    process.exit(1);
}

const server = http.createServer((request, response) => {
    handleRequest(request, response).catch(error => {
        console.error(`Ошибка обработки запроса: ${error.message}`);
        if (response.headersSent) {
            response.destroy();
            return;
        }
        sendJson(response, 500, { error: 'Внутренняя ошибка локального сервера.' });
    });
});

async function handleRequest(request, response) {
    let pathname;
    try {
        pathname = new URL(request.url, `http://${request.headers.host || DISPLAY_HOST}`).pathname;
    } catch {
        response.writeHead(400);
        response.end('Bad request');
        return;
    }

    if (pathname.startsWith('/api/')) {
        await handleApi(request, response, pathname);
        return;
    }
    await serveStatic(request, response, pathname);
}

server.on('error', error => {
    if (error.code === 'EADDRINUSE') {
        console.error(`Порт ${PORT} уже занят. Закройте другой локальный сервер или задайте PORT, например PORT=3001.`);
        process.exitCode = 1;
        return;
    }
    console.error(`Не удалось запустить сервер: ${error.message}`);
    process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
    const url = `http://${DISPLAY_HOST}:${PORT}/`;
    console.log(`Поэтическая Полка: ${url}`);
    console.log(`Файл библиотеки: ${LIBRARY_PATH}`);
    console.log('Оставьте это окно открытым, пока пользуетесь приложением. Для остановки нажмите Ctrl+C.');
    if (process.argv.includes('--open')) openBrowser(url);
});
