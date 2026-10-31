import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AnimeGardenError, fetchResources, fetchResourceDetail } from '@animegarden/client';

import { handleMarkdownRequest } from '../src/markdown/index.server';
import { getSubjectPageResult } from '../src/query/subject.server';

const resource = {
  id: 1,
  provider: 'dmhy',
  providerId: '123',
  isDetailHidden: false,
  title: 'Test [Anime] *01*',
  href: 'https://example.com/resource',
  type: '动画',
  magnet: 'magnet:?xt=urn:btih:test',
  tracker: 'udp://tracker.example.com',
  size: 1024 * 1024,
  fansub: { id: 1, name: 'Test/Sub' },
  publisher: { id: 2, name: 'Publisher' },
  subjectId: 100,
  createdAt: new Date('2026-01-02T03:04:05Z'),
  fetchedAt: new Date('2026-01-02T03:04:05Z'),
  metadata: {}
};

const markdownCalendar = [
  [
    {
      id: 100,
      title: 'Subject Title',
      platform: 'TV',
      onair_date: '2026-01-01',
      rating: { score: 7.5, rank: 1 },
      poster: 'https://example.com/poster.jpg',
      tags: [],
      search: { include: ['Subject Title'] }
    }
  ],
  [
    {
      id: 101,
      title: 'Another Title',
      platform: 'TV',
      onair_date: '2026-01-02',
      rating: { score: 7.4, rank: 2 },
      poster: 'https://example.com/another.jpg',
      tags: [],
      search: { include: ['Another Title'] }
    }
  ],
  [],
  [],
  [],
  [],
  [],
  [
    {
      id: 513878,
      title: 'WEB Title',
      platform: 'WEB',
      onair_date: '2026-10-20',
      poster: 'https://example.com/web.jpg',
      tags: [],
      search: { include: ['WEB Title'] }
    }
  ]
];

vi.mock('@animegarden/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@animegarden/client')>();

  return {
    ...actual,
    fetchResources: vi.fn(async () => ({
      ok: true,
      resources: [resource],
      pagination: {
        anchor: Date.parse('2026-01-02T03:04:05Z'),
        limit: 30,
        nextCursor: 'next',
        complete: false
      },
      filter: { types: ['动画'] },
      timestamp: new Date('2026-01-02T03:04:05Z')
    })),
    fetchResourceDetail: vi.fn(async () => ({
      ok: true,
      resource,
      detail: {
        description: '<p>Hello <strong>markdown</strong></p>',
        files: [{ name: 'Episode 01.mkv', size: '1.00 MB' }],
        magnets: [{ name: 'Main magnet', url: resource.magnet }],
        hasMoreFiles: false
      },
      timestamp: new Date('2026-01-02T03:04:05Z')
    })),
    fetchCollection: vi.fn(async () => ({
      ok: true,
      hash: 'abc',
      name: 'My Collection',
      filters: [{ name: 'Latest', searchParams: '', types: ['动画'] }],
      results: [
        {
          resources: [resource],
          pagination: {
            anchor: Date.parse('2026-01-02T03:04:05Z'),
            limit: 100,
            nextCursor: null,
            complete: true
          },
          filter: { types: ['动画'] }
        }
      ],
      createdAt: '2026-01-02T03:04:05Z',
      timestamp: new Date('2026-01-02T03:04:05Z')
    }))
  };
});

vi.mock('../src/query/subject.server', () => ({
  getSubjectById: vi.fn(async () => ({
    id: 100,
    title: 'Subject Title',
    summary: 'Subject summary',
    poster: 'https://example.com/poster.jpg',
    search: { include: ['Subject Title'] }
  })),
  getSubjectPageResult: vi.fn(async () => ({
    ok: true,
    subject: {
      id: 100,
      title: 'Subject Title',
      summary: 'Subject summary',
      poster: 'https://example.com/poster.jpg',
      search: { include: ['Subject Title'] }
    }
  })),
  resolveSubjectsByName: vi.fn(async () => []),
  getCalendar: vi.fn(async () => markdownCalendar),
  getCalendars: vi.fn(async () => [
    { season: '2026-10', is_active: false, updated_at: new Date('2026-07-01') },
    { season: '2026-07', is_active: true, updated_at: new Date('2026-07-01') }
  ]),
  getLatestCalendar: vi.fn(async () => ({ season: '2026-07', calendar: markdownCalendar }))
}));

vi.mock('@animegarden/scraper', () => ({
  normalizeDescription: vi.fn(() => ({
    html: '<p>Hello <strong>markdown</strong></p>',
    plain: 'Hello markdown',
    summary: 'Hello markdown',
    images: []
  }))
}));

