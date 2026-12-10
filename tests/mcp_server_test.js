'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const MCP_SERVER = path.join(PROJECT_ROOT, 'mcp-server.js');

/** Создаёт временный каталог проекта для одного теста. */
async function makeTempProject(t) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'poetic-shelf-mcp-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    return dir;
}

/** Запускает MCP-сервер, отправляет запросы и собирает JSON-RPC ответы. */
function runMcp(projectDir, requests) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [MCP_SERVER, projectDir], {
            stdio: ['pipe', 'pipe', 'pipe']
        });

        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', code => {
            try {
                const lines = stdout
                    .split('\n')
                    .map(line => line.trim())
                    .filter(Boolean)
                    .map(line => JSON.parse(line));
                resolve({ code, lines, stdout, stderr });
            } catch (error) {
                reject(new Error(`STDOUT содержит не JSON-RPC: ${stdout}\n${error.message}`));
            }
        });

        for (const request of requests) {
            child.stdin.write(JSON.stringify(request) + '\n');
        }
        child.stdin.end();
    });
}

/** Возвращает дату YYYY-MM-DD по локальному времени со сдвигом в днях. */
function dateStamp(daysAgo) {
    const date = new Date();
    date.setDate(date.getDate() - daysAgo);
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const INITIAL_LIBRARY = {
    meta: {
        appName: 'Поэтическая Полка',
        version: '1.0',
        createdAt: '2020-01-01T00:00:00.000Z'
    },
    authors: [
        {
            id: 'author_1',
            lastName: 'Старый',
            firstName: '',
            surName: '',
            birthYear: null,
            deathYear: null,
            photo: '',
            posts: []
        }
    ]
};

test('MCP: initialize и tools/list отдают протокол и все инструменты', async t => {
    const dir = await makeTempProject(t);

    const { code, lines, stderr } = await runMcp(dir, [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
    ]);

    assert.equal(code, 0, stderr);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].result.protocolVersion, '2024-11-05');
    assert.equal(lines[1].result.tools.length, 19);
    assert.deepEqual(
        lines[1].result.tools.map(tool => tool.name).sort(),
        [
            'add_author', 'add_poem', 'append_translation', 'create_backup',
            'delete_author', 'delete_poem', 'find_duplicates', 'get_author',
            'get_library_stats', 'get_poem', 'list_authors', 'list_bookmarked',
            'list_tags', 'search_poems', 'set_bookmark', 'update_author',
            'update_poem', 'update_tags', 'validate_library'
        ]
    );
});

test('MCP: add_author и add_poem сохраняют данные, previous и дневной бэкап', async t => {
    const dir = await makeTempProject(t);
    await fsp.writeFile(path.join(dir, 'poetic_shelf_data.json'), JSON.stringify(INITIAL_LIBRARY, null, 2));
    await fsp.writeFile(path.join(dir, 'poetic_shelf_backup_2000-01-01.json'), '{"authors":[]}');
    await fsp.writeFile(path.join(dir, `poetic_shelf_backup_${dateStamp(1)}.json`), '{"authors":[]}');

    const { code, lines, stderr } = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'add_author', arguments: { lastName: 'Новый' } }
        },
        {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
                name: 'add_poem',
                arguments: {
                    author_query: 'Новый',
                    title: 'Стихотворение',
                    content: 'Секретный текст произведения'
                }
            }
        }
    ]);

    assert.equal(code, 0, stderr);

    const main = JSON.parse(await fsp.readFile(path.join(dir, 'poetic_shelf_data.json'), 'utf8'));
    assert.equal(main.authors.length, 2);
    assert.equal(main.authors[1].lastName, 'Новый');
    assert.equal(main.authors[1].posts.length, 1);
    assert.equal(main.meta.modifiedBy, 'agent');

    const previous = JSON.parse(await fsp.readFile(path.join(dir, 'poetic_shelf_data.previous.json'), 'utf8'));
    assert.equal(previous.authors.length, 2);
    assert.equal(previous.authors[1].posts.length, 0);

    const dailyName = `poetic_shelf_backup_${dateStamp(0)}.json`;
    const daily = JSON.parse(await fsp.readFile(path.join(dir, dailyName), 'utf8'));
    assert.equal(daily.authors.length, 1, 'дневной снимок хранит состояние до изменений дня');

    await assert.rejects(fsp.access(path.join(dir, 'poetic_shelf_backup_2000-01-01.json')));
    await fsp.access(path.join(dir, `poetic_shelf_backup_${dateStamp(1)}.json`));

    // В лог не должен попадать текст произведения.
    const log = await fsp.readFile(path.join(dir, 'mcp_server.log'), 'utf8');
    assert.equal(log.includes('Секретный текст произведения'), false);
});

