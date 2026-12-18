/**
 * 构建期版本戳记单测：保证 sw.js 占位符被真替换、index.html meta 只注入一次且可替换。
 * 产物三方一致性在 build:web 之后另行核对（见汇报）。
 */
import { describe, expect, it } from 'vitest';
import { injectVersionMeta, stampSwVersion } from './buildStamp';

const VERSION = 'a1b2c3d4e5f6';

describe('stampSwVersion', () => {
  it('把占位符替换为真实 12 位版本，且不留任何占位符', () => {
    const source =
      "const SW_VERSION = '__BRASS_SW_VERSION__';\n" +
      "const IS_STAMPED = SW_VERSION !== '__BRASS_' + 'SW_VERSION__';\n";
    const out = stampSwVersion(source, VERSION);
    expect(out).toContain(`const SW_VERSION = '${VERSION}';`);
    expect(out).not.toContain('__BRASS_SW_VERSION__');
    // 判定常量用拼接写成，不能被替换
    expect(out).toContain("const IS_STAMPED = SW_VERSION !== '__BRASS_' + 'SW_VERSION__';");
  });

  it('源里没有占位符时抛错（断言替换确实发生）', () => {
    expect(() => stampSwVersion("const SW_VERSION = 'dev';", VERSION)).toThrow(/缺少版本占位符/);
  });

  it('非法版本号直接抛错', () => {
    expect(() => stampSwVersion("const V = '__BRASS_SW_VERSION__';", 'nope')).toThrow(/非法版本号/);
  });
});

describe('injectVersionMeta', () => {
  const html = '<html><head>\n    <title>Brass</title>\n  </head><body></body></html>';

  it('在 </head> 前注入版本 meta', () => {
    const out = injectVersionMeta(html, VERSION);
    expect(out).toContain(`<meta name="brass-app-version" content="${VERSION}" />`);
    expect(out.indexOf('brass-app-version')).toBeLessThan(out.indexOf('</head>'));
  });

  it('已存在同名 meta 时替换而非重复注入', () => {
    const withOld = html.replace('</head>', '  <meta name="brass-app-version" content="deadbeefdead" />\n  </head>');
    const out = injectVersionMeta(withOld, VERSION);
    expect(out.match(/brass-app-version/g)).toHaveLength(1);
    expect(out).toContain(`content="${VERSION}"`);
    expect(out).not.toContain('deadbeefdead');
  });

  it('重复调用幂等，不产生第二个 meta', () => {
    const once = injectVersionMeta(html, VERSION);
    const twice = injectVersionMeta(once, VERSION);
    expect(twice).toBe(once);
    expect(twice.match(/brass-app-version/g)).toHaveLength(1);
  });
});