function expectMinimalSeoFrontmatter(body: string) {
  const frontmatter = body.split('---')[1] ?? '';
  expect(frontmatter).not.toMatch(/^(canonical|robots|image|image_alt):/m);
}

describe('markdown responses', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns a noindex 404 without fetching resources for a hidden subject', async () => {
    vi.mocked(getSubjectPageResult).mockResolvedValueOnce({
      ok: false,
      code: 'NOT_FOUND',
      subject: undefined
    });
    const response = await handleMarkdownRequest(new Request('https://animes.garden/subject/100'));
    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(await response.text()).not.toContain('Subject Title');
    expect(fetchResources).not.toHaveBeenCalled();
  });

  it.each(['/skills', '/skills/'])(
    'renders static onboarding at %s with actionable links',
    async (path) => {
      const response = await handleMarkdownRequest(
        new Request(`https://animes.garden${path}`, { headers: { Accept: 'text/markdown' } })
      );
      const body = await response.text();

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
      expect(response.headers.get('vary')).toBe('Accept');
      expect(response.headers.get('cache-control')).toBe('public, max-age=3600, s-maxage=86400');
      expect(response.headers.get('x-markdown-tokens')).toMatch(/^\d+$/);
      expect(body).toContain('使用 Skills / MCP');
      expectMinimalSeoFrontmatter(body);
      expect(body).toContain('\n## 直接使用\n');
      expect(body).toContain('\n## 安装 Skill\n');
      expect(body).not.toContain('## 使用 Skill');
      expect(body).toContain(
        '使用 [AnimeGarden](https://animes.garden/.well-known/agent-skills/animegarden/SKILL.md)'
      );
      expect(body).toContain(
        'npx skills add https://github.com/yjl9903/AnimeGarden --skill animegarden'
      );
      expect(body).toContain('codex plugin add animegarden@animegarden');
      expect(body).toContain('\n### DeepSeek Harness\n');
      expect(body).toContain(
        '```text\n从 npm 安装最新版 dsh-plugin-animegarden 到当前运行的 DeepSeek Harness\n```'
      );
      expect(body).toContain('\n## 安装 MCP\n');
      expect(body.indexOf('## 安装 MCP')).toBeGreaterThan(body.indexOf('## 安装 Skill'));
      expect(body.indexOf('## 安装 MCP')).toBeLessThan(body.indexOf('## 安装插件'));
      expect(body).toContain('codex mcp add animegarden --url https://api.animes.garden/mcp');
      expect(body).toContain(
        'claude mcp add --transport http --scope user animegarden https://api.animes.garden/mcp'
      );
      expect(body).toContain('claude plugin install animegarden@animegarden');
      expect(body).toContain('## 试着问它');
      expect(body).toContain('## 示例对话（静态）');
      expect(body).toContain('[千夏字幕组](https://animes.garden/detail/dmhy/716882)');
      expect(body).toContain('[喵萌奶茶屋](https://animes.garden/detail/dmhy/716633)');
      expect(body).toMatch(/\[播放\]\(https:\/\/keepshare\.cc\/[^/]+\/magnet%3A/);
      expect(body).toContain('[下载](magnet:?xt=urn:btih:DGGCBVK5HAX3UIAEQW3WS22SDPR5L36F)');
      expect(fetchResources).not.toHaveBeenCalled();
      expect(fetchResourceDetail).not.toHaveBeenCalled();
    }
  );

  it('returns the same onboarding headers without a body for HEAD', async () => {
    const get = await handleMarkdownRequest(new Request('https://animes.garden/skills'));
    const head = await handleMarkdownRequest(
      new Request('https://animes.garden/skills', { method: 'HEAD' })
    );

    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect([...head.headers]).toEqual([...get.headers]);
  });

  it('returns markdown with negotiation headers for the home page', async () => {
    const response = await handleMarkdownRequest(
      new Request('https://animes.garden/', { headers: { Accept: 'text/markdown' } })
    );
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/markdown');
    expect(response.headers.get('vary')).toBe('Accept');
    expect(response.headers.get('x-markdown-tokens')).toMatch(/^\d+$/);
    expect(body).toContain('title: "Anime Garden 動漫花園第三方镜像站以及动画 BT 资源聚合站"');
    expect(body).toContain('description: "動漫花園第三方镜像站以及动画 BT 资源聚合站。"');
    expectMinimalSeoFrontmatter(body);
    expect(body).toContain('# Anime Garden');
    expect(body).toContain('RSS 订阅：https://api.animes.garden/feed.xml');
    expect(body).toContain('Test \\[Anime\\] \\*01\\*');
  });

  it('returns useful detail markdown with escaped text and links', async () => {
    const response = await handleMarkdownRequest(
      new Request('https://animes.garden/detail/dmhy/123', {
        headers: { Accept: 'text/markdown' }
      })
    );
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600, s-maxage=86400');
    expect(body).toContain('title: "Test [Anime] *01* | Anime Garden"');
    expect(body).toContain('description: "Test [Anime] *01*：Hello markdown"');
    expectMinimalSeoFrontmatter(body);
    expect(body).toContain('# Test \\[Anime\\] \\*01\\*');
    expect(body).toContain('magnet:?xt=urn:btih:test');
    expect(body).toContain('Episode 01\\.mkv');
  });

  it('uses route head metadata for resource-like markdown pages', async () => {
    const [resources, subject, collection] = await Promise.all([
      handleMarkdownRequest(
        new Request('https://animes.garden/resources?type=%E5%8A%A8%E7%94%BB', {
          headers: { Accept: 'text/markdown' }
        })
      ).then((response) => response.text()),
      handleMarkdownRequest(
        new Request('https://animes.garden/subject/100', {
          headers: { Accept: 'text/markdown' }
        })
      ).then((response) => response.text()),
      handleMarkdownRequest(
        new Request('https://animes.garden/collection/abc', {
          headers: { Accept: 'text/markdown' }
        })
      ).then((response) => response.text())
    ]);

    expect(resources).toContain('title: "最新动画资源 | Anime Garden"');
    expect(resources).toContain('description: "最新动画资源。筛选条件：资源类型“动画”。"');
    expectMinimalSeoFrontmatter(resources);
    expect(resources).toContain('# 最新动画资源');
    expect(resources).toContain('RSS 订阅：https://api.animes.garden/feed.xml?');
    expect(resources).not.toContain('# 最新动画资源 \\| Anime Garden');
    expect(subject).toContain('title: "Subject Title 最新动画资源 | Anime Garden"');
    expect(subject).toContain('description: "Subject summary"');
    expectMinimalSeoFrontmatter(subject);
    expect(subject).toContain('# Subject Title');
    expect(subject).not.toContain('# Subject Title 最新资源');
    expect(subject).toContain('## Test/Sub字幕组 最新资源');
    expect(collection).toContain('title: "My Collection | Anime Garden"');
    expect(collection).toContain(
      'description: "查看 Anime Garden 收藏夹“My Collection”中的动画资源。"'
    );
    expectMinimalSeoFrontmatter(collection);
  });

  it.each([true, false])(
    'uses collection pagination.complete=%s for the more-resources notice',
    async (complete) => {
      const { fetchCollection } = await import('@animegarden/client');
      const collection = await fetchCollection('abc');
      if (!collection.ok) throw collection.error;
      vi.mocked(fetchCollection).mockResolvedValueOnce({
        ...collection,
        results: collection.results.map((result) => ({
          ...result,
          pagination: { ...result.pagination, complete }
        }))
      });

      const response = await handleMarkdownRequest(
        new Request('https://animes.garden/collection/abc', {
          headers: { Accept: 'text/markdown' }
        })
      );
      const body = await response.text();

      expect(response.status).toBe(200);
      expect(body).toContain('Test \\[Anime\\] \\*01\\*');
      expect(body.includes('这个筛选条件还有更多资源，请查看 HTML 页面。')).toBe(!complete);
    }
  );

  it.each(['GET', 'HEAD'])(
    'returns a generic 404 for hidden %s detail requests',
    async (method) => {
      const visible = await fetchResourceDetail('dmhy', '123');
      if (!visible.ok) throw visible.error;
      const hidden = { ...visible.resource, isDetailHidden: true };
      vi.mocked(fetchResourceDetail).mockResolvedValueOnce({ ...visible, resource: hidden });
      const response = await handleMarkdownRequest(
        new Request('https://animes.garden/detail/dmhy/123', {
          method,
          headers: { Accept: 'text/markdown' }
        })
      );
      expect(response.status).toBe(404);
      expect(response.headers.get('x-robots-tag')).toBe('noindex');
      expect(await response.text()).not.toContain(visible.resource.title);
      expect(fetchResourceDetail).toHaveBeenLastCalledWith(
        'dmhy',
        '123',
        expect.objectContaining({ fetch: expect.any(Function) })
      );
    }
  );

  it('returns 404 Markdown only for confirmed missing resources', async () => {
    const { fetchCollection, fetchResourceDetail } = await import('@animegarden/client');
    vi.mocked(fetchResourceDetail).mockResolvedValueOnce({
      ok: false,
      code: 'NOT_FOUND',
      error: new AnimeGardenError('missing', { code: 'NOT_FOUND' })
    });
    vi.mocked(fetchCollection).mockResolvedValueOnce({
      ok: false,
      code: 'NOT_FOUND',
      error: new AnimeGardenError('missing', { code: 'NOT_FOUND' })
    });

    const [detail, collection] = await Promise.all([
      handleMarkdownRequest(
        new Request('https://animes.garden/detail/dmhy/missing', {
          headers: { Accept: 'text/markdown' }
        })
      ),
      handleMarkdownRequest(
        new Request('https://animes.garden/collection/missing', {
          headers: { Accept: 'text/markdown' }
        })
      )
    ]);

    expect(detail.status).toBe(404);
    expect(collection.status).toBe(404);
    expect(detail.headers.get('cache-control')).toBe('no-store');
    expect(collection.headers.get('cache-control')).toBe('no-store');
  });

  it('does not convert upstream Markdown failures into 404s', async () => {
    const { fetchResourceDetail } = await import('@animegarden/client');
    vi.mocked(fetchResourceDetail).mockResolvedValueOnce({
      ok: false,
      code: 'SERVER_ERROR',
      error: new AnimeGardenError('upstream unavailable', { code: 'SERVER_ERROR' })
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await handleMarkdownRequest(
      new Request('https://animes.garden/detail/dmhy/unavailable', {
        headers: { Accept: 'text/markdown' }
      })
    );

    expect(response.status).toBe(502);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it.each(['0', 'invalid'])('rejects invalid legacy resource page %s', async (page) => {
    const response = await handleMarkdownRequest(
      new Request(`https://animes.garden/resources/${page}`, {
        headers: { Accept: 'text/markdown' }
      })
    );

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('redirects removed resources page numbers to the filter-only resources route', async () => {
    const response = await handleMarkdownRequest(
      new Request('https://animes.garden/resources/2?type=%E5%8A%A8%E7%94%BB&cursor=next&limit=1', {
        headers: { Accept: 'text/markdown' }
      })
    );

    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe(
      'https://animes.garden/resources?type=%E5%8A%A8%E7%94%BB'
    );
    expect(response.headers.get('vary')).toBe('Accept');
    expect(await response.text()).toBe('');
  });

  it('redirects removed resources page numbers with trailing slash', async () => {
    const response = await handleMarkdownRequest(
      new Request('https://animes.garden/resources/2/?type=%E5%8A%A8%E7%94%BB', {
        headers: { Accept: 'text/markdown' }
      })
    );

    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe(
      'https://animes.garden/resources?type=%E5%8A%A8%E7%94%BB'
    );
  });

  it('renders anime calendar markdown with a final WEB section', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-01T12:00:00+08:00'));

    try {
      const response = await handleMarkdownRequest(
        new Request('https://animes.garden/anime', { headers: { Accept: 'text/markdown' } })
      );
      const body = await response.text();

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/markdown');
      expect(body).toContain('title: "2026 7 月新番动画周历 | Anime Garden"');
      expect(body).toContain(
        'description: "2026 7 月新番动画周历, 动画每周播出时间表, Anime Garden"'
      );
      expectMinimalSeoFrontmatter(body);
      expect(body).toContain('# 动画周历');
      expect(body.indexOf('## 星期一')).toBeLessThan(body.indexOf('## 星期二'));
      expect(body).toContain('Subject Title - /subject/100');
      expect(body).toContain('Another Title - /subject/101');
      expect(body).toContain('## WEB');
      expect(body).toContain('WEB Title - /subject/513878');
      expect(body.indexOf('## WEB')).toBeGreaterThan(body.indexOf('## 星期日'));
      expect(body).not.toContain('## 星期8');
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders historical calendar markdown seasons', async () => {
    const response = await handleMarkdownRequest(
      new Request('https://animes.garden/calendar/2026-10', {
        headers: { Accept: 'text/markdown' }
      })
    );
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain('title: "2026 10 月新番动画周历 | Anime Garden"');
    expectMinimalSeoFrontmatter(body);
    expect(body).toContain('# 2026 10 月新番动画周历');
  });

  it('omits the body for HEAD markdown requests', async () => {
    const response = await handleMarkdownRequest(
      new Request('https://animes.garden/', {
        method: 'HEAD',
        headers: { Accept: 'text/markdown' }
      })
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
    expect(response.headers.get('x-markdown-tokens')).toMatch(/^\d+$/);
  });
});