test('MCP: get_poem и search_poems находят добавленное произведение', async t => {
    const dir = await makeTempProject(t);
    await fsp.writeFile(path.join(dir, 'poetic_shelf_data.json'), JSON.stringify(INITIAL_LIBRARY, null, 2));

    const { lines, stderr } = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
                name: 'add_poem',
                arguments: { author_query: 'Старый', title: 'Ищу строку', content: 'уникальная строка' }
            }
        },
        {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'search_poems', arguments: { query: 'уникальная' } }
        }
    ]);

    assert.equal(lines[0].result.content[0].text.includes('success'), true, stderr);
    const postId = JSON.parse(lines[0].result.content[0].text).post_id;
    const search = JSON.parse(lines[1].result.content[0].text);
    assert.equal(search.total, 1);
    assert.equal(search.items[0].post_id, postId);

    const poem = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'get_poem', arguments: { post_id: postId } }
        }
    ]);
    const found = JSON.parse(poem.lines[0].result.content[0].text);
    assert.equal(found.title, 'Ищу строку');
    assert.equal(found.author_name, 'Старый');
});

test('MCP: при повреждённом основном файле читает previous', async t => {
    const dir = await makeTempProject(t);
    await fsp.writeFile(path.join(dir, 'poetic_shelf_data.json'), '{ broken json');
    await fsp.writeFile(
        path.join(dir, 'poetic_shelf_data.previous.json'),
        JSON.stringify({
            authors: [{ id: 'author_prev', lastName: 'Предыдущий', firstName: '', posts: [] }]
        })
    );

    const { lines, stderr } = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'list_authors', arguments: {} }
        }
    ]);

    const authors = JSON.parse(lines[0].result.content[0].text);
    assert.equal(authors.length, 1, stderr);
    assert.equal(authors[0].name, 'Предыдущий');
});

/* ==========================================================================
   Расширенные инструменты
   ========================================================================== */

const RICH_LIBRARY = {
    meta: {
        appName: 'Поэтическая Полка',
        version: '1.0',
        createdAt: '2020-01-01T00:00:00.000Z'
    },
    authors: [
        {
            id: 'author_a',
            lastName: 'Пушкин',
            firstName: 'Александр',
            surName: '',
            birthYear: 1799,
            deathYear: 1837,
            photo: '',
            posts: [
                {
                    id: 'post_a1',
                    authorId: 'author_a',
                    title: 'Зима',
                    content: 'Мороз и солнце день чудесный',
                    year: 1829,
                    note: 'утро',
                    links: [],
                    tags: ['природа'],
                    bookmarked: true
                },
                {
                    id: 'post_a2',
                    authorId: 'author_a',
                    title: 'HTML',
                    content: '',
                    contentHtml: '<p>Строка <b>в</b> html</p>',
                    year: 1830,
                    note: '',
                    links: [{ title: 'источник', url: 'https://example.com' }],
                    tags: []
                }
            ]
        },
        {
            id: 'author_b',
            lastName: 'Пушкин',
            firstName: 'Александр',
            surName: '',
            birthYear: null,
            deathYear: null,
            photo: '',
            posts: [
                {
                    id: 'post_b1',
                    authorId: 'author_b',
                    title: 'Дубль',
                    content: 'Мороз и солнце день чудесный',
                    year: 1829,
                    note: '',
                    links: [],
                    tags: ['природа']
                }
            ]
        },
        {
            id: 'author_c',
            lastName: 'Тютчев',
            firstName: 'Фёдор',
            surName: 'Иванович',
            birthYear: 1803,
            deathYear: 1873,
            photo: '',
            posts: [
                {
                    id: 'post_c1',
                    authorId: 'author_c',
                    title: 'Весна',
                    content: 'Весна идёт весна дорогу',
                    year: 1830,
                    note: '',
                    links: [],
                    tags: ['природа', 'весна']
                }
            ]
        }
    ]
};

/** Записывает библиотеку во временный каталог. */
async function writeLibrary(dir, library = RICH_LIBRARY) {
    await fsp.writeFile(path.join(dir, 'poetic_shelf_data.json'), JSON.stringify(library, null, 2));
}

/** Достаёт данные из успешного ответа инструмента. */
function parseResult(line) {
    assert.ok(line.result, `Ожидался result, получено: ${JSON.stringify(line)}`);
    return JSON.parse(line.result.content[0].text);
}

/** Читает основной файл временного проекта. */
async function readLibrary(dir) {
    return JSON.parse(await fsp.readFile(path.join(dir, 'poetic_shelf_data.json'), 'utf8'));
}

test('MCP: статистика, теги и закладки считают данные', async t => {
    const dir = await makeTempProject(t);
    await writeLibrary(dir);

    const { lines, stderr } = await runMcp(dir, [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_library_stats', arguments: {} } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_tags', arguments: {} } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_bookmarked', arguments: {} } }
    ]);

    assert.equal(lines.length, 3, stderr);
    const stats = parseResult(lines[0]);
    assert.equal(stats.counts.authors, 3);
    assert.equal(stats.counts.posts, 4);
    assert.equal(stats.counts.unique_tags, 2);
    assert.equal(stats.counts.tagged_posts, 3);
    assert.equal(stats.counts.untagged_posts, 1);
    assert.equal(stats.counts.bookmarked_posts, 1);
    assert.equal(stats.counts.posts_with_html, 1);
    assert.deepEqual(stats.years, { from: 1829, to: 1830 });
    assert.equal(stats.top_tags[0].tag, 'природа');
    assert.equal(stats.top_tags[0].count, 3);

    const tags = parseResult(lines[1]);
    assert.deepEqual(tags.tags, [
        { tag: 'весна', count: 1 },
        { tag: 'природа', count: 3 }
    ]);
    assert.equal(tags.without_tags, 1);
    assert.equal(tags.total_posts, 4);

    const bookmarked = parseResult(lines[2]);
    assert.equal(bookmarked.total, 1);
    assert.equal(bookmarked.items[0].post_id, 'post_a1');
});

test('MCP: search_poems ищет по заметке, HTML, тегу, закладке и годам', async t => {
    const dir = await makeTempProject(t);
    await writeLibrary(dir);

    const cases = [
        { arguments: { query: 'утро' }, expected: ['post_a1'] },
        { arguments: { query: 'Строка' }, expected: ['post_a2'] },
        { arguments: { tag: 'весна' }, expected: ['post_c1'] },
        { arguments: { bookmarked: true }, expected: ['post_a1'] },
        { arguments: { year_from: 1830 }, expected: ['post_a2', 'post_c1'] },
        { arguments: { tag: '__without_tags__' }, expected: ['post_a2'] },
        { arguments: { author: 'Тютчев' }, expected: ['post_c1'] }
    ];

    const requests = cases.map((item, index) => ({
        jsonrpc: '2.0',
        id: index + 1,
        method: 'tools/call',
        params: { name: 'search_poems', arguments: item.arguments }
    }));
    requests.push({
        jsonrpc: '2.0',
        id: 50,
        method: 'tools/call',
        params: { name: 'search_poems', arguments: { limit: 2, offset: 2 } }
    });

    const { lines, stderr } = await runMcp(dir, requests);
    assert.equal(lines.length, requests.length, stderr);

    cases.forEach((item, index) => {
        const result = parseResult(lines[index]);
        assert.equal(result.total, item.expected.length, JSON.stringify(item.arguments));
        assert.deepEqual(result.items.map(post => post.post_id), item.expected, JSON.stringify(item.arguments));
    });

    const page = parseResult(lines[cases.length]);
    assert.equal(page.total, 4);
    assert.equal(page.items.length, 2);
    assert.equal(page.offset, 2);
});

test('MCP: get_author находит автора и сообщает о неоднозначности', async t => {
    const dir = await makeTempProject(t);
    await writeLibrary(dir);

    const { lines, stderr } = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'get_author', arguments: { author_query: 'Тютчев' } }
        },
        {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'get_author', arguments: { author_query: 'Пушкин' } }
        },
        {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'get_author', arguments: { author_id: 'author_a', include_posts: false } }
        }
    ]);

    const author = parseResult(lines[0]);
    assert.equal(author.full_name, 'Тютчев Фёдор Иванович', stderr);
    assert.equal(author.posts_count, 1);
    assert.equal(author.posts[0].post_id, 'post_c1');

    assert.equal(lines[1].error.code, 409);
    assert.match(lines[1].error.message, /author_a/);

    const shortProfile = parseResult(lines[2]);
    assert.equal(shortProfile.full_name, 'Пушкин Александр');
    assert.equal(shortProfile.posts, undefined);
});

test('MCP: update_author меняет поля и проверяет значения', async t => {
    const dir = await makeTempProject(t);
    await writeLibrary(dir);

    const { lines, stderr } = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
                name: 'update_author',
                arguments: { author_query: 'Тютчев', birthYear: 1804, firstName: 'Фёдор' }
            }
        },
        {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'update_author', arguments: { author_query: 'Тютчев', lastName: '' } }
        }
    ]);

    const updated = parseResult(lines[0]);
    assert.equal(updated.birth_year, 1804, stderr);
    assert.deepEqual(updated.updated_fields.sort(), ['birthYear', 'firstName']);

    const main = await readLibrary(dir);
    assert.equal(main.authors[2].birthYear, 1804);

    assert.equal(lines[1].error.code, -32602);
});

test('MCP: update_poem переключает HTML и простой текст', async t => {
    const dir = await makeTempProject(t);
    await writeLibrary(dir);

    const toPlain = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
                name: 'update_poem',
                arguments: { post_id: 'post_a2', content: 'простой текст', tags: ['#новый'], year: null }
            }
        }
    ]);

    const plainResult = parseResult(toPlain.lines[0]);
    assert.equal(plainResult.has_html, false, toPlain.stderr);
    let main = await readLibrary(dir);
    let post = main.authors[0].posts[1];
    assert.equal(post.content, 'простой текст');
    assert.equal(post.contentHtml, undefined);
    assert.deepEqual(post.tags, ['новый']);
    assert.equal(post.year, null);

    const toHtml = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
                name: 'update_poem',
                arguments: { post_id: 'post_a2', content_html: '<p>Новый <i>HTML</i></p>' }
            }
        }
    ]);

    assert.equal(parseResult(toHtml.lines[0]).has_html, true, toHtml.stderr);
    main = await readLibrary(dir);
    post = main.authors[0].posts[1];
    assert.equal(post.contentHtml, '<p>Новый <i>HTML</i></p>');
    assert.equal(post.content, 'Новый HTML');

    const invalid = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'update_poem', arguments: { post_id: 'post_a2' } }
        }
    ]);
    assert.equal(invalid.lines[0].error.code, -32602);
});

test('MCP: update_tags и set_bookmark меняют только нужные поля', async t => {
    const dir = await makeTempProject(t);
    await writeLibrary(dir);

    const { lines, stderr } = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'update_tags', arguments: { post_id: 'post_c1', add: ['#новый'], remove: ['природа'] } }
        },
        {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'update_tags', arguments: { post_id: 'post_c1', add: ['Новый'] } }
        },
        {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'set_bookmark', arguments: { post_id: 'post_c1', bookmarked: true } }
        },
        {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: { name: 'set_bookmark', arguments: { post_id: 'post_c1', bookmarked: false } }
        }
    ]);

    const first = parseResult(lines[0]);
    assert.deepEqual(first.tags, ['весна', 'новый'], stderr);
    assert.equal(first.changed, true);

    const second = parseResult(lines[1]);
    assert.equal(second.changed, false, 'тег «Новый» уже есть в другом регистре');

    const main = await readLibrary(dir);
    assert.deepEqual(main.authors[2].posts[0].tags, ['весна', 'новый']);
    assert.equal(main.authors[2].posts[0].bookmarked, undefined);
});

test('MCP: append_translation дописывает перевод и не дублирует его', async t => {
    const dir = await makeTempProject(t);
    await writeLibrary(dir);

    const { lines, stderr } = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'append_translation', arguments: { post_id: 'post_c1', text: 'Spring is coming' } }
        },
        {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'append_translation', arguments: { post_id: 'post_c1', text: 'Spring is coming' } }
        },
        {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'append_translation', arguments: { post_id: 'post_a2', text: 'Перевод' } }
        }
    ]);

    assert.equal(parseResult(lines[0]).status, 'success', stderr);
    assert.equal(parseResult(lines[1]).status, 'unchanged');

    const main = await readLibrary(dir);
    const content = main.authors[2].posts[0].content;
    assert.equal(content, 'Весна идёт весна дорогу\n\nSpring is coming');
    assert.equal(content.split('Spring is coming').length - 1, 1);

    assert.equal(lines[2].error.code, 409, 'HTML-произведение нельзя дополнить простым текстом');
});

test('MCP: delete_poem и delete_author требуют подтверждения', async t => {
    const dir = await makeTempProject(t);
    await writeLibrary(dir);

    const { lines, stderr } = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'delete_poem', arguments: { post_id: 'post_b1' } }
        },
        {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'delete_author', arguments: { author_query: 'Тютчев' } }
        },
        {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'delete_author', arguments: { author_query: 'Тютчев', confirm: true } }
        },
        {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: { name: 'delete_poem', arguments: { post_id: 'нет-такого' } }
        }
    ]);

    const deletedPost = parseResult(lines[0]);
    assert.equal(deletedPost.deleted.title, 'Дубль', stderr);

    assert.equal(lines[1].error.code, 409, 'автор с произведениями требует confirm');
    assert.equal(parseResult(lines[2]).deleted.posts_count, 1);
    assert.equal(lines[3].error.code, 404);

    const main = await readLibrary(dir);
    assert.equal(main.authors.length, 2);
    assert.equal(main.authors[1].posts.length, 0);
});

test('MCP: find_duplicates находит похожих авторов и одинаковые тексты', async t => {
    const dir = await makeTempProject(t);
    await writeLibrary(dir);

    const { lines, stderr } = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'find_duplicates', arguments: { type: 'all' } }
        }
    ]);

    const result = parseResult(lines[0]);
    assert.equal(result.threshold, 0.9, stderr);
    assert.equal(result.authors.total, 1);
    assert.equal(result.authors.pairs[0].similarity, 100);
    assert.equal(result.posts.total, 1);
    assert.equal(result.posts.pairs[0].similarity, 100);
    assert.equal(result.posts.pairs[0].post_a.post_id, 'post_a1');
});

test('MCP: validate_library находит проблемы структуры', async t => {
    const dir = await makeTempProject(t);
    await writeLibrary(dir, {
        authors: [
            {
                id: 'author_x',
                lastName: '',
                posts: [
                    { id: 'post_x', authorId: 'author_y', content: '', tags: 'не-массив' },
                    { id: 'post_x', content: 'текст' }
                ]
            }
        ]
    });

    const { lines, stderr } = await runMcp(dir, [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'validate_library', arguments: {} } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'validate_library', arguments: { limit: 1 } } }
    ]);

    const report = parseResult(lines[0]);
    assert.equal(report.ok, false, stderr);
    const codes = new Set(report.problems.map(problem => problem.code));
    for (const code of [
        'author_without_last_name',
        'post_author_id_mismatch',
        'empty_post_content',
        'post_tags_not_array',
        'duplicate_post_id'
    ]) {
        assert.equal(codes.has(code), true, `нет проблемы ${code}`);
    }

    const limited = parseResult(lines[1]);
    assert.equal(limited.problems.length, 1);
    assert.equal(limited.truncated, true);
});

test('MCP: create_backup создаёт снимок с временем в имени', async t => {
    const dir = await makeTempProject(t);
    await writeLibrary(dir);

    const { lines, stderr } = await runMcp(dir, [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_backup', arguments: {} } }
    ]);

    const result = parseResult(lines[0]);
    assert.match(result.file, /^poetic_shelf_backup_\d{4}-\d{2}-\d{2}_\d+\.json$/, stderr);
    const snapshot = JSON.parse(await fsp.readFile(path.join(dir, result.file), 'utf8'));
    assert.equal(snapshot.authors.length, 3);
});

test('MCP: add_poem сохраняет authorId, теги, год и ссылки', async t => {
    const dir = await makeTempProject(t);
    await writeLibrary(dir);

    const { lines, stderr } = await runMcp(dir, [
        {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
                name: 'add_poem',
                arguments: {
                    author_query: 'Тютчев',
                    title: 'Новое',
                    content: 'Текст нового произведения',
                    year: 1840,
                    tags: ['#тест'],
                    links: [{ title: 'источник', url: 'https://example.org' }]
                }
            }
        },
        {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
                name: 'add_poem',
                arguments: { author_query: 'Тютчев', title: 'Плохие ссылки', content: 'x', links: [{ title: 'нет url' }] }
            }
        }
    ]);

    assert.equal(parseResult(lines[0]).status, 'success', stderr);
    assert.equal(lines[1].error.code, -32602);

    const main = await readLibrary(dir);
    const post = main.authors[2].posts.find(item => item.title === 'Новое');
    assert.equal(post.authorId, 'author_c');
    assert.deepEqual(post.tags, ['тест']);
    assert.equal(post.year, 1840);
    assert.deepEqual(post.links, [{ title: 'источник', url: 'https://example.org' }]);
});
